/**
 * Shared Zero-DOM CLAP 1.2.11 C-ABI Offline / Worker Runner (`clap.ts`)
 * - Single canonical implementation used by both `engine/render.ts` and `worker/bounce.ts`
 * - Supports stereo main + sidechain audio ports, sample-accurate params/modulation,
 *   MPE/Strudel per-note expressions, binary state load, HRIR/weight sidecars,
 *   and dynamic latency/tail refresh with zero DOM dependencies.
 */

export const MAX_CLAP_BLOCK = 1024;
export const MAX_CLAP_EVENTS = 512;
export const SYNTH_PLUGIN_ID = 'space.rawchunks.synth';
const CLAP_MAX_STATE_BYTES = 16 * 1024 * 1024;
export const CLAP_PARAM_IS_READONLY = 1 << 3;
export const CLAP_PARAM_IS_MODULATABLE = 1 << 10;
const PARAM_KIND_MOD = 1;

interface ClapParamMeta {
  min: number;
  max: number;
  default: number;
  flags: number;
}

export interface ClapNoteEvent {
  sample: number;
  kind: 'on' | 'off' | 'expr' | 'param';
  midi: number;
  velocity: number;
  channel: number;
  expressionId?: number;
  paramId?: number;
  value?: number;
}

export interface ClapRawNote {
  kind: number;
  key: number;
  value: number;
  channel: number;
  offset: number;
  exprId: number;
  port: number;
}

export interface ClapTransportResolver {
  secToBeat?: (sec: number) => number;
  bpmAtSec?: (sec: number) => number;
  barAtBeat?: (beat: number) => number;
  barStartBeat?: (beat: number) => number;
}

// Portable WASM trampoline for clap_input_events_t (s: size, g: get) + clap_output_events_t (p: try_push)
const CLAP_EVENTS_TRAMPOLINE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x0c, 0x02,
  0x60, 0x01, 0x7f, 0x01, 0x7f,
  0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x02, 0x19, 0x03,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x73, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x67, 0x00, 0x01,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x70, 0x00, 0x01,
  0x07, 0x0d, 0x03,
  0x01, 0x73, 0x00, 0x00,
  0x01, 0x67, 0x00, 0x01,
  0x01, 0x70, 0x00, 0x02,
]);

// Portable WASM trampoline for clap_ostream_t.write / clap_istream_t.read: (i32,i32,i64)->i64
const CLAP_STREAM_TRAMPOLINE_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x08, 0x01,
  0x60, 0x03, 0x7f, 0x7f, 0x7e, 0x01, 0x7e,
  0x02, 0x11, 0x02,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x77, 0x00, 0x00,
  0x03, 0x65, 0x6e, 0x76, 0x01, 0x72, 0x00, 0x00,
  0x07, 0x09, 0x02,
  0x01, 0x77, 0x00, 0x00,
  0x01, 0x72, 0x00, 0x01,
]);

let cachedEventsTrampMod: WebAssembly.Module | null = null;
let cachedStreamTrampMod: WebAssembly.Module | null = null;

function getEventsTrampoline(): WebAssembly.Module {
  if (!cachedEventsTrampMod) {
    cachedEventsTrampMod = new WebAssembly.Module(CLAP_EVENTS_TRAMPOLINE_WASM);
  }
  return cachedEventsTrampMod;
}

function getStreamTrampoline(): WebAssembly.Module {
  if (!cachedStreamTrampMod) {
    cachedStreamTrampMod = new WebAssembly.Module(CLAP_STREAM_TRAMPOLINE_WASM);
  }
  return cachedStreamTrampMod;
}

