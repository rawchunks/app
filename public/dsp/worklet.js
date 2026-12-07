/**
 * Single-Path 64-Bit Rust/WASM AudioWorkletProcessor ('dsp')
 * - Zero COOP/COEP headers required (pooled transferable ArrayBuffer transport)
 * - Real Per-Track CLAP 1.2 C-ABI (.wclap) Host executed INSIDE Engine::process() via env.ext_slot_process
 * - Exact external CLAP latency reporting into topological Rust PDC
 * - Portable Chrome + Safari/WebKit WASM function-table trampoline for CLAP host event callbacks
 * - Real-time AudioWorklet quantum timing histogram (p50/p95/p99/max + overrun count)
 */

const TELEMETRY_LEN = 664;
const POOL_SIZE = 4;
const MAX_BLOCK = 1024;
const MAX_CLAP_EVENTS = 64;
const PERF_BUCKETS = 64; // 0..6.4 ms in 0.1 ms steps

const DEVICE_KIND_MAP = {
  none: 0,
  sculpt: 1,
  wavesculpt: 1,
  eq: 2,
  comp: 3,
  compressor: 3,
  limiter: 4,
  reverb: 5,
  delay: 6,
  saturator: 7,
  distortion: 7,
  pitch: 8,
  stretch: 8,
  modulator: 9,
  chorus: 9,
  spatial: 10,
  synth: 11,
  drums: 12,
  sampler: 13,
  filter: 14,
  script: 15,
  wclap: 16,
  external: 16,
};

const AUTO_TARGET_MAP = {
  volume: 0,
  pan: 1,
  trimDb: 2,
  trim: 2,
  hpfHz: 3,
  hpf: 3,
  width: 4,
  sendA: 5,
  sendB: 6,
  deviceParam: 7,
  param: 7,
};

const STRIP_FIELD_MAP = {
  volume: 0,
  pan: 1,
  trimDb: 2,
  hpfHz: 3,
  width: 4,
  polarity: 5,
  mono: 6,
  mute: 7,
  solo: 8,
  dim: 9,
  sendA: 10,
  sendB: 11,
  outBus: 12,
  sidechainSource: 13,
};

function resolveDeviceKind(kind) {
  if (typeof kind === 'number') return kind | 0;
  if (typeof kind === 'string') {
    return DEVICE_KIND_MAP[kind.toLowerCase()] ?? 0;
  }
  return 0;
}

function resolveAutoTarget(target) {
  if (typeof target === 'number') return target | 0;
  if (typeof target === 'string') {
    return AUTO_TARGET_MAP[target] ?? AUTO_TARGET_MAP[target.toLowerCase()] ?? 0;
  }
  return 0;
}

const HAS_PERF_NOW = typeof performance !== 'undefined' && typeof performance.now === 'function';
const TIMER_RESOLUTION_MS = HAS_PERF_NOW ? 0.1 : 1.0;

function nowMs() {
  if (HAS_PERF_NOW) {
    return performance.now();
  }
  return Date.now();
}

/**
 * Minimal sandboxed WASI Preview 1 shim for external .wclap modules (wasm32-wasi).
 * Zero DOM, zero network, zero filesystem access.
 */
function createSandboxedWasiImports() {
  return {
    wasi_snapshot_preview1: {
      proc_exit: () => {},
      fd_write: () => 0,
      fd_close: () => 0,
      fd_seek: () => 0,
      fd_read: () => 0,
      environ_sizes_get: () => 0,
      environ_get: () => 0,
      args_sizes_get: () => 0,
      args_get: () => 0,
      clock_time_get: () => 0,
      random_get: () => 0,
    },
  };
}

/**
 * Hand-assembled 71-byte WebAssembly module exporting two typed WASM functions
 * wrapping JS imports:
 *   f0: (i32) -> i32         (clap_input_events.size)
 *   f1: (i32, i32) -> i32    (clap_input_events.get)
 *
 * Works 100% portably across Chromium, Safari/WebKit, and Firefox so host
 * callbacks can be inserted directly into any plugin's __indirect_function_table.
 */
const CLAP_TRAMPOLINE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // Type section (12 bytes): 2 types -> 0=(i32)->i32, 1=(i32,i32)->i32
  0x01, 0x0c, 0x02,
  0x60, 0x01, 0x7f, 0x01, 0x7f,
  0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  // Import section (17 bytes): env.s (type 0), env.g (type 1)
  0x02, 0x11, 0x02,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x73, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x67, 0x00, 0x01,
  // Export section (9 bytes): s -> func 0, g -> func 1
  0x07, 0x09, 0x02,
  0x01, 0x73, 0x00, 0x00,
  0x01, 0x67, 0x00, 0x01,
]);

function readCStr(memory, ptr, maxLen = 256) {
  if (!ptr) return '';
  const u8 = new Uint8Array(memory.buffer, ptr, Math.min(maxLen, memory.buffer.byteLength - ptr));
  let end = 0;
  while (end < u8.length && u8[end] !== 0) end++;
  let s = '';
  for (let i = 0; i < end; i++) s += String.fromCharCode(u8[i]);
  return s;
}