export function createSandboxedWasiImports(): WebAssembly.Imports {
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

export function decodeBase64Bytes(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function writeCStr(memory: WebAssembly.Memory, alloc: (n: number) => number, str: string): number {
  const ptr = alloc(str.length + 1) >>> 0;
  const u8 = new Uint8Array(memory.buffer, ptr, str.length + 1);
  for (let i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0x7f;
  u8[str.length] = 0;
  return ptr;
}

function readCStr(memory: WebAssembly.Memory, ptr: number, maxLen = 256): string {
  if (!ptr || ptr >= memory.buffer.byteLength) return '';
  const u8 = new Uint8Array(memory.buffer);
  const limit = Math.min(u8.length, ptr + maxLen);
  let end = ptr;
  while (end < limit && u8[end] !== 0) end++;
  let out = '';
  for (let i = ptr; i < end; i++) out += String.fromCharCode(u8[i]);
  return out;
}

function allocZeroed(memory: WebAssembly.Memory, alloc: (n: number) => number, byteLength: number): number {
  const ptr = alloc(byteLength) >>> 0;
  if (ptr > 0 && ptr + byteLength <= memory.buffer.byteLength) {
    new Uint8Array(memory.buffer, ptr, byteLength).fill(0);
  }
  return ptr;
}

export class ClapInstance {
  private memory: WebAssembly.Memory;
  private table: WebAssembly.Table;
  private alloc: (n: number) => number;
  private free: (p: number) => void;
  private pluginPtr = 0;
  private fnDestroy: ((p: number) => void) | null = null;
  private fnDeactivate: ((p: number) => void) | null = null;
  private fnStop: ((p: number) => void) | null = null;
  private fnProcess: (p: number, proc: number) => number;
  private fnGetExt: (p: number, id: number) => number;
  private fnLoadHrir: ((p: number, ptr: number, len: number) => number) | null = null;
  private fnLoadWeights: ((p: number, ptr: number, len: number) => number) | null = null;
  private fnParamGetValue: ((p: number, id: number, outPtr: number) => number) | null = null;
  private fnParamFlush: ((p: number, inEv: number, outEv: number) => void) | null = null;
  private fnGetLatency: ((p: number) => number) | null = null;
  private fnGetTail: ((p: number) => number) | null = null;
  private paramMetaById = new Map<number, ClapParamMeta>();
  private paramBaseValues = new Map<number, number>();
  private inLPtr: number;
  private inRPtr: number;
  private scLPtr: number;
  private scRPtr: number;
  private outLPtr: number;
  private outRPtr: number;
  private eventsPoolPtr: number;
  private inEventsPtr: number;
  private outEventsPtr: number;
  private transportPtr: number;
  private processPtr: number;
  private valBufPtr: number;
  private bpm: number;
  private tsigNum: number;
  private tsigDen: number;
  private sampleRate: number;
  private startOffsetFrames = 0;
  private processedFrames = 0;
  private pendingIds = new Uint32Array(MAX_CLAP_EVENTS);
  private pendingVals = new Float64Array(MAX_CLAP_EVENTS);
  private pendingOffsets = new Uint32Array(MAX_CLAP_EVENTS);
  private pendingKinds = new Uint8Array(MAX_CLAP_EVENTS);
  private pendingCount = 0;
  private evOrder = new Uint16Array(MAX_CLAP_EVENTS);
  private evTimes = new Uint32Array(MAX_CLAP_EVENTS);
  private evRanks = new Uint8Array(MAX_CLAP_EVENTS);
  private rawNotes: ClapRawNote[] = [];
  private scheduledNotes: ClapNoteEvent[] = [];
  private noteCursor = 0;
  private notesSorted = true;
  private activeEventCount = 0;
  private cachedBuf: ArrayBuffer | null = null;
  private inL!: Float32Array;
  private inR!: Float32Array;
  private scL!: Float32Array;
  private scR!: Float32Array;
  private outL!: Float32Array;
  private outR!: Float32Array;
  private dv!: DataView;
  public latencySamples = 0;
  public tailSamples = 0;
  public hasNotePorts = false;
  public hasSidechain = false;
  public pluginId = '';
  public isInstrument = false;

  constructor(
    instance: WebAssembly.Instance,
    sampleRate: number,
    bpm = 120,
    tsigNum = 4,
    tsigDen = 4,
    startSec = 0,
  ) {
    this.sampleRate = sampleRate;
    this.bpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
    this.tsigNum = Math.max(1, Math.min(32, Math.round(tsigNum || 4)));
    this.tsigDen = Math.max(1, Math.min(32, Math.round(tsigDen || 4)));
    this.startOffsetFrames = Math.max(0, Math.round(startSec * sampleRate));

    const exp = instance.exports as Record<string, unknown>;
    this.memory = exp.memory as WebAssembly.Memory;
    this.table = exp.__indirect_function_table as WebAssembly.Table;
    this.alloc = (exp.malloc || exp.wclap_alloc) as (n: number) => number;
    this.free = ((exp.free || exp.wclap_free) as ((p: number) => void) | undefined) ?? (() => {});
    this.fnLoadHrir =
      typeof exp.load_hrir === 'function'
        ? (exp.load_hrir as (p: number, ptr: number, len: number) => number)
        : null;
    this.fnLoadWeights =
      typeof exp.load_weights === 'function'
        ? (exp.load_weights as (p: number, ptr: number, len: number) => number)
        : null;
    if (!this.memory || !this.table || !this.alloc || !exp.clap_entry) {
      throw new Error('Incompatible audio plugin binary');
    }

    const rawEntry = exp.clap_entry as { value?: number } | number;
    const entryPtr =
      (typeof rawEntry === 'object' && rawEntry !== null && 'value' in rawEntry
        ? Number(rawEntry.value)
        : Number(rawEntry)) >>> 0;

    const dv = new DataView(this.memory.buffer);
    const entryInitIdx = dv.getUint32(entryPtr + 12, true);
    const entryGetFactoryIdx = dv.getUint32(entryPtr + 20, true);

    const emptyStr = writeCStr(this.memory, this.alloc, '');
    if (entryInitIdx) {
      (this.table.get(entryInitIdx) as (p: number) => number)(emptyStr);
    }

    const facIdStr = writeCStr(this.memory, this.alloc, 'clap.plugin-factory');
    const factoryPtr = ((this.table.get(entryGetFactoryIdx) as (s: number) => number)(facIdStr) >>> 0);
    if (!factoryPtr) throw new Error('Audio plugin factory unavailable');

    const dvFac = new DataView(this.memory.buffer);
    const getDescIdx = dvFac.getUint32(factoryPtr + 4, true);
    const createPluginIdx = dvFac.getUint32(factoryPtr + 8, true);

    const descPtr = ((this.table.get(getDescIdx) as (f: number, i: number) => number)(factoryPtr, 0) >>> 0);
    if (!descPtr) throw new Error('Audio plugin descriptor unavailable');
    const dvDesc = new DataView(this.memory.buffer);
    const idPtr = dvDesc.getUint32(descPtr + 12, true);
    this.pluginId = readCStr(this.memory, idPtr);
    const featuresPtr = dvDesc.getUint32(descPtr + 44, true);
    const features: string[] = [];
    if (featuresPtr > 0 && featuresPtr + 4 <= this.memory.buffer.byteLength) {
      for (let fi = 0; fi < 16; fi++) {
        const off = featuresPtr + fi * 4;
        if (off + 4 > this.memory.buffer.byteLength) break;
        const fPtr = dvDesc.getUint32(off, true);
        if (!fPtr) break;
        const feat = readCStr(this.memory, fPtr);
        if (feat) features.push(feat);
      }
    }
    this.isInstrument =
      this.pluginId === SYNTH_PLUGIN_ID ||
      features.some((f) => f === 'instrument' || f === 'synthesizer' || f === 'sampler');

    // 48-byte zeroed clap_host_t (CLAP 1.2.11 wasm32 ABI)
    const hostPtr = allocZeroed(this.memory, this.alloc, 48);
    const hostNamePtr = writeCStr(this.memory, this.alloc, 'Studio');
    const hostVendorPtr = writeCStr(this.memory, this.alloc, 'Studio');
    const dvHost = new DataView(this.memory.buffer);
    dvHost.setUint32(hostPtr + 0, 1, true);
    dvHost.setUint32(hostPtr + 4, 2, true);
    dvHost.setUint32(hostPtr + 8, 11, true);
    dvHost.setUint32(hostPtr + 16, hostNamePtr, true);
    dvHost.setUint32(hostPtr + 20, hostVendorPtr, true);

    this.pluginPtr =
      ((this.table.get(createPluginIdx) as (f: number, h: number, id: number) => number)(
        factoryPtr,
        hostPtr,
        idPtr,
      ) >>> 0);
    if (!this.pluginPtr) throw new Error('Audio plugin instantiation failed');

    const dvP = new DataView(this.memory.buffer);
    const fnInit = this.table.get(dvP.getUint32(this.pluginPtr + 8, true)) as (p: number) => number;
    this.fnDestroy = this.table.get(dvP.getUint32(this.pluginPtr + 12, true)) as (p: number) => void;
    const fnActivate = this.table.get(dvP.getUint32(this.pluginPtr + 16, true)) as (
      p: number,
      sr: number,
      minF: number,
      maxF: number,
    ) => number;
    this.fnDeactivate = this.table.get(dvP.getUint32(this.pluginPtr + 20, true)) as (p: number) => void;
    const fnStart = this.table.get(dvP.getUint32(this.pluginPtr + 24, true)) as (p: number) => number;
    this.fnStop = this.table.get(dvP.getUint32(this.pluginPtr + 28, true)) as (p: number) => void;
    this.fnProcess = this.table.get(dvP.getUint32(this.pluginPtr + 36, true)) as (
      p: number,
      proc: number,
    ) => number;
    this.fnGetExt = this.table.get(dvP.getUint32(this.pluginPtr + 40, true)) as (
      p: number,
      id: number,
    ) => number;

    if (!fnInit(this.pluginPtr)) throw new Error('Audio plugin init failed');
    fnActivate(this.pluginPtr, sampleRate, 1, MAX_CLAP_BLOCK);
    fnStart(this.pluginPtr);

    const paramsIdStr = writeCStr(this.memory, this.alloc, 'clap.params');
    const paramsExtPtr = this.fnGetExt(this.pluginPtr, paramsIdStr) >>> 0;
    this.free(paramsIdStr);
    if (paramsExtPtr) {
      const dvPar = new DataView(this.memory.buffer);
      const countIdx = dvPar.getUint32(paramsExtPtr + 0, true);
      const infoIdx = dvPar.getUint32(paramsExtPtr + 4, true);
      const getValIdx = dvPar.getUint32(paramsExtPtr + 8, true);
      const flushIdx = dvPar.getUint32(paramsExtPtr + 20, true);
      const countFn = countIdx ? (this.table.get(countIdx) as (p: number) => number) : null;
      const infoFn = infoIdx
        ? (this.table.get(infoIdx) as (p: number, idx: number, outPtr: number) => number)
        : null;
      if (getValIdx) {
        this.fnParamGetValue = this.table.get(getValIdx) as (p: number, id: number, outPtr: number) => number;
      }
      if (flushIdx) {
        this.fnParamFlush = this.table.get(flushIdx) as (p: number, inEv: number, outEv: number) => void;
      }
      if (countFn && infoFn) {
        const count = countFn(this.pluginPtr) >>> 0;
        const infoBuf = allocZeroed(this.memory, this.alloc, 1328);
        for (let i = 0; i < count; i++) {
          if (infoFn(this.pluginPtr, i, infoBuf)) {
            const dvi = new DataView(this.memory.buffer);
            const pid = dvi.getUint32(infoBuf + 0, true);
            const flags = dvi.getUint32(infoBuf + 4, true);
            const min = dvi.getFloat64(infoBuf + 1296, true);
            const max = dvi.getFloat64(infoBuf + 1304, true);
            const def = dvi.getFloat64(infoBuf + 1312, true);
            this.paramMetaById.set(pid, { min, max, default: def, flags });
            if ((flags & CLAP_PARAM_IS_READONLY) === 0) {
              this.paramBaseValues.set(pid, def);
            }
          }
        }
        this.free(infoBuf);
      }
    }

    const latIdStr = writeCStr(this.memory, this.alloc, 'clap.latency');
    const latExtPtr = this.fnGetExt(this.pluginPtr, latIdStr) >>> 0;
    this.free(latIdStr);
    if (latExtPtr) {
      const getLatIdx = new DataView(this.memory.buffer).getUint32(latExtPtr + 0, true);
      if (getLatIdx) {
        this.fnGetLatency = this.table.get(getLatIdx) as (p: number) => number;
        this.latencySamples = this.fnGetLatency(this.pluginPtr) >>> 0;
      }
    }

    const tailIdStr = writeCStr(this.memory, this.alloc, 'clap.tail');
    const tailExtPtr = this.fnGetExt(this.pluginPtr, tailIdStr) >>> 0;
    this.free(tailIdStr);
    if (tailExtPtr) {
      const getTailIdx = new DataView(this.memory.buffer).getUint32(tailExtPtr + 0, true);
      if (getTailIdx) {
        const getTailFn = this.table.get(getTailIdx) as ((p: number) => number) | undefined;
        if (getTailFn) {
          this.fnGetTail = getTailFn;
          this.tailSamples = getTailFn(this.pluginPtr) >>> 0;
        }
      }
    }

    const audioPortsIdStr = writeCStr(this.memory, this.alloc, 'clap.audio-ports');
    const audioPortsExtPtr = this.fnGetExt(this.pluginPtr, audioPortsIdStr) >>> 0;
    this.free(audioPortsIdStr);
    if (audioPortsExtPtr) {
      const countFn = this.table.get(
        new DataView(this.memory.buffer).getUint32(audioPortsExtPtr + 0, true),
      ) as ((p: number, isInput: number) => number) | undefined;
      if (countFn) {
        this.hasSidechain = (countFn(this.pluginPtr, 1) >>> 0) >= 2;
      }
    }

    const noteIdStr = writeCStr(this.memory, this.alloc, 'clap.note-ports');
    const noteExtPtr = this.fnGetExt(this.pluginPtr, noteIdStr) >>> 0;
    this.free(noteIdStr);
    if (noteExtPtr) {
      const countFn = this.table.get(
        new DataView(this.memory.buffer).getUint32(noteExtPtr + 0, true),
      ) as ((p: number, isInput: number) => number) | undefined;
      if (countFn) {
        this.hasNotePorts = (countFn(this.pluginPtr, 1) >>> 0) > 0;
      }
    }

    this.inLPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.inRPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.scLPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.scRPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.outLPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.outRPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    const inChanPtrs = allocZeroed(this.memory, this.alloc, 8);
    const scChanPtrs = allocZeroed(this.memory, this.alloc, 8);
    const outChanPtrs = allocZeroed(this.memory, this.alloc, 8);
    // 2 contiguous clap_audio_buffer_t structs (24 bytes each): [0] = main stereo, [1] = sidechain stereo
    const inAudioBufPtr = allocZeroed(this.memory, this.alloc, 48);
    const outAudioBufPtr = allocZeroed(this.memory, this.alloc, 24);
    this.eventsPoolPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_EVENTS * 48);
    this.inEventsPtr = allocZeroed(this.memory, this.alloc, 12);
    this.outEventsPtr = allocZeroed(this.memory, this.alloc, 8);
    this.transportPtr = allocZeroed(this.memory, this.alloc, 104);
    this.processPtr = allocZeroed(this.memory, this.alloc, 40);
    this.valBufPtr = allocZeroed(this.memory, this.alloc, 8);

    const trampInst = new WebAssembly.Instance(getEventsTrampoline(), {
      env: {
        s: () => this.activeEventCount,
        g: (_listPtr: number, index: number) => this.eventsPoolPtr + this.evOrder[index >>> 0] * 48,
        p: () => 0,
      },
    });
    const baseTableIdx = this.table.grow(3);
    this.table.set(baseTableIdx, trampInst.exports.s);
    this.table.set(baseTableIdx + 1, trampInst.exports.g);
    this.table.set(baseTableIdx + 2, trampInst.exports.p);

    const dvSetup = new DataView(this.memory.buffer);
    dvSetup.setUint32(inChanPtrs + 0, this.inLPtr, true);
    dvSetup.setUint32(inChanPtrs + 4, this.inRPtr, true);
    dvSetup.setUint32(scChanPtrs + 0, this.scLPtr, true);
    dvSetup.setUint32(scChanPtrs + 4, this.scRPtr, true);
    dvSetup.setUint32(outChanPtrs + 0, this.outLPtr, true);
    dvSetup.setUint32(outChanPtrs + 4, this.outRPtr, true);
    dvSetup.setUint32(inAudioBufPtr + 0, inChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 8, 2, true);
    dvSetup.setUint32(inAudioBufPtr + 24, scChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 32, 2, true);
    dvSetup.setUint32(outAudioBufPtr + 0, outChanPtrs, true);
    dvSetup.setUint32(outAudioBufPtr + 8, 2, true);
    dvSetup.setUint32(this.inEventsPtr + 0, 0, true);
    dvSetup.setUint32(this.inEventsPtr + 4, baseTableIdx, true);
    dvSetup.setUint32(this.inEventsPtr + 8, baseTableIdx + 1, true);
    dvSetup.setUint32(this.outEventsPtr + 0, 0, true);
    dvSetup.setUint32(this.outEventsPtr + 4, baseTableIdx + 2, true);
    dvSetup.setUint32(this.transportPtr + 0, 104, true);
    dvSetup.setUint32(this.transportPtr + 4, 0, true);
    dvSetup.setUint16(this.transportPtr + 8, 0, true);
    dvSetup.setUint16(this.transportPtr + 10, 9, true);
    dvSetup.setUint32(this.transportPtr + 12, 0, true);
    dvSetup.setUint32(this.processPtr + 12, this.transportPtr, true);
    dvSetup.setUint32(this.processPtr + 16, inAudioBufPtr, true);
    dvSetup.setUint32(this.processPtr + 20, outAudioBufPtr, true);
    dvSetup.setUint32(this.processPtr + 24, 1, true);
    dvSetup.setUint32(this.processPtr + 28, 1, true);
    dvSetup.setUint32(this.processPtr + 32, this.inEventsPtr, true);
    dvSetup.setUint32(this.processPtr + 36, this.outEventsPtr, true);

    this.refreshViews();
  }

  public get requiresHrir(): boolean {
    return this.fnLoadHrir !== null;
  }

  public get requiresWeights(): boolean {
    return this.fnLoadWeights !== null;
  }

  public get hasScheduledNotes(): boolean {
    return this.scheduledNotes.length > 0;
  }

  public loadHrirBytes(bytes: Uint8Array): boolean {
    if (!this.fnLoadHrir || !bytes || bytes.byteLength === 0) return false;
    const ptr = this.alloc(bytes.byteLength >>> 0) >>> 0;
    if (!ptr) return false;
    try {
      this.refreshViews();
      new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes);
      const ok = this.fnLoadHrir(this.pluginPtr, ptr, bytes.byteLength >>> 0) >>> 0;
      this.refreshViews();
      return ok !== 0;
    } finally {
      this.free(ptr);
      this.refreshViews();
    }
  }

  public loadWeightsBytes(bytes: Uint8Array): boolean {
    if (!this.fnLoadWeights || !bytes || bytes.byteLength === 0) return false;
    const ptr = this.alloc(bytes.byteLength >>> 0) >>> 0;
    if (!ptr) return false;
    try {
      this.refreshViews();
      new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes);
      const ok = this.fnLoadWeights(this.pluginPtr, ptr, bytes.byteLength >>> 0) >>> 0;
      this.refreshViews();
      return ok !== 0;
    } finally {
      this.free(ptr);
      this.refreshViews();
    }
  }

  public loadState(stateBase64: string): boolean {
    if (!stateBase64) return false;
    let stateBytes: Uint8Array;
    try {
      stateBytes = decodeBase64Bytes(stateBase64);
    } catch (err) {
      console.warn('[clap] invalid plugin state encoding:', err);
      return false;
    }
    return this.loadStateBytes(stateBytes);
  }

  public loadStateBytes(stateBytes: Uint8Array): boolean {
    if (stateBytes.byteLength === 0 || stateBytes.byteLength > CLAP_MAX_STATE_BYTES) return false;
    const stateIdStr = writeCStr(this.memory, this.alloc, 'clap.state');
    const stateExtPtr = this.fnGetExt(this.pluginPtr, stateIdStr) >>> 0;
    this.free(stateIdStr);
    if (!stateExtPtr) return false;

    let readPos = 0;
    const streamTramp = new WebAssembly.Instance(getStreamTrampoline(), {
      env: {
        w: (): bigint => -1n,
        r: (_streamPtr: number, bufPtr: number, size: bigint): bigint => {
          const want = Number(size);
          if (want <= 0 || readPos >= stateBytes.byteLength) return 0n;
          const avail = Math.min(want, stateBytes.byteLength - readPos);
          if (bufPtr <= 0 || bufPtr + avail > this.memory.buffer.byteLength) return -1n;
          new Uint8Array(this.memory.buffer, bufPtr, avail).set(
            stateBytes.subarray(readPos, readPos + avail),
          );
          readPos += avail;
          return BigInt(avail);
        },
      },
    });
    const streamIdx = this.table.grow(1);
    this.table.set(streamIdx, streamTramp.exports.r as Function);

    const istreamPtr = allocZeroed(this.memory, this.alloc, 8);
    const dvStream = new DataView(this.memory.buffer);
    dvStream.setUint32(istreamPtr + 0, 0, true);
    dvStream.setUint32(istreamPtr + 4, streamIdx, true);

    const loadFn = this.table.get(
      new DataView(this.memory.buffer).getUint32(stateExtPtr + 4, true),
    ) as ((p: number, stream: number) => number) | undefined;
    const ok = Boolean(loadFn && loadFn(this.pluginPtr, istreamPtr));
    this.free(istreamPtr);
    this.refreshViews();
    if (ok && this.fnParamGetValue && this.paramMetaById.size > 0) {
      for (const [pid, meta] of this.paramMetaById.entries()) {
        if ((meta.flags & CLAP_PARAM_IS_READONLY) !== 0) continue;
        if (this.fnParamGetValue(this.pluginPtr, pid >>> 0, this.valBufPtr)) {
          this.refreshViews();
          const val = this.dv.getFloat64(this.valBufPtr, true);
          if (Number.isFinite(val)) {
            this.paramBaseValues.set(pid, val);
          }
        }
      }
    }
    if (ok) {
      this.refreshLatencyAndTail();
    }
    return ok;
  }

  public refreshLatencyAndTail(): void {
    if (this.fnGetLatency) {
      this.latencySamples = this.fnGetLatency(this.pluginPtr) >>> 0;
    }
    if (this.fnGetTail) {
      this.tailSamples = this.fnGetTail(this.pluginPtr) >>> 0;
    }
  }

  public flushPendingParams(): boolean {
    if (this.pendingCount <= 0 || !this.fnParamFlush) return false;
    this.refreshViews();
    const count = Math.min(this.pendingCount, MAX_CLAP_EVENTS);
    this.pendingCount = 0;
    for (let i = 0; i < count; i++) {
      const base = this.eventsPoolPtr + i * 48;
      this.dv.setUint32(base + 0, 48, true);
      this.dv.setUint32(base + 4, 0, true);
      this.dv.setUint16(base + 8, 0, true);
      this.dv.setUint16(base + 10, this.pendingKinds[i] === 1 ? 6 : 5, true);
      this.dv.setUint32(base + 12, 0, true);
      this.dv.setUint32(base + 16, this.pendingIds[i], true);
      this.dv.setUint32(base + 20, 0, true);
      this.dv.setInt32(base + 24, -1, true);
      this.dv.setInt16(base + 28, -1, true);
      this.dv.setInt16(base + 30, -1, true);
      this.dv.setInt16(base + 32, -1, true);
      this.dv.setFloat64(base + 40, this.pendingVals[i], true);
      this.evOrder[i] = i;
    }
    this.activeEventCount = count;
    try {
      this.fnParamFlush(this.pluginPtr, this.inEventsPtr, this.outEventsPtr);
    } finally {
      this.activeEventCount = 0;
      this.refreshViews();
    }
    return true;
  }

  private refreshViews(): void {
    if (this.cachedBuf === this.memory.buffer) return;
    this.cachedBuf = this.memory.buffer;
    this.inL = new Float32Array(this.cachedBuf, this.inLPtr, MAX_CLAP_BLOCK);
    this.inR = new Float32Array(this.cachedBuf, this.inRPtr, MAX_CLAP_BLOCK);
    this.scL = new Float32Array(this.cachedBuf, this.scLPtr, MAX_CLAP_BLOCK);
    this.scR = new Float32Array(this.cachedBuf, this.scRPtr, MAX_CLAP_BLOCK);
    this.outL = new Float32Array(this.cachedBuf, this.outLPtr, MAX_CLAP_BLOCK);
    this.outR = new Float32Array(this.cachedBuf, this.outRPtr, MAX_CLAP_BLOCK);
    this.dv = new DataView(this.cachedBuf);
  }

  public destroy(): void {
    try {
      this.fnStop?.(this.pluginPtr);
      this.fnDeactivate?.(this.pluginPtr);
      this.fnDestroy?.(this.pluginPtr);
    } catch (err) {
      console.warn('[clap] WCLAP teardown failed:', err);
    }
  }
}