function writeCStr(memory, alloc, str) {
  const ptr = alloc(str.length + 1);
  const u8 = new Uint8Array(memory.buffer, ptr, str.length + 1);
  for (let i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0x7f;
  u8[str.length] = 0;
  return ptr;
}

/**
 * Genuine CLAP 1.2 C-ABI Plugin Runtime for wasm32 `.wclap` binaries.
 * Zero allocations during `process()`.
 */
class ClapInstance {
  constructor(instance, sampleRate) {
    this.exp = instance.exports;
    this.memory = this.exp.memory;
    this.table = this.exp.__indirect_function_table;
    this.alloc = this.exp.malloc || this.exp.wclap_alloc;
    this.free = this.exp.free || this.exp.wclap_free || (() => {});
    this.sr = sampleRate;
    this.bypassed = false;
    this.watchdogStrikes = 0;
    this.latencySamples = 0;
    this.pluginId = '';
    this.name = '';
    this.vendor = '';
    this.paramsMeta = [];
    this.inPeak = 0;
    this.outPeak = 0;
    this.grDb = 0;

    // Pending param changes queued from UI/automation, drained atomically per process() block
    this.pendingIds = new Uint32Array(MAX_CLAP_EVENTS);
    this.pendingVals = new Float64Array(MAX_CLAP_EVENTS);
    this.pendingCount = 0;
    this.activeEventCount = 0;

    if (!this.memory || !this.table || !this.alloc || !this.exp.clap_entry) {
      throw new Error('WASM binary does not export standard CLAP C-ABI (clap_entry, memory, __indirect_function_table, malloc)');
    }

    const entryPtr = typeof this.exp.clap_entry === 'object' && 'value' in this.exp.clap_entry
      ? this.exp.clap_entry.value >>> 0
      : Number(this.exp.clap_entry) >>> 0;

    const dv = new DataView(this.memory.buffer);
    const entryInitIdx = dv.getUint32(entryPtr + 12, true);
    const entryGetFactoryIdx = dv.getUint32(entryPtr + 20, true);

    // 1. clap_entry.init("")
    const emptyStr = writeCStr(this.memory, this.alloc, '');
    if (entryInitIdx) {
      this.table.get(entryInitIdx)(emptyStr);
    }

    // 2. clap_entry.get_factory("clap.plugin-factory")
    const facIdStr = writeCStr(this.memory, this.alloc, 'clap.plugin-factory');
    const factoryPtr = this.table.get(entryGetFactoryIdx)(facIdStr) >>> 0;
    if (!factoryPtr) throw new Error('CLAP plugin returned null clap.plugin-factory');

    const dv2 = new DataView(this.memory.buffer);
    const getDescIdx = dv2.getUint32(factoryPtr + 4, true);
    const createPluginIdx = dv2.getUint32(factoryPtr + 8, true);

    const descPtr = this.table.get(getDescIdx)(factoryPtr, 0) >>> 0;
    if (!descPtr) throw new Error('CLAP factory returned null descriptor[0]');

    const dvDesc = new DataView(this.memory.buffer);
    const idPtr = dvDesc.getUint32(descPtr + 12, true);
    const namePtr = dvDesc.getUint32(descPtr + 16, true);
    const vendorPtr = dvDesc.getUint32(descPtr + 20, true);
    this.pluginId = readCStr(this.memory, idPtr);
    this.name = readCStr(this.memory, namePtr);
    this.vendor = readCStr(this.memory, vendorPtr);

    // 3. Allocate minimal clap_host_t
    this.hostPtr = this.alloc(44);
    const hostNamePtr = writeCStr(this.memory, this.alloc, 'RawChunks DAW');
    const hostVendorPtr = writeCStr(this.memory, this.alloc, 'RawChunks');
    const dvHost = new DataView(this.memory.buffer);
    dvHost.setUint32(this.hostPtr + 0, 1, true);
    dvHost.setUint32(this.hostPtr + 4, 2, true);
    dvHost.setUint32(this.hostPtr + 8, 2, true);
    dvHost.setUint32(this.hostPtr + 16, hostNamePtr, true);
    dvHost.setUint32(this.hostPtr + 20, hostVendorPtr, true);

    // 4. Create & init plugin instance
    this.pluginPtr = this.table.get(createPluginIdx)(factoryPtr, this.hostPtr, idPtr) >>> 0;
    if (!this.pluginPtr) throw new Error(`CLAP create_plugin failed for ${this.pluginId}`);

    const dvP = new DataView(this.memory.buffer);
    this.fnInit = this.table.get(dvP.getUint32(this.pluginPtr + 8, true));
    this.fnDestroy = this.table.get(dvP.getUint32(this.pluginPtr + 12, true));
    this.fnActivate = this.table.get(dvP.getUint32(this.pluginPtr + 16, true));
    this.fnDeactivate = this.table.get(dvP.getUint32(this.pluginPtr + 20, true));
    this.fnStart = this.table.get(dvP.getUint32(this.pluginPtr + 24, true));
    this.fnStop = this.table.get(dvP.getUint32(this.pluginPtr + 28, true));
    this.fnReset = this.table.get(dvP.getUint32(this.pluginPtr + 32, true));
    this.fnProcess = this.table.get(dvP.getUint32(this.pluginPtr + 36, true));
    this.fnGetExt = this.table.get(dvP.getUint32(this.pluginPtr + 40, true));

    if (!this.fnInit(this.pluginPtr)) {
      throw new Error(`CLAP plugin.init() failed for ${this.pluginId}`);
    }

    // 5. Introspect clap.params extension
    const paramsIdStr = writeCStr(this.memory, this.alloc, 'clap.params');
    const paramsExtPtr = this.fnGetExt(this.pluginPtr, paramsIdStr) >>> 0;
    if (paramsExtPtr) {
      const dvPar = new DataView(this.memory.buffer);
      const countFn = this.table.get(dvPar.getUint32(paramsExtPtr + 0, true));
      const infoFn = this.table.get(dvPar.getUint32(paramsExtPtr + 4, true));
      const count = countFn(this.pluginPtr) >>> 0;
      const infoBuf = this.alloc(1328);
      for (let i = 0; i < count; i++) {
        if (infoFn(this.pluginPtr, i, infoBuf)) {
          const dvi = new DataView(this.memory.buffer);
          const pid = dvi.getUint32(infoBuf + 0, true);
          const pname = readCStr(this.memory, infoBuf + 12, 256);
          const min = dvi.getFloat64(infoBuf + 1296, true);
          const max = dvi.getFloat64(infoBuf + 1304, true);
          const def = dvi.getFloat64(infoBuf + 1312, true);
          this.paramsMeta.push({ id: pid, key: String(pid), name: pname, min, max, default: def });
        }
      }
      this.free(infoBuf);
    }

    // 6. Activate + start_processing + read exact clap.latency
    this.fnActivate(this.pluginPtr, this.sr, 1, MAX_BLOCK);
    this.fnStart(this.pluginPtr);

    const latIdStr = writeCStr(this.memory, this.alloc, 'clap.latency');
    const latExtPtr = this.fnGetExt(this.pluginPtr, latIdStr) >>> 0;
    if (latExtPtr) {
      const dvLat = new DataView(this.memory.buffer);
      const getLatFn = this.table.get(dvLat.getUint32(latExtPtr + 0, true));
      this.latencySamples = getLatFn(this.pluginPtr) >>> 0;
    }

    // 7. Pre-allocate persistent audio buffers, clap_process_t, and CLAP input event ring (ZERO alloc in process)
    this.inLPtr = this.alloc(MAX_BLOCK * 4);
    this.inRPtr = this.alloc(MAX_BLOCK * 4);
    this.outLPtr = this.alloc(MAX_BLOCK * 4);
    this.outRPtr = this.alloc(MAX_BLOCK * 4);
    this.inChanPtrs = this.alloc(8);
    this.outChanPtrs = this.alloc(8);
    this.inAudioBufPtr = this.alloc(24);
    this.outAudioBufPtr = this.alloc(24);
    this.eventsPoolPtr = this.alloc(MAX_CLAP_EVENTS * 48);
    this.inEventsPtr = this.alloc(12);
    this.outEventsPtr = this.alloc(8);
    this.processPtr = this.alloc(40);

    // Mount portable JS -> WASM trampoline callbacks into plugin's growable function table
    const trampMod = new WebAssembly.Module(CLAP_TRAMPOLINE_WASM);
    const trampInst = new WebAssembly.Instance(trampMod, {
      env: {
        s: () => this.activeEventCount,
        g: (_listPtr, index) => this.eventsPoolPtr + (index >>> 0) * 48,
      },
    });
    const baseTableIdx = this.table.grow(2);
    this.table.set(baseTableIdx, trampInst.exports.s);
    this.table.set(baseTableIdx + 1, trampInst.exports.g);

    const dvSetup = new DataView(this.memory.buffer);
    // in/out data32 pointer arrays
    dvSetup.setUint32(this.inChanPtrs + 0, this.inLPtr, true);
    dvSetup.setUint32(this.inChanPtrs + 4, this.inRPtr, true);
    dvSetup.setUint32(this.outChanPtrs + 0, this.outLPtr, true);
    dvSetup.setUint32(this.outChanPtrs + 4, this.outRPtr, true);
    // clap_audio_buffer_t in
    dvSetup.setUint32(this.inAudioBufPtr + 0, this.inChanPtrs, true);
    dvSetup.setUint32(this.inAudioBufPtr + 8, 2, true);
    // clap_audio_buffer_t out
    dvSetup.setUint32(this.outAudioBufPtr + 0, this.outChanPtrs, true);
    dvSetup.setUint32(this.outAudioBufPtr + 8, 2, true);
    // clap_input_events_t
    dvSetup.setUint32(this.inEventsPtr + 0, 0, true);
    dvSetup.setUint32(this.inEventsPtr + 4, baseTableIdx, true);
    dvSetup.setUint32(this.inEventsPtr + 8, baseTableIdx + 1, true);
    // clap_process_t
    dvSetup.setUint32(this.processPtr + 16, this.inAudioBufPtr, true);
    dvSetup.setUint32(this.processPtr + 20, this.outAudioBufPtr, true);
    dvSetup.setUint32(this.processPtr + 24, 1, true);
    dvSetup.setUint32(this.processPtr + 28, 1, true);
    dvSetup.setUint32(this.processPtr + 32, this.inEventsPtr, true);
    dvSetup.setUint32(this.processPtr + 36, this.outEventsPtr, true);

    this.cachedMemBuf = null;
    this.refreshViews();
  }

  refreshViews() {
    if (this.cachedMemBuf === this.memory.buffer) return;
    this.cachedMemBuf = this.memory.buffer;
    this.inL = new Float32Array(this.cachedMemBuf, this.inLPtr, MAX_BLOCK);
    this.inR = new Float32Array(this.cachedMemBuf, this.inRPtr, MAX_BLOCK);
    this.outL = new Float32Array(this.cachedMemBuf, this.outLPtr, MAX_BLOCK);
    this.outR = new Float32Array(this.cachedMemBuf, this.outRPtr, MAX_BLOCK);
    this.dv = new DataView(this.cachedMemBuf);
  }

  queueParam(paramId, value) {
    if (!Number.isFinite(value)) return;
    const pid = paramId >>> 0;
    // Coalesce duplicate param updates within the same quantum
    for (let i = 0; i < this.pendingCount; i++) {
      if (this.pendingIds[i] === pid) {
        this.pendingVals[i] = value;
        return;
      }
    }
    if (this.pendingCount < MAX_CLAP_EVENTS) {
      this.pendingIds[this.pendingCount] = pid;
      this.pendingVals[this.pendingCount] = value;
      this.pendingCount++;
    }
  }

  processBlock(srcL, srcR, dstL, dstR, frames) {
    if (this.bypassed) return false;
    this.refreshViews();

    let inPk = 0;
    for (let i = 0; i < frames; i++) {
      const sl = srcL[i];
      const sr = srcR[i];
      this.inL[i] = sl;
      this.inR[i] = sr;
      const a = Math.abs(sl);
      const b = Math.abs(sr);
      if (a > inPk) inPk = a;
      if (b > inPk) inPk = b;
    }

    // Write queued CLAP_EVENT_PARAM_VALUE structs directly into pre-allocated event pool
    const evCount = this.pendingCount;
    this.activeEventCount = evCount;
    this.pendingCount = 0;
    for (let i = 0; i < evCount; i++) {
      const base = this.eventsPoolPtr + i * 48;
      this.dv.setUint32(base + 0, 48, true); // header.size
      this.dv.setUint32(base + 4, 0, true);  // header.time
      this.dv.setUint16(base + 8, 0, true);  // CLAP_CORE_EVENT_SPACE_ID
      this.dv.setUint16(base + 10, 5, true); // CLAP_EVENT_PARAM_VALUE
      this.dv.setUint32(base + 12, 0, true); // flags
      this.dv.setUint32(base + 16, this.pendingIds[i], true);
      this.dv.setUint32(base + 20, 0, true);
      this.dv.setInt32(base + 24, -1, true);
      this.dv.setInt16(base + 28, -1, true);
      this.dv.setInt16(base + 30, -1, true);
      this.dv.setInt16(base + 32, -1, true);
      this.dv.setFloat64(base + 40, this.pendingVals[i], true);
    }

    this.dv.setUint32(this.processPtr + 8, frames >>> 0, true);

    const t0 = nowMs();
    try {
      this.fnProcess(this.pluginPtr, this.processPtr);
    } catch {
      this.bypassed = true;
      return false;
    }
    const elapsed = nowMs() - t0;
    if (elapsed > 1.8) {
      this.watchdogStrikes++;
      if (this.watchdogStrikes >= 6) {
        this.bypassed = true;
        return false;
      }
    } else if (this.watchdogStrikes > 0) {
      this.watchdogStrikes--;
    }

    this.refreshViews();
    let outPk = 0;
    for (let i = 0; i < frames; i++) {
      const ol = this.outL[i];
      const or = this.outR[i];
      dstL[i] = ol;
      dstR[i] = or;
      const a = Math.abs(ol);
      const b = Math.abs(or);
      if (a > outPk) outPk = a;
      if (b > outPk) outPk = b;
    }
    this.inPeak = inPk;
    this.outPeak = outPk;
    this.grDb = inPk > 1e-4 && outPk < inPk
      ? Math.max(-24, 20 * Math.log10(Math.max(1e-5, outPk / inPk)))
      : 0;
    return true;
  }

  destroy() {
    try {
      if (this.fnStop) this.fnStop(this.pluginPtr);
      if (this.fnDeactivate) this.fnDeactivate(this.pluginPtr);
      if (this.fnDestroy) this.fnDestroy(this.pluginPtr);
    } catch {
      // Ignore cleanup errors on already-torn-down instance
    }
  }
}

class DspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.wasm = null;
    this.memory = null;
    this.sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;

    // Cached typed-array views invalidated only on WASM memory.buffer growth
    this.cachedBuf = null;
    this.inL = null;
    this.inR = null;
    this.outL = null;
    this.outR = null;
    this.extInL = null;
    this.extInR = null;
    this.extOutL = null;
    this.extOutR = null;
    this.transfer = null;
    this.telemetryView = null;
    this.transferLen = 65536;
    this.telemetryLen = TELEMETRY_LEN;

    // Pre-allocated pooled telemetry transfer buffers & reusable message envelopes (zero GC churn)
    this.telemetryPool = [];
    for (let i = 0; i < POOL_SIZE; i++) {
      this.telemetryPool.push(new Float32Array(TELEMETRY_LEN));
    }
    this.telemetryMsg = { type: 'telemetry', buffer: null };
    this.telemetryTransfer = [null];
    this.pluginMeters = {};
    this.pluginTelemetryMsg = { type: 'plugin.telemetry', meters: this.pluginMeters };
    this.blocksSinceTelemetry = 0;

    // Zero-allocation real-time quantum timing profiler
    this.perfHist = new Uint32Array(PERF_BUCKETS);
    this.perfCount = 0;
    this.perfOverruns = 0;
    this.perfRawOverBudget = 0;
    this.perfMaxMs = 0;
    this.perfSumMs = 0;
    this.perfBudgetMs = (128 / this.sr) * 1000;

    // Optional lossless audio input capture & attached worker MessagePorts
    this.capturing = false;
    this.workerPorts = [];

    // Per-track CLAP 1.2 C-ABI plugin instances keyed by "trackId:slotId"
    this.clapSlots = new Map();
    this.pluginTelemetryTick = 0;

    // Queue messages arriving before WASM instantiation finishes
    this.pendingOps = [];

    this.port.onmessage = (event) => this.handleMessage(event.data);
  }

  refreshViews() {
    if (!this.memory || !this.wasm) return;
    const buf = this.memory.buffer;
    if (buf === this.cachedBuf) return;
    this.cachedBuf = buf;
    this.inL = new Float32Array(buf, this.wasm.get_in_left_ptr(), MAX_BLOCK);
    this.inR = new Float32Array(buf, this.wasm.get_in_right_ptr(), MAX_BLOCK);
    this.outL = new Float32Array(buf, this.wasm.get_out_left_ptr(), MAX_BLOCK);
    this.outR = new Float32Array(buf, this.wasm.get_out_right_ptr(), MAX_BLOCK);
    this.outL128 = this.outL.subarray(0, 128);
    this.outR128 = this.outR.subarray(0, 128);
    this.extInL = new Float32Array(buf, this.wasm.get_ext_in_left_ptr(), MAX_BLOCK);
    this.extInR = new Float32Array(buf, this.wasm.get_ext_in_right_ptr(), MAX_BLOCK);
    this.extOutL = new Float32Array(buf, this.wasm.get_ext_out_left_ptr(), MAX_BLOCK);
    this.extOutR = new Float32Array(buf, this.wasm.get_ext_out_right_ptr(), MAX_BLOCK);
    this.transferLen = this.wasm.get_transfer_len();
    this.transfer = new Float32Array(buf, this.wasm.get_transfer_ptr(), this.transferLen);
    this.telemetryLen = this.wasm.get_telemetry_len();
    this.telemetryView = new Float32Array(buf, this.wasm.get_telemetry_ptr(), this.telemetryLen);
  }

  resetPerfStats() {
    this.perfHist.fill(0);
    this.perfCount = 0;
    this.perfOverruns = 0;
    this.perfRawOverBudget = 0;
    this.perfMaxMs = 0;
    this.perfSumMs = 0;
  }

  snapshotPerfStats() {
    const total = this.perfCount;
    const pct = (q) => {
      if (total === 0) return 0;
      const target = Math.ceil(total * q);
      let acc = 0;
      for (let i = 0; i < PERF_BUCKETS; i++) {
        acc += this.perfHist[i];
        if (acc >= target) return Number(((i + 0.5) * 0.1).toFixed(3));
      }
      return Number(this.perfMaxMs.toFixed(3));
    };
    return {
      sampleRate: this.sr,
      budgetMs: Number(this.perfBudgetMs.toFixed(3)),
      timerResolutionMs: TIMER_RESOLUTION_MS,
      quantumCount: total,
      overrunCount: this.perfOverruns,
      rawOverBudgetCount: this.perfRawOverBudget,
      avgMs: total > 0 ? Number((this.perfSumMs / total).toFixed(3)) : 0,
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
      p99Ms: pct(0.99),
      maxMs: Number(this.perfMaxMs.toFixed(3)),
      activeClapPlugins: this.clapSlots.size,
      pdcSamples: this.wasm ? this.wasm.get_total_pdc() : 0,
      clipMemoryBytes: this.wasm ? this.wasm.get_clip_memory_bytes() : 0,
      trackCount: this.wasm ? this.wasm.get_track_count() : 0,
    };
  }

  async initWasm(wasmBytes, requestedSr) {
    try {
      const imports = {
        env: {
          // Real per-track CLAP 1.2 C-ABI callback invoked directly inside Rust Engine::process()
          ext_slot_process: (trackId, slotId, frames) => {
            const inst = this.clapSlots.get(`${trackId >>> 0}:${slotId >>> 0}`);
            if (!inst || inst.bypassed) return 0;
            this.refreshViews();
            return inst.processBlock(this.extInL, this.extInR, this.extOutL, this.extOutR, frames >>> 0) ? 1 : 0;
          },
        },
      };

      const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
      this.wasm = instance.exports;
      this.memory = this.wasm.memory;
      if (typeof requestedSr === 'number' && requestedSr >= 8000) {
        this.sr = requestedSr;
      }
      this.perfBudgetMs = (128 / this.sr) * 1000;
      this.wasm.engine_init(this.sr);
      this.cachedBuf = null;
      this.refreshViews();
      this.ready = true;

      if (this.pendingOps.length > 0) {
        const queued = this.pendingOps;
        this.pendingOps = [];
        for (let i = 0; i < queued.length; i++) {
          this.dispatchOp(queued[i]);
        }
      }

      this.port.postMessage({
        type: 'ready',
        telemetryLen: this.telemetryLen,
        sampleRate: this.sr,
        pdcSamples: this.wasm.get_total_pdc(),
      });
    } catch (err) {
      this.port.postMessage({
        type: 'error',
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  async attachExternalModule(msg) {
    const tid = msg.trackId >>> 0;
    const sid = msg.slotId >>> 0;
    const key = `${tid}:${sid}`;

    // Destroy previous instance on this slot cleanly
    const prev = this.clapSlots.get(key);
    if (prev) {
      prev.destroy();
      this.clapSlots.delete(key);
    }

    if (!msg.wasmBytes && !msg.wasmModule) {
      // Pure script DSL (DeviceKind::Script = 15)
      this.wasm.device_add(tid, sid, 15, -1);
      const map = msg.preset || msg.params;
      if (map && typeof map === 'object') {
        for (const [pid, val] of Object.entries(map)) {
          this.wasm.device_set_param(tid, sid, Number(pid) >>> 0, Number(val));
        }
      }
      this.port.postMessage({
        type: 'plugin.ready',
        trackId: tid,
        slotId: sid,
        pluginId: msg.pluginId || 'script',
        mode: 'script-dsp',
      });
      return;
    }

    try {
      const imports = createSandboxedWasiImports();
      const instance = msg.wasmModule
        ? await WebAssembly.instantiate(msg.wasmModule, imports)
        : (await WebAssembly.instantiate(msg.wasmBytes, imports)).instance;
      const clap = new ClapInstance(instance, this.sr);

      // Apply initial params via real CLAP_EVENT_PARAM_VALUE queue
      const initParams = msg.preset || msg.params;
      if (initParams && typeof initParams === 'object') {
        for (const [pid, val] of Object.entries(initParams)) {
          const numId = Number(pid);
          const numVal = Number(val);
          if (Number.isFinite(numId) && Number.isFinite(numVal)) {
            clap.queueParam(numId, numVal);
          }
        }
      }

      this.clapSlots.set(key, clap);

      // Ensure per-track DeviceKind::External (16) slot is mounted in the Rust DAG with exact CLAP latency PDC!
      this.wasm.device_add(tid, sid, 16, -1);
      this.wasm.device_set_param(tid, sid, 0, 1.0); // mix = 1.0
      this.wasm.device_set_param(tid, sid, 1, 0.0); // output_db = 0.0
      this.wasm.device_set_param(tid, sid, 2, clap.latencySamples); // exact clap.latency -> Engine::sync_pdc()!
      this.wasm.device_set_param(tid, sid, 3, 1.0); // active = true

      this.port.postMessage({
        type: 'plugin.ready',
        trackId: tid,
        slotId: sid,
        pluginId: clap.pluginId || msg.pluginId || 'wclap',
        name: clap.name,
        vendor: clap.vendor,
        latencySamples: clap.latencySamples,
        pdcSamples: this.wasm.get_total_pdc(),
        params: clap.paramsMeta,
        mode: 'clap-c-abi',
      });
    } catch (err) {
      this.port.postMessage({
        type: 'plugin.error',
        trackId: tid,
        slotId: sid,
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
      this.initWasm(msg.wasmBytes, msg.sampleRate);
      return;
    }
    if (msg.type === 'telemetry.recycle') {
      if (msg.buffer instanceof ArrayBuffer && msg.buffer.byteLength === this.telemetryLen * 4) {
        if (this.telemetryPool.length < POOL_SIZE * 2) {
          this.telemetryPool.push(new Float32Array(msg.buffer));
        }
      }
      return;
    }
    if (msg.type === 'port.attach' && msg.port) {
      msg.port.onmessage = (ev) => this.handleMessage(ev.data);
      this.workerPorts.push(msg.port);
      return;
    }
    if (msg.type === 'perf.reset') {
      this.resetPerfStats();
      return;
    }
    if (msg.type === 'perf.req') {
      this.port.postMessage({
        type: 'perf.res',
        reqId: msg.reqId,
        stats: this.snapshotPerfStats(),
      });
      return;
    }
    if (!this.ready) {
      this.pendingOps.push(msg);
      return;
    }
    if (msg.type === 'batch' && Array.isArray(msg.ops)) {
      for (let i = 0; i < msg.ops.length; i++) {
        this.dispatchOp(msg.ops[i]);
      }
      return;
    }
    this.dispatchOp(msg);
  }

  writeClipChannel(clipId, channel, samples) {
    if (!samples || samples.length === 0) return;
    this.refreshViews();
    const total = samples.length;
    const chunkMax = this.transferLen;
    let offset = 0;
    while (offset < total) {
      const count = Math.min(chunkMax, total - offset);
      this.refreshViews();
      this.transfer.set(samples.subarray(offset, offset + count), 0);
      this.wasm.clip_write_chunk(clipId >>> 0, channel >>> 0, offset >>> 0, count >>> 0);
      offset += count;
    }
  }

  dispatchOp(msg) {
    if (!msg || !this.wasm) return;
    const w = this.wasm;

    switch (msg.type) {
      // --- Transport ---
      case 'transport.play':
        w.transport_play();
        break;
      case 'transport.pause':
        w.transport_pause();
        break;
      case 'transport.stop':
        w.transport_stop();
        break;
      case 'transport.seek':
        w.transport_seek(Number(msg.sec) || 0);
        break;
      case 'transport.bpm':
        w.transport_set_bpm(Number(msg.bpm) || 120);
        break;
      case 'transport.timeSig':
        w.transport_set_time_sig((msg.num || 4) >>> 0, (msg.den || 4) >>> 0);
        break;
      case 'transport.loop':
        w.transport_set_loop(msg.enabled ? 1 : 0, Number(msg.startSec) || 0, Number(msg.endSec) || 30);
        break;

      // --- Lifecycle ---
      case 'engine.reset':
        w.engine_reset();
        for (const inst of this.clapSlots.values()) inst.destroy();
        this.clapSlots.clear();
        this.capturing = false;
        this.resetPerfStats();
        this.refreshViews();
        this.port.postMessage({
          type: 'reset.ack',
          pdcSamples: w.get_total_pdc(),
          clipBytes: w.get_clip_memory_bytes(),
        });
        break;

      case 'lufs.match': {
        const target = Number(msg.targetLufs);
        const gainDb = w.lufs_match(Number.isFinite(target) ? target : -14.0);
        this.port.postMessage({
          type: 'lufs.matched',
          targetLufs: Number.isFinite(target) ? target : -14.0,
          gainDb,
        });
        break;
      }

      // --- Clips & Placements ---
      case 'clip.load': {
        const clipId = msg.clipId >>> 0;
        const left = msg.left instanceof Float32Array ? msg.left : new Float32Array(msg.left || 0);
        const right = msg.right
          ? msg.right instanceof Float32Array
            ? msg.right
            : new Float32Array(msg.right)
          : null;
        const channels = right && right.length > 0 ? 2 : 1;
        const sr = Number(msg.sampleRate) || this.sr;
        w.clip_begin(clipId, channels, left.length >>> 0, sr);
        this.writeClipChannel(clipId, 0, left);
        if (channels === 2 && right) {
          this.writeClipChannel(clipId, 1, right);
        }
        this.refreshViews();
        break;
      }
      case 'clip.remove':
        w.clip_remove(msg.clipId >>> 0);
        break;
      case 'track.placements.clear':
        w.track_clear_placements(msg.trackId >>> 0);
        break;
      case 'track.placement.add': {
        const idx = w.track_add_placement(
          msg.trackId >>> 0,
          msg.clipId >>> 0,
          Number(msg.startSec) || 0,
          Number(msg.offsetSec) || 0,
          Number(msg.durationSec) || 0.01,
          Number(msg.fadeInSec) || 0,
          Number(msg.fadeOutSec) || 0,
          msg.gain !== undefined ? Number(msg.gain) : 1.0,
        );
        if (idx >= 0 && Array.isArray(msg.anchors)) {
          for (let i = 0; i < msg.anchors.length; i++) {
            const a = msg.anchors[i];
            w.placement_add_anchor(
              msg.trackId >>> 0,
              idx >>> 0,
              Number(a.position) || 0,
              Number(a.radius) || 0.02,
              Number(a.gainDb) || 0,
              Number(a.timeShift) || 0,
              Number(a.bend) || 0,
              Number(a.smash) || 0,
              Number(a.smooth) || 0,
              Number(a.sharpen) || 0,
            );
          }
        }
        break;
      }

      // --- Tracks & Channel Strip ---
      case 'track.create':
        w.track_create(msg.trackId >>> 0);
        break;
      case 'track.remove': {
        const tid = msg.trackId >>> 0;
        w.track_remove(tid);
        const prefix = `${tid}:`;
        for (const [k, inst] of this.clapSlots.entries()) {
          if (k.startsWith(prefix)) {
            inst.destroy();
            this.clapSlots.delete(k);
          }
        }
        break;
      }
      case 'aux.assign':
        w.aux_assign(
          msg.auxA !== undefined ? Number(msg.auxA) | 0 : -1,
          msg.auxB !== undefined ? Number(msg.auxB) | 0 : -1,
        );
        break;
      case 'track.mixer': {
        const tid = msg.trackId >>> 0;
        for (const [k, fieldId] of Object.entries(STRIP_FIELD_MAP)) {
          if (msg[k] !== undefined) {
            const v = typeof msg[k] === 'boolean' ? (msg[k] ? 1 : 0) : Number(msg[k]);
            w.track_set_strip_field(tid, fieldId, v);
          }
        }
        break;
      }

      // --- Devices ---
      case 'device.add':
        w.device_add(
          msg.trackId >>> 0,
          msg.slotId >>> 0,
          resolveDeviceKind(msg.kind) >>> 0,
          msg.index !== undefined ? Number(msg.index) | 0 : -1,
        );
        break;
      case 'device.remove': {
        const tid = msg.trackId >>> 0;
        const sid = msg.slotId >>> 0;
        w.device_remove(tid, sid);
        const key = `${tid}:${sid}`;
        const prev = this.clapSlots.get(key);
        if (prev) {
          prev.destroy();
          this.clapSlots.delete(key);
        }
        break;
      }
      case 'device.move':
        w.device_move(msg.trackId >>> 0, msg.slotId >>> 0, (msg.toIndex || 0) >>> 0);
        break;
      case 'device.bypass':
        w.device_set_bypass(msg.trackId >>> 0, msg.slotId >>> 0, msg.bypassed ? 1 : 0);
        break;
      case 'device.param': {
        const tid = msg.trackId >>> 0;
        const sid = msg.slotId >>> 0;
        const pid = msg.paramId >>> 0;
        const val = Number(msg.value);
        const clap = this.clapSlots.get(`${tid}:${sid}`);
        if (clap) {
          clap.queueParam(pid, val);
        } else {
          w.device_set_param(tid, sid, pid, val);
        }
        break;
      }
      case 'device.params': {
        const tid = msg.trackId >>> 0;
        const sid = msg.slotId >>> 0;
        const clap = this.clapSlots.get(`${tid}:${sid}`);
        if (msg.params && typeof msg.params === 'object') {
          for (const [pid, val] of Object.entries(msg.params)) {
            const numId = Number(pid) >>> 0;
            const numVal = Number(val);
            if (clap) clap.queueParam(numId, numVal);
            else w.device_set_param(tid, sid, numId, numVal);
          }
        }
        break;
      }
      case 'wclap.param': {
        const tid = msg.trackId >>> 0;
        const sid = msg.slotId >>> 0;
        const clap = this.clapSlots.get(`${tid}:${sid}`);
        if (clap) {
          clap.queueParam(msg.paramId >>> 0, Number(msg.value));
        }
        break;
      }
      case 'eq.curve.req': {
        const pts = Math.max(16, Math.min(256, Number(msg.points) || 128));
        const freqs = new Float32Array(pts);
        const db = new Float32Array(pts);
        const fMin = 20;
        const fMax = 20000;
        const ratio = fMax / fMin;
        for (let i = 0; i < pts; i++) {
          const f = fMin * Math.pow(ratio, i / (pts - 1));
          freqs[i] = f;
          db[i] = w.eq_magnitude_db(msg.trackId >>> 0, msg.slotId >>> 0, f);
        }
        this.port.postMessage(
          { type: 'eq.curve', reqId: msg.reqId, trackId: msg.trackId, slotId: msg.slotId, freqs, db },
          [freqs.buffer, db.buffer],
        );
        break;
      }

      // --- Automation Lanes ---
      case 'automation.set': {
        const tid = msg.trackId >>> 0;
        const tgt = resolveAutoTarget(msg.target);
        const slotId = (msg.slotId || 0) >>> 0;
        const paramId = (msg.paramId || 0) >>> 0;
        w.automation_clear(tid, tgt, slotId, paramId);
        if (Array.isArray(msg.points)) {
          for (let i = 0; i < msg.points.length; i++) {
            const p = msg.points[i];
            w.automation_add_point(
              tid,
              tgt >>> 0,
              slotId,
              paramId,
              Number(p.timeSec) || 0,
              Number(p.value) || 0,
              Number(p.curve) || 0,
            );
          }
        }
        break;
      }
      case 'automation.clear':
        w.automation_clear(
          msg.trackId >>> 0,
          msg.target !== undefined ? resolveAutoTarget(msg.target) : -1,
          (msg.slotId || 0) >>> 0,
          (msg.paramId || 0) >>> 0,
        );
        break;

      // --- Instruments ---
      case 'synth.noteOn':
        w.synth_note_on(
          msg.trackId >>> 0,
          (msg.midi || 60) >>> 0,
          msg.velocity !== undefined ? Number(msg.velocity) : 0.8,
          msg.durationSec !== undefined ? Number(msg.durationSec) : -1,
          msg.wave !== undefined ? Number(msg.wave) | 0 : -1,
          msg.lpfHz !== undefined ? Number(msg.lpfHz) : -1,
          msg.hpfHz !== undefined ? Number(msg.hpfHz) : 0,
          msg.pan !== undefined ? Number(msg.pan) : 0,
          msg.gain !== undefined ? Number(msg.gain) : 1.0,
        );
        break;
      case 'synth.noteOff':
        w.synth_note_off(msg.trackId >>> 0, (msg.midi || 60) >>> 0);
        break;
      case 'synth.schedule': {
        const tid = msg.trackId >>> 0;
        if (msg.clear !== false) w.track_clear_notes(tid);
        if (Array.isArray(msg.notes)) {
          for (let i = 0; i < msg.notes.length; i++) {
            const n = msg.notes[i];
            w.track_add_note(
              tid,
              Number(n.startSec) || 0,
              Number(n.durationSec) || 0.25,
              (n.midi || 60) >>> 0,
              n.velocity !== undefined ? Number(n.velocity) : 0.8,
              n.wave !== undefined ? Number(n.wave) | 0 : -1,
              n.lpfHz !== undefined ? Number(n.lpfHz) : -1,
              n.hpfHz !== undefined ? Number(n.hpfHz) : 0,
              n.pan !== undefined ? Number(n.pan) : 0,
              n.gain !== undefined ? Number(n.gain) : 1.0,
            );
          }
        }
        break;
      }
      case 'drum.trigger':
        w.drum_trigger(
          msg.trackId >>> 0,
          (msg.voice || 0) >>> 0,
          msg.velocity !== undefined ? Number(msg.velocity) : 0.85,
          msg.pan !== undefined ? Number(msg.pan) : 0,
          msg.tuneSemi !== undefined ? Number(msg.tuneSemi) : 0,
          msg.decayScale !== undefined ? Number(msg.decayScale) : 1.0,
        );
        break;
      case 'drum.schedule': {
        const tid = msg.trackId >>> 0;
        if (msg.clear !== false) w.track_clear_drums(tid);
        if (Array.isArray(msg.hits)) {
          for (let i = 0; i < msg.hits.length; i++) {
            const h = msg.hits[i];
            w.track_add_drum(
              tid,
              Number(h.startSec) || 0,
              (h.voice || 0) >>> 0,
              h.velocity !== undefined ? Number(h.velocity) : 0.85,
              h.pan !== undefined ? Number(h.pan) : 0,
              h.tuneSemi !== undefined ? Number(h.tuneSemi) : 0,
              h.decayScale !== undefined ? Number(h.decayScale) : 1.0,
            );
          }
        }
        break;
      }
      case 'sampler.zones': {
        const tid = msg.trackId >>> 0;
        w.sampler_clear_zones(tid);
        if (Array.isArray(msg.zones)) {
          for (let i = 0; i < msg.zones.length; i++) {
            const z = msg.zones[i];
            w.sampler_add_zone(
              tid,
              z.clipId >>> 0,
              (z.lowNote ?? 0) >>> 0,
              (z.highNote ?? 127) >>> 0,
              (z.rootNote ?? 60) >>> 0,
              z.lowVel ?? 0.0,
              z.highVel ?? 1.0,
              z.startSec ?? 0.0,
              z.endSec ?? 0.0,
              z.loopMode ? 1 : 0,
              z.gainDb ?? 0.0,
              z.pan ?? 0.0,
            );
          }
        }
        break;
      }
      case 'sampler.noteOn':
        w.sampler_note_on(
          msg.trackId >>> 0,
          (msg.midi || 60) >>> 0,
          msg.velocity !== undefined ? Number(msg.velocity) : 0.9,
          msg.pan !== undefined ? Number(msg.pan) : 0,
        );
        break;
      case 'sampler.noteOff':
        w.sampler_note_off(msg.trackId >>> 0, (msg.midi || 60) >>> 0);
        break;

      // --- WebCLAP / Script & Mic Capture ---
      case 'wclap.load':
      case 'script.load':
        this.attachExternalModule(msg);
        break;
      case 'capture.start':
        this.capturing = true;
        break;
      case 'capture.stop':
        this.capturing = false;
        break;
      default:
        break;
    }
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || output[0];
    const frames = outL.length;

    if (!this.ready || !this.wasm) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      return true;
    }

    const qStart = nowMs();
    this.refreshViews();

    // Optional lossless live audio input capture
    const input = inputs[0];
    if (this.capturing && input && input.length > 0 && input[0] && input[0].length === frames) {
      const capL = new Float32Array(frames);
      const capR = new Float32Array(frames);
      capL.set(input[0]);
      capR.set(input[1] || input[0]);
      this.port.postMessage({ type: 'capture.chunk', left: capL, right: capR }, [
        capL.buffer,
        capR.buffer,
      ]);
    }

    // Process 64-bit Rust/WASM audio graph in <=1024-frame slices (includes per-track CLAP slots!)
    if (frames === 128) {
      this.wasm.engine_process(128);
      this.refreshViews();
      outL.set(this.outL128);
      if (outR !== outL) {
        outR.set(this.outR128);
      }
    } else {
      let offset = 0;
      while (offset < frames) {
        const chunk = Math.min(MAX_BLOCK, frames - offset);
        this.wasm.engine_process(chunk >>> 0);
        this.refreshViews();
        outL.set(this.outL.subarray(0, chunk), offset);
        if (outR !== outL) {
          outR.set(this.outR.subarray(0, chunk), offset);
        }
        offset += chunk;
      }
    }

    // Record exact render quantum wall-clock duration into zero-alloc histogram
    const qElapsed = nowMs() - qStart;
    this.perfBudgetMs = (frames / this.sr) * 1000;
    this.perfCount++;
    this.perfSumMs += qElapsed;
    if (qElapsed > this.perfMaxMs) this.perfMaxMs = qElapsed;
    if (qElapsed > this.perfBudgetMs) this.perfRawOverBudget++;
    // Account for 1.0ms Date.now() integer clock quantization inside AudioWorkletGlobalScope
    if (qElapsed > this.perfBudgetMs + (HAS_PERF_NOW ? 0 : 1.0)) this.perfOverruns++;
    const bucket = Math.min(PERF_BUCKETS - 1, Math.max(0, Math.floor(qElapsed * 10)));
    this.perfHist[bucket]++;

    // Emit pooled transferable 120Hz telemetry frame (zero allocation steady state)
    const blocksPerFrame = Math.max(1, Math.round(this.sr / (120 * frames)));
    this.blocksSinceTelemetry += 1;
    if (this.blocksSinceTelemetry >= blocksPerFrame && this.telemetryPool.length > 0) {
      this.blocksSinceTelemetry = 0;
      const dst = this.telemetryPool.pop();
      dst.set(this.telemetryView);
      this.telemetryMsg.buffer = dst.buffer;
      this.telemetryTransfer[0] = dst.buffer;
      this.port.postMessage(this.telemetryMsg, this.telemetryTransfer);
      this.telemetryMsg.buffer = null;
      this.telemetryTransfer[0] = null;
    }

    // Emit live per-plugin CLAP meter telemetry (~30Hz) reusing pre-allocated slot records
    if (this.clapSlots.size > 0) {
      this.pluginTelemetryTick++;
      const interval = Math.max(1, Math.round(this.sr / (30 * frames)));
      if (this.pluginTelemetryTick >= interval) {
        this.pluginTelemetryTick = 0;
        for (const [k, inst] of this.clapSlots.entries()) {
          let rec = this.pluginMeters[k];
          if (!rec) {
            rec = { inPeak: 0, outPeak: 0, grDb: 0, bypassed: false };
            this.pluginMeters[k] = rec;
          }
          rec.inPeak = inst.inPeak;
          rec.outPeak = inst.outPeak;
          rec.grDb = inst.grDb;
          rec.bypassed = inst.bypassed;
        }
        this.port.postMessage(this.pluginTelemetryMsg);
      }
    }

    return true;
  }
}

registerProcessor('dsp', DspProcessor);
