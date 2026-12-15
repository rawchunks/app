/**
 * Dedicated Static Vite `?worker` — Off-Main-Thread Bounce (incl. CLAP 1.2.11 Plugins), Codecs, BS.1770-4 & Stretch (`worker/bounce.ts`)
 * - Owns isolated `@rawchunks/dsp` `engine.wasm` instance off the UI thread (zero main-thread stalls!)
 * - Real CLAP 1.2.11 C-ABI (`.wclap`) WASM instantiation, `RCST` state loading, sidechain port 1, MPE & audio processing
 * - Pure-Rust lossless FLAC (`flacenc` Apache-2.0), CBR MP3 (`audio2mp3-core` MIT/Apache-2.0), & ITU-R BS.2076 ADM BWF
 * - Browser-native Opus/AAC container muxing via `mediabunny` (`AudioSample` f32-planar — zero `AudioBuffer`)
 * - Exact ITU-R BS.1770-4 integrated LUFS & 4× True-Peak measurement + normalization
 * - Real `signalsmith-stretch@1.3.2` inline WASM polyphonic time-stretching & formant-preserving pitch shifting
 */

import { DEVICE_KIND_MAP, WASM_URL, encodeDeviceParams } from '@rawchunks/dsp';
import signalsmithRaw from 'signalsmith-stretch?raw';
import type { PitchBlob } from '../types';
import {
  analyzeReferenceMetrics,
  buildStockDeviceParamMaps,
  extractActiveExcerpt,
  runReferenceMatch,
  type MatchChainParams,
  type MatchMetrics,
  type MatchOptions,
  type MatchResult,
} from '../match';

export interface WorkerCodecWasmExports {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  get_transfer_ptr(): number;
  get_transfer_len(): number;
  get_ext_in_left_ptr(): number;
  get_ext_in_right_ptr(): number;
  get_ext_out_left_ptr(): number;
  get_ext_out_right_ptr(): number;
  get_ext_sc_left_ptr?(): number;
  get_ext_sc_right_ptr?(): number;
  get_ext_has_sc?(): number;
  get_ext_param_ids_ptr?(): number;
  get_ext_param_vals_ptr?(): number;
  get_ext_param_offsets_ptr?(): number;
  get_ext_param_kinds_ptr?(): number;
  get_ext_param_count?(): number;
  get_ext_notes_ptr?(): number;
  get_ext_note_count?(): number;
  external_set_tail?(trackId: number, slotId: number, tailSamples: number): number;
  blobs_set_list?(trackId: number, slotId: number, ptr: number, count: number): number;
  reverb_load_ir?(trackId: number, slotId: number, ptr: number, frames: number, channels: number): number;
  engine_set_render_quality?(offline: number): void;
  tempo_sec_to_beat?(sec: number): number;
  tempo_bpm_at_sec?(sec: number): number;
  tempo_bar_at_beat?(beat: number): number;
  tempo_bar_start_beat?(beat: number): number;
  clip_begin(clipId: number, channels: number, frames: number, sampleRate: number): void;
  clip_write_chunk(clipId: number, channel: number, dstOffset: number, count: number): number;
  device_set_param?(trackId: number, slotId: number, paramId: number, value: number): number;
  flac_encode_begin(frames: number, sampleRate: number, bitDepth: number): void;
  flac_encode_write_chunk(channel: number, dstOffset: number, count: number): number;
  flac_encode_finish(): number;
  mp3_encode_begin(sampleRate: number, kbps: number): number;
  mp3_encode_write_chunk(frames: number): number;
  mp3_encode_finish(): number;
  adm_bwf_set_date?(year: number, month: number, day: number): void;
  adm_bwf_encode?(axmlPtr: number, axmlLen: number): number;
  wasm_alloc?(count: number): number;
  wasm_free?(ptr: number, count: number): void;
  bounce_begin(startSec: number, durationSec: number): number;
  bounce_begin_opts?(startSec: number, durationSec: number, honorMasterMute: number): number;
  bounce_is_active?(): number;
  bounce_set_dither?(bitDepth: number, shape: number, maxTailSec: number): void;
  bounce_chunk(maxFrames: number): number;
  bounce_finish(format: number): number;
  bounce_load_begin(frames: number, sampleRate: number): void;
  bounce_load_chunk(channel: number, dstOffset: number, count: number): number;
  bounce_measure_lufs(): number;
  bounce_measure_true_peak_dbtp(): number;
  bounce_normalize(mode: number, targetLufs: number, ceilingDbtp: number): number;
  bounce_get_frames(): number;
  bounce_get_pcm_left_ptr(): number;
  bounce_get_pcm_right_ptr(): number;
  bounce_get_ptr(): number;
  bounce_get_len(): number;
  bounce_clear(): void;
  [fn: string]: unknown;
}

export interface OfflineBounceClip {
  clipId: number;
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
}

export interface OfflineBounceCommand {
  fn: string;
  args: number[];
}

export interface OfflineBounceWclapNote {
  startSec: number;
  durationSec: number;
  midi: number;
  velocity: number;
  channel?: number;
  pitchBend?: number;
  slide?: number;
  pressure?: number;
  wave?: number;
  lpfHz?: number;
  hpfHz?: number;
  pan?: number;
  gain?: number;
  reversed?: boolean;
}

export interface OfflineBounceWclapSlot {
  trackNumId: number;
  slotId: number;
  pluginId?: string;
  category?: string;
  wasmBytes: Uint8Array;
  hrirBytes?: Uint8Array;
  weightsBytes?: Uint8Array;
  stateBase64?: string;
  stateBytes?: Uint8Array;
  params?: Array<{ id: number; value: number }>;
  notes?: OfflineBounceWclapNote[];
}

export interface OfflineBouncePitchBlobSlot {
  trackNumId: number;
  slotId: number;
  blobs: PitchBlob[];
}

export interface OfflineBounceReverbIrSlot {
  trackNumId: number;
  slotId: number;
  channels: number;
  samples: Float32Array;
}

export interface WorkerAdmBwfKeyframe {
  rtimeSec: number;
  durationSec: number;
  azimuth: number;
  elevation: number;
  distance: number;
  gain?: number;
}

export interface WorkerAdmBwfObject {
  name: string;
  pcm: Float32Array;
  isBed?: boolean;
  azimuth?: number;
  elevation?: number;
  distance?: number;
  gain?: number;
  keyframes?: WorkerAdmBwfKeyframe[];
}

export interface WorkerWarpSegment {
  sourceStartSec: number;
  sourceEndSec: number;
  timelineStartSec: number;
  timelineEndSec: number;
  rate: number;
}

export type WorkerStretchMode = 'elastic' | 'spectral' | 'sliced' | 'granular';

export type WebCodecsAudioFormat = 'opus' | 'aac';

export type BounceWorkerRequest =
  | {
      id: number;
      kind: 'renderOffline';
      sampleRate: number;
      startSec: number;
      durationSec: number;
      format: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
      clips: OfflineBounceClip[];
      commands: OfflineBounceCommand[];
      wclapSlots?: OfflineBounceWclapSlot[];
      pitchBlobs?: OfflineBouncePitchBlobSlot[];
      reverbIrs?: OfflineBounceReverbIrSlot[];
      bpm?: number;
      timeSigNum?: number;
      timeSigDen?: number;
      returnPcm?: boolean;
      allowSilent?: boolean;
      honorMasterMute?: boolean;
      renderQuality?: 'live' | 'offline';
      ditherBits?: 0 | 16 | 24;
      ditherShape?: 'tpdf' | 'shaped' | 'none';
      maxTailSec?: number;
    }
  | {
      id: number;
      kind: 'encodeWav';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      bitDepth: 16 | 24 | 32;
      ditherShape: 'none' | 'tpdf' | 'shaped';
    }
  | {
      id: number;
      kind: 'encodeFlac';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      bitDepth: 16 | 24;
    }
  | {
      id: number;
      kind: 'encodeMp3';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      kbps: 192 | 256 | 320;
    }
  | {
      id: number;
      kind: 'encodeAdmBwf';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      title?: string;
      bpm?: number;
      originationDate?: string;
      ditherShape?: 'none' | 'tpdf' | 'shaped';
      objects?: WorkerAdmBwfObject[];
      customAxml?: Uint8Array;
    }
  | {
      id: number;
      kind: 'encodeWebCodecs';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      codec: WebCodecsAudioFormat;
      bitrate: number;
    }
  | {
      id: number;
      kind: 'measureLoudness';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
    }
  | {
      id: number;
      kind: 'normalizeBounce';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      mode: 0 | 1 | 3;
      targetLufs: number;
      ceilingDbTp: number;
    }
  | {
      id: number;
      kind: 'stretchPcm';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
      timeRatio: number;
      semitones: number;
      mode?: WorkerStretchMode;
      segments?: WorkerWarpSegment[];
      formantSemitones?: number;
      formantCompensation?: boolean;
      formantBaseHz?: number;
      tonalityHz?: number;
    }
  | {
      id: number;
      kind: 'matchReference';
      userLeft: Float32Array;
      userRight: Float32Array;
      refLeft: Float32Array;
      refRight: Float32Array;
      sampleRate: number;
      options?: MatchOptions;
      usePureDsp?: boolean;
    };

export type BounceWorkerResponse =
  | {
      id: number;
      ok: true;
      kind: 'renderOffline';
      wavBytes: Uint8Array;
      left?: Float32Array;
      right?: Float32Array;
      sampleRate?: number;
    }
  | { id: number; ok: true; kind: 'encodeWav'; bytes: Uint8Array }
  | {
      id: number;
      ok: true;
      kind: 'encodeFlac';
      bytes: Uint8Array;
      rawPcmBytes: number;
      compressionRatio: number;
    }
  | { id: number; ok: true; kind: 'encodeMp3'; bytes: Uint8Array }
  | { id: number; ok: true; kind: 'encodeAdmBwf'; bytes: Uint8Array }
  | { id: number; ok: true; kind: 'encodeWebCodecs'; bytes: Uint8Array; mimeType: string }
  | { id: number; ok: true; kind: 'measureLoudness'; lufsIntegrated: number; truePeakDbTp: number }
  | {
      id: number;
      ok: true;
      kind: 'normalizeBounce';
      left: Float32Array;
      right: Float32Array;
      gainDb: number;
      lufsIntegrated: number;
      truePeakDbTp: number;
    }
  | {
      id: number;
      ok: true;
      kind: 'stretchPcm';
      left: Float32Array;
      right: Float32Array;
      sampleRate: number;
    }
  | {
      id: number;
      ok: true;
      kind: 'matchReference';
      result: MatchResult;
    }
  | { id: number; ok: false; error: string };

// ---------- Self-Contained Zero-DOM CLAP 1.2.10 C-ABI Worker Host ----------

const MAX_CLAP_BLOCK = 1024;
const MAX_CLAP_EVENTS = 512;
const SYNTH_PLUGIN_ID = 'space.rawchunks.synth';
const CLAP_MAX_STATE_BYTES = 16 * 1024 * 1024;
const CLAP_PARAM_IS_READONLY = 1 << 3;
const CLAP_PARAM_IS_MODULATABLE = 1 << 10;
const PARAM_KIND_MOD = 1;

interface WorkerClapParamMeta {
  min: number;
  max: number;
  default: number;
  flags: number;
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

function getWorkerEventsTrampoline(): WebAssembly.Module {
  if (!cachedEventsTrampMod) {
    cachedEventsTrampMod = new WebAssembly.Module(CLAP_EVENTS_TRAMPOLINE_WASM);
  }
  return cachedEventsTrampMod;
}

function getWorkerStreamTrampoline(): WebAssembly.Module {
  if (!cachedStreamTrampMod) {
    cachedStreamTrampMod = new WebAssembly.Module(CLAP_STREAM_TRAMPOLINE_WASM);
  }
  return cachedStreamTrampMod;
}

function createWorkerWasiImports(): WebAssembly.Imports {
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

function decodeBase64Worker(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function writeCStrWorker(memory: WebAssembly.Memory, alloc: (n: number) => number, str: string): number {
  const ptr = alloc(str.length + 1) >>> 0;
  const u8 = new Uint8Array(memory.buffer, ptr, str.length + 1);
  for (let i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0x7f;
  u8[str.length] = 0;
  return ptr;
}

function readCStrWorker(memory: WebAssembly.Memory, ptr: number, maxLen = 256): string {
  if (!ptr || ptr >= memory.buffer.byteLength) return '';
  const u8 = new Uint8Array(memory.buffer);
  const limit = Math.min(u8.length, ptr + maxLen);
  let end = ptr;
  while (end < limit && u8[end] !== 0) end++;
  let out = '';
  for (let i = ptr; i < end; i++) out += String.fromCharCode(u8[i]);
  return out;
}

function allocZeroedWorker(memory: WebAssembly.Memory, alloc: (n: number) => number, byteLength: number): number {
  const ptr = alloc(byteLength) >>> 0;
  if (ptr > 0 && ptr + byteLength <= memory.buffer.byteLength) {
    new Uint8Array(memory.buffer, ptr, byteLength).fill(0);
  }
  return ptr;
}

interface WorkerClapNoteEvent {
  sample: number;
  kind: 'on' | 'off' | 'expr' | 'param';
  midi: number;
  velocity: number;
  channel: number;
  expressionId?: number;
  paramId?: number;
  value?: number;
}

export class ClapWorkerInstance {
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
  private paramMetaById = new Map<number, WorkerClapParamMeta>();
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
  private rawNotes: Array<{
    kind: number;
    key: number;
    value: number;
    channel: number;
    offset: number;
    exprId: number;
    port: number;
  }> = [];
  private scheduledNotes: WorkerClapNoteEvent[] = [];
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

    const emptyStr = writeCStrWorker(this.memory, this.alloc, '');
    if (entryInitIdx) {
      (this.table.get(entryInitIdx) as (p: number) => number)(emptyStr);
    }

    const facIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.plugin-factory');
    const factoryPtr = ((this.table.get(entryGetFactoryIdx) as (s: number) => number)(facIdStr) >>> 0);
    if (!factoryPtr) throw new Error('Audio plugin factory unavailable');

    const dvFac = new DataView(this.memory.buffer);
    const getDescIdx = dvFac.getUint32(factoryPtr + 4, true);
    const createPluginIdx = dvFac.getUint32(factoryPtr + 8, true);

    const descPtr = ((this.table.get(getDescIdx) as (f: number, i: number) => number)(factoryPtr, 0) >>> 0);
    if (!descPtr) throw new Error('Audio plugin descriptor unavailable');
    const dvDesc = new DataView(this.memory.buffer);
    const idPtr = dvDesc.getUint32(descPtr + 12, true);
    this.pluginId = readCStrWorker(this.memory, idPtr);
    const featuresPtr = dvDesc.getUint32(descPtr + 44, true);
    const features: string[] = [];
    if (featuresPtr > 0 && featuresPtr + 4 <= this.memory.buffer.byteLength) {
      for (let fi = 0; fi < 16; fi++) {
        const off = featuresPtr + fi * 4;
        if (off + 4 > this.memory.buffer.byteLength) break;
        const fPtr = dvDesc.getUint32(off, true);
        if (!fPtr) break;
        const feat = readCStrWorker(this.memory, fPtr);
        if (feat) features.push(feat);
      }
    }
    this.isInstrument =
      this.pluginId === 'space.rawchunks.synth' ||
      features.some((f) => f === 'instrument' || f === 'synthesizer' || f === 'sampler');

    // 48-byte zeroed clap_host_t (CLAP 1.2.11 wasm32 ABI)
    const hostPtr = allocZeroedWorker(this.memory, this.alloc, 48);
    const hostNamePtr = writeCStrWorker(this.memory, this.alloc, 'Studio');
    const hostVendorPtr = writeCStrWorker(this.memory, this.alloc, 'Studio');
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

    const paramsIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.params');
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
        const infoBuf = allocZeroedWorker(this.memory, this.alloc, 1328);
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

    const latIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.latency');
    const latExtPtr = this.fnGetExt(this.pluginPtr, latIdStr) >>> 0;
    this.free(latIdStr);
    if (latExtPtr) {
      const getLatIdx = new DataView(this.memory.buffer).getUint32(latExtPtr + 0, true);
      if (getLatIdx) {
        this.fnGetLatency = this.table.get(getLatIdx) as (p: number) => number;
        this.latencySamples = this.fnGetLatency(this.pluginPtr) >>> 0;
      }
    }

    const tailIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.tail');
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

    const audioPortsIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.audio-ports');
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

    const noteIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.note-ports');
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

    this.inLPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.inRPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.scLPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.scRPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.outLPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    this.outRPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_BLOCK * 4);
    const inChanPtrs = allocZeroedWorker(this.memory, this.alloc, 8);
    const scChanPtrs = allocZeroedWorker(this.memory, this.alloc, 8);
    const outChanPtrs = allocZeroedWorker(this.memory, this.alloc, 8);
    // 2 contiguous clap_audio_buffer_t structs (24 bytes each): [0] = main stereo, [1] = sidechain stereo
    const inAudioBufPtr = allocZeroedWorker(this.memory, this.alloc, 48);
    const outAudioBufPtr = allocZeroedWorker(this.memory, this.alloc, 24);
    this.eventsPoolPtr = allocZeroedWorker(this.memory, this.alloc, MAX_CLAP_EVENTS * 48);
    this.inEventsPtr = allocZeroedWorker(this.memory, this.alloc, 12);
    this.outEventsPtr = allocZeroedWorker(this.memory, this.alloc, 8);
    this.transportPtr = allocZeroedWorker(this.memory, this.alloc, 104);
    this.processPtr = allocZeroedWorker(this.memory, this.alloc, 40);
    this.valBufPtr = allocZeroedWorker(this.memory, this.alloc, 8);

    const trampInst = new WebAssembly.Instance(getWorkerEventsTrampoline(), {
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

  public loadStateBytes(stateBytes: Uint8Array): boolean {
    if (stateBytes.byteLength === 0 || stateBytes.byteLength > CLAP_MAX_STATE_BYTES) return false;
    const stateIdStr = writeCStrWorker(this.memory, this.alloc, 'clap.state');
    const stateExtPtr = this.fnGetExt(this.pluginPtr, stateIdStr) >>> 0;
    this.free(stateIdStr);
    if (!stateExtPtr) return false;

    let readPos = 0;
    const streamTramp = new WebAssembly.Instance(getWorkerStreamTrampoline(), {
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

    const istreamPtr = allocZeroedWorker(this.memory, this.alloc, 8);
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

  public queueParam(paramId: number, value: number): void {
    this.queueParamAt(paramId, value, 0);
  }

  public queueParamAt(paramId: number, value: number, sampleOffset = 0, kind = 0): void {
    if (!Number.isFinite(value)) return;
    const pid = paramId >>> 0;
    const off = Math.max(0, Math.min(MAX_CLAP_BLOCK - 1, sampleOffset | 0)) >>> 0;
    const meta = this.paramMetaById.get(pid);

    if (kind === PARAM_KIND_MOD) {
      const supportsMod = meta ? (meta.flags & CLAP_PARAM_IS_MODULATABLE) !== 0 : false;
      if (supportsMod) {
        for (let i = 0; i < this.pendingCount; i++) {
          if (
            this.pendingIds[i] === pid &&
            this.pendingOffsets[i] === off &&
            this.pendingKinds[i] === PARAM_KIND_MOD
          ) {
            this.pendingVals[i] = value;
            return;
          }
        }
        if (this.pendingCount < MAX_CLAP_EVENTS) {
          this.pendingIds[this.pendingCount] = pid;
          this.pendingVals[this.pendingCount] = value;
          this.pendingOffsets[this.pendingCount] = off;
          this.pendingKinds[this.pendingCount] = PARAM_KIND_MOD;
          this.pendingCount++;
        }
        return;
      }
      // Non-modulatable plugin parameter: offset cleanly around tracked base value without mutating base
      const base = this.paramBaseValues.has(pid)
        ? this.paramBaseValues.get(pid)!
        : meta
          ? meta.default
          : 0;
      const eff = meta ? Math.max(meta.min, Math.min(meta.max, base + value)) : base + value;
      for (let i = 0; i < this.pendingCount; i++) {
        if (this.pendingIds[i] === pid && this.pendingOffsets[i] === off && this.pendingKinds[i] === 0) {
          this.pendingVals[i] = eff;
          return;
        }
      }
      if (this.pendingCount < MAX_CLAP_EVENTS) {
        this.pendingIds[this.pendingCount] = pid;
        this.pendingVals[this.pendingCount] = eff;
        this.pendingOffsets[this.pendingCount] = off;
        this.pendingKinds[this.pendingCount] = 0;
        this.pendingCount++;
      }
      return;
    }

    const clamped = meta ? Math.max(meta.min, Math.min(meta.max, value)) : value;
    this.paramBaseValues.set(pid, clamped);
    for (let i = 0; i < this.pendingCount; i++) {
      if (this.pendingIds[i] === pid && this.pendingOffsets[i] === off && this.pendingKinds[i] === 0) {
        this.pendingVals[i] = clamped;
        return;
      }
    }
    if (this.pendingCount < MAX_CLAP_EVENTS) {
      this.pendingIds[this.pendingCount] = pid;
      this.pendingVals[this.pendingCount] = clamped;
      this.pendingOffsets[this.pendingCount] = off;
      this.pendingKinds[this.pendingCount] = 0;
      this.pendingCount++;
    }
  }

  public queueRawNote(
    kind: number,
    key: number,
    value: number,
    channel: number,
    sampleOffset: number,
    exprId = 0,
    port = 0,
  ): void {
    if (this.rawNotes.length < MAX_CLAP_EVENTS) {
      this.rawNotes.push({
        kind,
        key,
        value,
        channel,
        offset: Math.max(0, Math.min(MAX_CLAP_BLOCK - 1, sampleOffset | 0)),
        exprId,
        port,
      });
    }
  }

  public scheduleNote(
    startSec: number,
    durationSec: number,
    midi: number,
    velocity: number,
    channel = 0,
    mpe?: {
      pitchBend?: number;
      slide?: number;
      pressure?: number;
      wave?: number;
      lpfHz?: number;
      hpfHz?: number;
      pan?: number;
      gain?: number;
      reversed?: boolean;
    },
  ): void {
    const startSample = Math.max(0, Math.round(startSec * this.sampleRate));
    const endSample = Math.max(startSample + 1, Math.round((startSec + Math.max(0.01, durationSec)) * this.sampleRate));
    const vel = Math.max(0, Math.min(1, Number.isFinite(velocity) ? velocity : 0.8));
    const key = Math.max(0, Math.min(127, Math.round(midi)));
    const ch = Math.max(0, Math.min(15, Math.round(channel)));
    this.scheduledNotes.push({ sample: startSample, kind: 'on', midi: key, velocity: vel, channel: ch });
    if (this.pluginId === SYNTH_PLUGIN_ID) {
      this.scheduledNotes.push({
        sample: startSample,
        kind: 'param',
        midi: key,
        velocity: 0,
        channel: ch,
        paramId: 31, // STRUDEL_PARAM_REVERSE
        value: mpe?.reversed ? 1.0 : 0.0,
      });
    }
    if (mpe) {
      if (typeof mpe.gain === 'number' && Number.isFinite(mpe.gain) && Math.abs(mpe.gain - 1.0) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: 0,
          channel: ch,
          expressionId: 0, // CLAP_NOTE_EXPRESSION_VOLUME
          value: Math.max(0, Math.min(4, mpe.gain)),
        });
      }
      if (typeof mpe.pan === 'number' && Number.isFinite(mpe.pan) && Math.abs(mpe.pan) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: 0,
          channel: ch,
          expressionId: 1, // CLAP_NOTE_EXPRESSION_PAN (0=L, 0.5=C, 1=R)
          value: Math.max(0, Math.min(1, (mpe.pan + 1) * 0.5)),
        });
      }
      if (typeof mpe.pitchBend === 'number' && Math.abs(mpe.pitchBend) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: 0,
          channel: ch,
          expressionId: 2, // CLAP_NOTE_EXPRESSION_TUNING
          value: mpe.pitchBend,
        });
      }
      if (this.pluginId === SYNTH_PLUGIN_ID) {
        if (typeof mpe.wave === 'number' && Number.isFinite(mpe.wave) && mpe.wave >= 0) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: 0,
            channel: ch,
            paramId: 28, // Note Wave (0.4.1 CLAP_EVENT_PARAM_VALUE)
            value: Math.max(-1, Math.min(5, Math.round(mpe.wave))),
          });
        }
        if (typeof mpe.lpfHz === 'number' && Number.isFinite(mpe.lpfHz) && mpe.lpfHz > 20 && mpe.lpfHz < 19999) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: 0,
            channel: ch,
            paramId: 29, // Note LPF (0.4.1 CLAP_EVENT_PARAM_VALUE)
            value: Math.max(20, Math.min(20000, mpe.lpfHz)),
          });
        }
        if (typeof mpe.hpfHz === 'number' && Number.isFinite(mpe.hpfHz) && mpe.hpfHz > 20) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: 0,
            channel: ch,
            paramId: 30, // Note HPF (0.4.1 CLAP_EVENT_PARAM_VALUE)
            value: Math.max(20, Math.min(16000, mpe.hpfHz)),
          });
        }
      }
      if (typeof mpe.slide === 'number' && Number.isFinite(mpe.slide) && Math.abs(mpe.slide - 0.5) > 0.005) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: 0,
          channel: ch,
          expressionId: 5, // CLAP_NOTE_EXPRESSION_BRIGHTNESS
          value: mpe.slide,
        });
      }
      if (typeof mpe.pressure === 'number' && mpe.pressure > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: 0,
          channel: ch,
          expressionId: 6, // CLAP_NOTE_EXPRESSION_PRESSURE
          value: mpe.pressure,
        });
      }
    }
    this.scheduledNotes.push({ sample: endSample, kind: 'off', midi: key, velocity: 0, channel: ch });
    this.notesSorted = false;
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

  private processSubBlock(
    srcL: Float32Array,
    srcR: Float32Array,
    dstL: Float32Array,
    dstR: Float32Array,
    offset: number,
    frames: number,
    scSrcL?: Float32Array | null,
    scSrcR?: Float32Array | null,
    transportResolver?: {
      secToBeat?: (sec: number) => number;
      bpmAtSec?: (sec: number) => number;
      barAtBeat?: (beat: number) => number;
      barStartBeat?: (beat: number) => number;
    },
  ): boolean {
    this.refreshViews();
    this.inL.set(srcL.subarray(offset, offset + frames), 0);
    this.inR.set(srcR.subarray(offset, offset + frames), 0);
    const useSc = this.hasSidechain && Boolean(scSrcL) && Boolean(scSrcR);
    if (useSc && scSrcL && scSrcR) {
      this.scL.set(scSrcL.subarray(offset, offset + frames), 0);
      this.scR.set(scSrcR.subarray(offset, offset + frames), 0);
      this.dv.setUint32(this.processPtr + 24, 2, true);
    } else {
      this.dv.setUint32(this.processPtr + 24, 1, true);
    }

    const blockStart = this.startOffsetFrames + this.processedFrames;
    const blockEnd = blockStart + frames;

    if (!this.notesSorted && this.scheduledNotes.length > 0) {
      const kindOrder = (k: WorkerClapNoteEvent['kind']) =>
        k === 'off' ? 0 : k === 'param' ? 1 : k === 'on' ? 2 : 3;
      this.scheduledNotes.sort((a, b) => a.sample - b.sample || kindOrder(a.kind) - kindOrder(b.kind));
      this.notesSorted = true;
      this.noteCursor = 0;
      while (this.noteCursor < this.scheduledNotes.length && this.scheduledNotes[this.noteCursor].sample < blockStart) {
        this.noteCursor++;
      }
    }

    let evIdx = 0;
    const paramCount = Math.min(this.pendingCount, MAX_CLAP_EVENTS);
    this.pendingCount = 0;
    for (let i = 0; i < paramCount; i++) {
      const base = this.eventsPoolPtr + evIdx * 48;
      const sampleOffset = Math.min(Math.max(0, frames - 1), this.pendingOffsets[i]) >>> 0;
      this.dv.setUint32(base + 0, 48, true);
      this.dv.setUint32(base + 4, sampleOffset, true);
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
      this.evOrder[evIdx] = evIdx;
      this.evTimes[evIdx] = sampleOffset;
      this.evRanks[evIdx] = 1;
      evIdx++;
    }

    if (this.rawNotes.length > 0) {
      for (const rn of this.rawNotes) {
        if (evIdx >= MAX_CLAP_EVENTS) break;
        const base = this.eventsPoolPtr + evIdx * 48;
        const sampleOffset = Math.max(0, Math.min(frames - 1, rn.offset)) >>> 0;
        if (rn.kind === 4) {
          this.dv.setUint32(base + 0, 40, true);
          this.dv.setUint32(base + 4, sampleOffset, true);
          this.dv.setUint16(base + 8, 0, true);
          this.dv.setUint16(base + 10, 4, true);
          this.dv.setUint32(base + 12, 0, true);
          this.dv.setInt32(base + 16, rn.exprId | 0, true);
          this.dv.setInt32(base + 20, -1, true);
          this.dv.setInt16(base + 24, rn.port, true);
          this.dv.setInt16(base + 26, rn.channel, true);
          this.dv.setInt16(base + 28, rn.key, true);
          this.dv.setUint16(base + 30, 0, true);
          this.dv.setFloat64(base + 32, rn.value, true);
          this.evRanks[evIdx] = 3;
        } else {
          this.dv.setUint32(base + 0, 40, true);
          this.dv.setUint32(base + 4, sampleOffset, true);
          this.dv.setUint16(base + 8, 0, true);
          this.dv.setUint16(base + 10, rn.kind & 0xffff, true);
          this.dv.setUint32(base + 12, 0, true);
          this.dv.setInt32(base + 16, -1, true);
          this.dv.setInt16(base + 20, rn.port, true);
          this.dv.setInt16(base + 22, rn.channel, true);
          this.dv.setInt16(base + 24, rn.key, true);
          this.dv.setUint16(base + 26, 0, true);
          this.dv.setFloat64(base + 32, rn.value, true);
          this.evRanks[evIdx] = rn.kind === 0 ? 2 : 0;
        }
        this.evOrder[evIdx] = evIdx;
        this.evTimes[evIdx] = sampleOffset;
        evIdx++;
      }
      this.rawNotes.length = 0;
    }

    while (
      evIdx < MAX_CLAP_EVENTS &&
      this.noteCursor < this.scheduledNotes.length &&
      this.scheduledNotes[this.noteCursor].sample < blockEnd
    ) {
      const note = this.scheduledNotes[this.noteCursor++];
      const sampleOffset = Math.max(0, Math.min(frames - 1, note.sample - blockStart)) >>> 0;
      const base = this.eventsPoolPtr + evIdx * 48;
      if (note.kind === 'param') {
        this.dv.setUint32(base + 0, 48, true);
        this.dv.setUint32(base + 4, sampleOffset, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, 5, true); // CLAP_EVENT_PARAM_VALUE
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setUint32(base + 16, (note.paramId ?? 0) >>> 0, true);
        this.dv.setUint32(base + 20, 0, true);
        this.dv.setInt32(base + 24, -1, true);
        this.dv.setInt16(base + 28, -1, true);
        this.dv.setInt16(base + 30, -1, true);
        this.dv.setInt16(base + 32, -1, true);
        this.dv.setFloat64(base + 40, note.value ?? 0, true);
        this.evRanks[evIdx] = 1;
      } else if (note.kind === 'expr') {
        this.dv.setUint32(base + 0, 40, true);
        this.dv.setUint32(base + 4, sampleOffset, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, 4, true); // CLAP_EVENT_NOTE_EXPRESSION
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setInt32(base + 16, (note.expressionId ?? 2) | 0, true);
        this.dv.setInt32(base + 20, -1, true);
        this.dv.setInt16(base + 24, 0, true);
        this.dv.setInt16(base + 26, note.channel, true);
        this.dv.setInt16(base + 28, note.midi, true);
        this.dv.setUint16(base + 30, 0, true);
        this.dv.setFloat64(base + 32, note.value ?? 0, true);
        this.evRanks[evIdx] = 3;
      } else {
        this.dv.setUint32(base + 0, 40, true);
        this.dv.setUint32(base + 4, sampleOffset, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, note.kind === 'on' ? 0 : 1, true);
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setInt32(base + 16, -1, true);
        this.dv.setInt16(base + 20, 0, true);
        this.dv.setInt16(base + 22, note.channel, true);
        this.dv.setInt16(base + 24, note.midi, true);
        this.dv.setUint16(base + 26, 0, true);
        this.dv.setFloat64(base + 32, note.velocity, true);
        this.evRanks[evIdx] = note.kind === 'on' ? 2 : 0;
      }
      this.evOrder[evIdx] = evIdx;
      this.evTimes[evIdx] = sampleOffset;
      evIdx++;
    }

    // Stable insertion-sort merged block events by ascending sampleOffset, then off -> param -> on -> expr
    for (let k = 1; k < evIdx; k++) {
      const idxKey = this.evOrder[k];
      const tKey = this.evTimes[idxKey];
      const rKey = this.evRanks[idxKey];
      let j = k;
      while (j > 0) {
        const prevIdx = this.evOrder[j - 1];
        const prevT = this.evTimes[prevIdx];
        if (prevT < tKey || (prevT === tKey && this.evRanks[prevIdx] <= rKey)) break;
        this.evOrder[j] = prevIdx;
        j--;
      }
      this.evOrder[j] = idxKey;
    }
    this.activeEventCount = evIdx;

    // Populate live CLAP 1.2 ClapEventTransport for tempo-synced plugins
    const posSec = blockStart / Math.max(8000, this.sampleRate);
    const liveBpmRaw = transportResolver?.bpmAtSec?.(posSec);
    const liveBpm = typeof liveBpmRaw === 'number' && Number.isFinite(liveBpmRaw) && liveBpmRaw > 0 ? liveBpmRaw : this.bpm;
    const rawBeats = transportResolver?.secToBeat?.(posSec);
    const posBeats = typeof rawBeats === 'number' && Number.isFinite(rawBeats) ? Math.max(0, rawBeats) : posSec * (liveBpm / 60);
    const beatsPerBar = this.tsigNum * (4 / Math.max(1, this.tsigDen));
    const hasBarFns = Boolean(transportResolver?.barAtBeat && transportResolver?.barStartBeat);
    const barNumber = hasBarFns
      ? (transportResolver!.barAtBeat!(posBeats) | 0)
      : Math.floor(posBeats / Math.max(0.25, beatsPerBar));
    const rawBarStart = hasBarFns ? transportResolver!.barStartBeat!(posBeats) : barNumber * beatsPerBar;
    const barStartBeats = Number.isFinite(rawBarStart) ? Math.max(0, rawBarStart) : barNumber * beatsPerBar;
    const fixedFactor = 2147483648;
    const writeI64 = (off: number, v: number) => {
      const r = Math.round(v);
      this.dv.setUint32(off, r >>> 0, true);
      this.dv.setInt32(off + 4, Math.floor(r / 4294967296) | 0, true);
    };
    this.dv.setUint32(this.transportPtr + 16, 1 | 2 | 4 | 8 | 16, true);
    writeI64(this.transportPtr + 24, posBeats * fixedFactor);
    writeI64(this.transportPtr + 32, posSec * fixedFactor);
    this.dv.setFloat64(this.transportPtr + 40, liveBpm, true);
    this.dv.setFloat64(this.transportPtr + 48, 0, true);
    writeI64(this.transportPtr + 88, barStartBeats * fixedFactor);
    this.dv.setInt32(this.transportPtr + 96, barNumber | 0, true);
    this.dv.setUint16(this.transportPtr + 100, this.tsigNum & 0xffff, true);
    this.dv.setUint16(this.transportPtr + 102, this.tsigDen & 0xffff, true);
    writeI64(this.processPtr + 0, this.processedFrames);
    this.dv.setUint32(this.processPtr + 8, frames >>> 0, true);
    this.processedFrames += frames;

    try {
      this.fnProcess(this.pluginPtr, this.processPtr);
    } catch (err) {
      console.warn('[bounce] WCLAP process failed:', err);
      return false;
    }

    this.refreshViews();
    dstL.set(this.outL.subarray(0, frames), offset);
    dstR.set(this.outR.subarray(0, frames), offset);
    return true;
  }

  public processBlock(
    srcL: Float32Array,
    srcR: Float32Array,
    dstL: Float32Array,
    dstR: Float32Array,
    frames: number,
    scSrcL?: Float32Array | null,
    scSrcR?: Float32Array | null,
    transportResolver?: {
      secToBeat?: (sec: number) => number;
      bpmAtSec?: (sec: number) => number;
      barAtBeat?: (beat: number) => number;
      barStartBeat?: (beat: number) => number;
    },
  ): boolean {
    let offset = 0;
    while (offset < frames) {
      const count = Math.min(MAX_CLAP_BLOCK, frames - offset);
      if (!this.processSubBlock(srcL, srcR, dstL, dstR, offset, count, scSrcL, scSrcR, transportResolver)) {
        return false;
      }
      offset += count;
    }
    return true;
  }

  public destroy(): void {
    try {
      this.fnStop?.(this.pluginPtr);
      this.fnDeactivate?.(this.pluginPtr);
      this.fnDestroy?.(this.pluginPtr);
    } catch (err) {
      console.warn('[bounce] WCLAP teardown failed:', err);
    }
  }
}

let cachedWasmModulePromise: Promise<WebAssembly.Module> | null = null;
let cachedWasmPromise: Promise<WorkerCodecWasmExports> | null = null;

async function getWorkerWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModulePromise) {
    cachedWasmModulePromise = (async () => {
      const res = await fetch(WASM_URL);
      if (!res.ok) throw new Error(`Failed to fetch audio engine (${res.status})`);
      const bytes = await res.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err) => {
      cachedWasmModulePromise = null;
      throw err;
    });
  }
  return cachedWasmModulePromise;
}

async function instantiateIsolatedWorkerWasm(
  clapSlots: Map<string, ClapWorkerInstance>,
): Promise<WorkerCodecWasmExports> {
  const mod = await getWorkerWasmModule();
  let exportsRef: WorkerCodecWasmExports | null = null;
  const instance = await WebAssembly.instantiate(mod, {
    env: {
      ext_slot_process: (trackId: number, slotId: number, frames: number): number => {
        const clap = clapSlots.get(`${trackId}:${slotId}`);
        if (!clap || !exportsRef || frames <= 0) return 0;
        const buf = exportsRef.memory.buffer;
        if (
          typeof exportsRef.get_ext_param_count === 'function' &&
          typeof exportsRef.get_ext_param_ids_ptr === 'function' &&
          typeof exportsRef.get_ext_param_vals_ptr === 'function' &&
          typeof exportsRef.get_ext_param_offsets_ptr === 'function'
        ) {
          const pc = exportsRef.get_ext_param_count() >>> 0;
          if (pc > 0) {
            const limit = Math.min(pc, MAX_CLAP_EVENTS);
            const ids = new Uint32Array(buf, exportsRef.get_ext_param_ids_ptr() >>> 0, limit);
            const vals = new Float64Array(buf, exportsRef.get_ext_param_vals_ptr() >>> 0, limit);
            const offs = new Uint32Array(buf, exportsRef.get_ext_param_offsets_ptr() >>> 0, limit);
            const kinds =
              typeof exportsRef.get_ext_param_kinds_ptr === 'function'
                ? new Uint8Array(buf, exportsRef.get_ext_param_kinds_ptr() >>> 0, limit)
                : null;
            for (let i = 0; i < limit; i++) {
              clap.queueParamAt(ids[i], vals[i], offs[i], kinds ? kinds[i] : 0);
            }
          }
        }
        if (
          !clap.hasScheduledNotes &&
          typeof exportsRef.get_ext_note_count === 'function' &&
          typeof exportsRef.get_ext_notes_ptr === 'function'
        ) {
          const nc = exportsRef.get_ext_note_count() >>> 0;
          if (nc > 0) {
            const limit = Math.min(nc, MAX_CLAP_EVENTS);
            const notes = new Float32Array(buf, exportsRef.get_ext_notes_ptr() >>> 0, limit * 8);
            for (let i = 0; i < limit; i++) {
              const base = i * 8;
              const pitch = notes[base + 0] | 0;
              const vel = notes[base + 1];
              const isOn = notes[base + 2] | 0;
              const offset = notes[base + 3] >>> 0;
              const chan = notes[base + 4] | 0;
              const bend = notes[base + 5];
              const slide = notes[base + 6];
              const pressure = notes[base + 7];
              if (isOn === 2) {
                clap.queueRawNote(4, pitch, bend, chan, offset, 2);
                clap.queueRawNote(4, pitch, slide, chan, offset, 5);
                clap.queueRawNote(4, pitch, pressure, chan, offset, 6);
              } else if (isOn === 3) {
                if (pitch === 255) {
                  clap.queueRawNote(2, -1, 0, -1, offset, 0, -1);
                } else {
                  clap.queueRawNote(2, pitch, 0, chan, offset);
                }
              } else if (isOn === 4) {
                clap.queueRawNote(4, pitch, vel, chan, offset, bend | 0);
              } else {
                const kind = isOn === 0 ? 1 : 0;
                clap.queueRawNote(kind, pitch, vel, chan, offset);
                if (isOn === 1) {
                  if (Number.isFinite(bend) && bend !== 0) {
                    clap.queueRawNote(4, pitch, bend, chan, offset, 2);
                  }
                  if (Number.isFinite(slide) && Math.abs(slide - 0.5) > 1e-6) {
                    clap.queueRawNote(4, pitch, slide, chan, offset, 5);
                  }
                  if (Number.isFinite(pressure) && pressure !== 0) {
                    clap.queueRawNote(4, pitch, pressure, chan, offset, 6);
                  }
                }
              }
            }
          }
        }
        const inL = new Float32Array(buf, exportsRef.get_ext_in_left_ptr() >>> 0, frames);
        const inR = new Float32Array(buf, exportsRef.get_ext_in_right_ptr() >>> 0, frames);
        const outL = new Float32Array(buf, exportsRef.get_ext_out_left_ptr() >>> 0, frames);
        const outR = new Float32Array(buf, exportsRef.get_ext_out_right_ptr() >>> 0, frames);
        const hasSc =
          typeof exportsRef.get_ext_has_sc === 'function' &&
          typeof exportsRef.get_ext_sc_left_ptr === 'function' &&
          typeof exportsRef.get_ext_sc_right_ptr === 'function' &&
          exportsRef.get_ext_has_sc() !== 0;
        const scL = hasSc
          ? new Float32Array(buf, exportsRef.get_ext_sc_left_ptr!() >>> 0, frames)
          : null;
        const scR = hasSc
          ? new Float32Array(buf, exportsRef.get_ext_sc_right_ptr!() >>> 0, frames)
          : null;
        const barResolver =
          typeof exportsRef.tempo_bar_at_beat === 'function' &&
          typeof exportsRef.tempo_bar_start_beat === 'function'
            ? {
                secToBeat:
                  typeof exportsRef.tempo_sec_to_beat === 'function'
                    ? (s: number) => exportsRef!.tempo_sec_to_beat!(s)
                    : undefined,
                bpmAtSec:
                  typeof exportsRef.tempo_bpm_at_sec === 'function'
                    ? (s: number) => exportsRef!.tempo_bpm_at_sec!(s)
                    : undefined,
                barAtBeat: (b: number) => exportsRef!.tempo_bar_at_beat!(b),
                barStartBeat: (b: number) => exportsRef!.tempo_bar_start_beat!(b),
              }
            : undefined;
        return clap.processBlock(inL, inR, outL, outR, frames, scL, scR, barResolver) ? 1 : 0;
      },
    },
  });
  exportsRef = instance.exports as unknown as WorkerCodecWasmExports;
  return exportsRef;
}

async function getWorkerWasm(): Promise<WorkerCodecWasmExports> {
  if (!cachedWasmPromise) {
    cachedWasmPromise = (async () => {
      const exp = await instantiateIsolatedWorkerWasm(new Map());
      exp.engine_init(48000);
      return exp;
    })().catch((err) => {
      cachedWasmPromise = null;
      throw err;
    });
  }
  return cachedWasmPromise;
}

function loadBouncePlanar(
  wasm: WorkerCodecWasmExports,
  left: Float32Array,
  right: Float32Array,
  frames: number,
  sr: number,
): void {
  wasm.bounce_load_begin(frames >>> 0, sr >>> 0);
  const chunkMax = wasm.get_transfer_len();
  const writeChan = (chIdx: number, src: Float32Array) => {
    let offset = 0;
    while (offset < frames) {
      const count = Math.min(chunkMax, frames - offset);
      const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), chunkMax);
      view.set(src.subarray(offset, offset + count), 0);
      wasm.bounce_load_chunk(chIdx >>> 0, offset >>> 0, count >>> 0);
      offset += count;
    }
  };
  writeChan(0, left);
  writeChan(1, right);
}

// ---------- Real `signalsmith-stretch@1.3.2` Inline WASM Polyphonic Time/Pitch Stretcher ----------

interface SignalsmithWasmExports {
  e: WebAssembly.Memory;
  f: () => void; // __wasm_call_ctors
  h: (channels: number, length: number) => number; // _setBuffers
  i: () => number; // _blockSamples
  j: () => number; // _intervalSamples
  k: () => number; // _inputLatency
  l: () => number; // _outputLatency
  m: () => void; // _reset
  n: (channels: number, sampleRate: number) => void; // _presetDefault
  o: (channels: number, sampleRate: number) => void; // _presetCheaper
  p: (channels: number, blockSamples: number, intervalSamples: number, splitComputation: number) => void; // _configure
  r: (semitones: number, tonalityLimit: number) => void; // _setTransposeSemitones
  t: (semitones: number, compensatePitch: number) => void; // _setFormantSemitones
  u: (baseFreqNormalized: number) => void; // _setFormantBase
  v: (inputSamples: number, playbackRate: number) => void; // _seek
  w: (inputSamples: number, outputSamples: number) => void; // _process
  x: (outputSamples: number) => void; // _flush
  y: (argc: number, argv: number) => number; // _main
}

let cachedSignalsmithModule: WebAssembly.Module | null = null;

function extractSignalsmithWasmBytes(source: string): Uint8Array {
  const marker = 'data:application/octet-stream;base64,';
  const fnIdx = source.indexOf('findWasmBinary()');
  const startSearch = fnIdx >= 0 ? fnIdx : 0;
  let b64Idx = source.indexOf(marker, startSearch);
  if (b64Idx < 0) {
    // Fallback to second occurrence if findWasmBinary() was minified differently
    const first = source.indexOf(marker);
    b64Idx = first >= 0 ? source.indexOf(marker, first + marker.length) : -1;
  }
  if (b64Idx < 0) {
    throw new Error('Time-stretch engine payload is unavailable');
  }
  const quote = source[b64Idx - 1] === "'" ? "'" : '"';
  const payloadStart = b64Idx + marker.length;
  const payloadEnd = source.indexOf(quote, payloadStart);
  if (payloadEnd <= payloadStart) {
    throw new Error('Time-stretch engine payload is malformed');
  }
  return decodeBase64Worker(source.slice(payloadStart, payloadEnd));
}

function getSignalsmithWasmModule(): WebAssembly.Module {
  if (!cachedSignalsmithModule) {
    const wasmBytes = extractSignalsmithWasmBytes(signalsmithRaw);
    const copy = new Uint8Array(wasmBytes.byteLength);
    copy.set(wasmBytes);
    cachedSignalsmithModule = new WebAssembly.Module(copy.buffer);
  }
  return cachedSignalsmithModule;
}

function instantiateSignalsmithStretch(): SignalsmithWasmExports {
  const mod = getSignalsmithWasmModule();
  let memoryRef: WebAssembly.Memory | null = null;
  const instance = new WebAssembly.Instance(mod, {
    a: {
      // _random_get(buf, size) -> 0
      a: (buf: number, size: number): number => {
        if (!memoryRef || size <= 0) return 0;
        const view = new Uint8Array(memoryRef.buffer, buf >>> 0, size >>> 0);
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
          crypto.getRandomValues(view);
        } else {
          for (let i = 0; i < view.length; i++) view[i] = (i * 1103515245 + 12345) & 0xff;
        }
        return 0;
      },
      // _emscripten_resize_heap(requestedSize) -> 1 | 0
      b: (requestedSize: number): number => {
        if (!memoryRef) return 0;
        const want = requestedSize >>> 0;
        const cur = memoryRef.buffer.byteLength;
        if (want <= cur) return 1;
        const pages = Math.ceil((want - cur) / 65536);
        try {
          memoryRef.grow(Math.max(1, pages));
          return 1;
        } catch (err) {
          console.warn('[stretch] memory growth failed:', err);
          return 0;
        }
      },
      // __emscripten_memcpy_js(dest, src, num)
      c: (dest: number, src: number, num: number): void => {
        if (!memoryRef || num <= 0) return;
        const u8 = new Uint8Array(memoryRef.buffer);
        u8.copyWithin(dest >>> 0, src >>> 0, (src >>> 0) + (num >>> 0));
      },
      // __abort_js()
      d: (): never => {
        throw new Error('Time-stretch engine halted unexpectedly');
      },
    },
  });
  const exp = instance.exports as unknown as SignalsmithWasmExports;
  memoryRef = exp.e;
  exp.f();
  exp.y(0, 0);
  return exp;
}

export interface SignalsmithStretchParams {
  semitones: number;
  mode: 'elastic' | 'spectral';
  formantSemitones?: number;
  formantCompensation?: boolean;
  formantBaseHz?: number;
  tonalityHz?: number;
}

/**
 * Genuine polyphonic phase-vocoder time-stretching, pitch-shifting & piecewise warp
 * powered directly by `signalsmith-stretch@1.3.2` inline WASM (with formant preservation).
 */
export function stretchWithSignalsmithWasm(
  srcL: Float32Array,
  srcR: Float32Array,
  sampleRate: number,
  segments: readonly WorkerWarpSegment[],
  params: SignalsmithStretchParams,
): { left: Float32Array; right: Float32Array } {
  const frames = Math.min(srcL.length, srcR.length);
  const sr = Math.max(8000, Math.round(sampleRate) || 48000);
  const totalOutSec =
    segments.length > 0
      ? segments[segments.length - 1].timelineEndSec
      : frames / sr;
  const outFrames = Math.max(1, Math.round(totalOutSec * sr));
  if (frames === 0 || outFrames === 0) {
    return { left: new Float32Array(outFrames), right: new Float32Array(outFrames) };
  }

  const exp = instantiateSignalsmithStretch();
  const channels = 2;
  if (params.mode === 'spectral') {
    const blockSamples = Math.max(256, Math.round(0.12 * sr));
    const intervalSamples = Math.max(64, Math.round(0.03 * sr));
    exp.p(channels, blockSamples, intervalSamples, 1);
    exp.m();
  } else {
    exp.n(channels, sr);
  }

  const inputLat = exp.k() >>> 0;
  const outputLat = exp.l() >>> 0;
  const blockSize = 256;
  const bufLen = Math.max(2048, inputLat + outputLat, blockSize * 4 + 16);
  const bufPtr = exp.h(channels, bufLen) >>> 0;
  const lengthBytes = bufLen * 4;
  const inLPtr = bufPtr;
  const inRPtr = bufPtr + lengthBytes;
  const outLPtr = bufPtr + lengthBytes * 2;
  const outRPtr = bufPtr + lengthBytes * 3;

  const semitones = Number.isFinite(params.semitones) ? Math.max(-48, Math.min(48, params.semitones)) : 0;
  const tonalityHz =
    typeof params.tonalityHz === 'number' && Number.isFinite(params.tonalityHz) && params.tonalityHz > 0
      ? params.tonalityHz
      : 8000;
  const formantSemi =
    typeof params.formantSemitones === 'number' && Number.isFinite(params.formantSemitones)
      ? Math.max(-24, Math.min(24, params.formantSemitones))
      : 0;
  const formantComp = params.formantCompensation ? 1 : 0;
  const formantBaseHz =
    typeof params.formantBaseHz === 'number' && Number.isFinite(params.formantBaseHz) && params.formantBaseHz > 0
      ? params.formantBaseHz
      : 0;

  exp.r(semitones, tonalityHz / sr);
  exp.t(formantSemi, formantComp);
  exp.u(formantBaseHz / sr);

  const outL = new Float32Array(outFrames);
  const outR = new Float32Array(outFrames);

  let segIdx = 0;
  const lastSeg = segments[segments.length - 1];
  const resolveSegmentIndex = (tSec: number): number => {
    let idx = segIdx;
    while (idx < segments.length - 1 && tSec >= segments[idx].timelineEndSec) {
      idx++;
    }
    while (idx > 0 && tSec < segments[idx].timelineStartSec) {
      idx--;
    }
    return idx;
  };
  const sourceSampleAtTimelineSec = (tSec: number, idx: number): number => {
    const seg = segments[idx] ?? lastSeg;
    const rate = Math.max(0.25, Math.min(4.0, Number.isFinite(seg.rate) && seg.rate > 0 ? seg.rate : 1.0));
    const dt = Math.max(0, tSec - seg.timelineStartSec);
    return Math.round((seg.sourceStartSec + dt * rate) * sr) + inputLat;
  };
  const fillInputWindow = (srcStart: number, count: number): void => {
    if (count <= 0) return;
    const mem = exp.e.buffer;
    const inL = new Float32Array(mem, inLPtr, count);
    const inR = new Float32Array(mem, inRPtr, count);
    inL.fill(0);
    inR.fill(0);
    const copySrcStart = Math.max(0, srcStart);
    const copySrcEnd = Math.min(frames, srcStart + count);
    if (copySrcEnd > copySrcStart) {
      const dstOff = copySrcStart - srcStart;
      inL.set(srcL.subarray(copySrcStart, copySrcEnd), dstOff);
      inR.set(srcR.subarray(copySrcStart, copySrcEnd), dstOff);
    }
  };

  let inCursor = 0;
  let prevSegIdx = -1;

  for (let outPos = 0; outPos < outFrames; outPos += blockSize) {
    const count = Math.min(blockSize, outFrames - outPos);
    const startTimeSec = (outPos + outputLat) / sr;
    const endTimeSec = (outPos + count + outputLat) / sr;
    segIdx = resolveSegmentIndex(startTimeSec);
    const seg = segments[segIdx] ?? lastSeg;
    const rate = Math.max(0.25, Math.min(4.0, Number.isFinite(seg.rate) && seg.rate > 0 ? seg.rate : 1.0));

    const expectedInStart = sourceSampleAtTimelineSec(startTimeSec, segIdx);
    const endSegIdx = resolveSegmentIndex(endTimeSec);
    const targetInEnd = sourceSampleAtTimelineSec(endTimeSec, endSegIdx);

    const maxContinuousDrift = Math.max(8, Math.ceil(rate * 8));
    const needsSeek =
      outPos === 0 ||
      targetInEnd < inCursor ||
      (segIdx !== prevSegIdx && Math.abs(expectedInStart - inCursor) > maxContinuousDrift);

    if (needsSeek) {
      fillInputWindow(expectedInStart - bufLen, bufLen);
      exp.v(bufLen, rate);
      inCursor = expectedInStart;
    }
    prevSegIdx = segIdx;

    const inputCount = Math.max(0, Math.min(bufLen, targetInEnd - inCursor));
    if (inputCount > 0) {
      fillInputWindow(inCursor, inputCount);
      inCursor += inputCount;
    }
    exp.w(inputCount, count);

    const outMem = exp.e.buffer;
    outL.set(new Float32Array(outMem, outLPtr, count), outPos);
    outR.set(new Float32Array(outMem, outRPtr, count), outPos);
  }

  return { left: outL, right: outR };
}

function renderSlicedWarpWorker(
  srcL: Float32Array,
  srcR: Float32Array,
  sr: number,
  segments: readonly WorkerWarpSegment[],
): { left: Float32Array; right: Float32Array } {
  const frames = Math.min(srcL.length, srcR.length);
  const totalOutSec = segments.length > 0 ? segments[segments.length - 1].timelineEndSec : frames / sr;
  const outFrames = Math.max(128, Math.round(totalOutSec * sr));
  const outL = new Float32Array(outFrames);
  const outR = new Float32Array(outFrames);
  const xfade = Math.min(128, Math.round(sr * 0.004));

  for (const seg of segments) {
    const dstStart = Math.max(0, Math.round(seg.timelineStartSec * sr));
    const dstEnd = Math.min(outFrames, Math.round(seg.timelineEndSec * sr));
    const srcStart = Math.max(0, Math.round(seg.sourceStartSec * sr));
    const srcAvail = Math.max(1, Math.min(frames - srcStart, Math.round((seg.sourceEndSec - seg.sourceStartSec) * sr)));
    const dstLen = Math.max(0, dstEnd - dstStart);
    const copyLen = Math.min(dstLen, srcAvail);
    for (let i = 0; i < copyLen; i++) {
      let env = 1;
      if (i < xfade) env *= 0.5 - 0.5 * Math.cos((Math.PI * i) / xfade);
      if (copyLen - 1 - i < xfade) env *= 0.5 - 0.5 * Math.cos((Math.PI * (copyLen - 1 - i)) / xfade);
      outL[dstStart + i] += srcL[srcStart + i] * env;
      outR[dstStart + i] += srcR[srcStart + i] * env;
    }
  }
  return { left: outL, right: outR };
}

function renderGranularWarpWorker(
  srcL: Float32Array,
  srcR: Float32Array,
  sr: number,
  segments: readonly WorkerWarpSegment[],
  grainMs = 40,
): { left: Float32Array; right: Float32Array } {
  const frames = Math.min(srcL.length, srcR.length);
  const srcDuration = frames / sr;
  const totalOutSec = segments.length > 0 ? segments[segments.length - 1].timelineEndSec : srcDuration;
  const outFrames = Math.max(128, Math.round(totalOutSec * sr));
  const outL = new Float32Array(outFrames);
  const outR = new Float32Array(outFrames);
  const wSum = new Float32Array(outFrames);

  const grainLen = Math.max(128, Math.round((Math.max(10, Math.min(120, grainMs)) / 1000) * sr));
  const hop = Math.max(64, grainLen >> 1);
  const win = new Float32Array(grainLen);
  for (let i = 0; i < grainLen; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / grainLen));
  }

  const mapTimelineToSource = (tSec: number): number => {
    for (const seg of segments) {
      if (tSec <= seg.timelineEndSec) {
        const dt = Math.max(0, tSec - seg.timelineStartSec);
        return Math.max(0, Math.min(srcDuration, seg.sourceStartSec + dt * seg.rate));
      }
    }
    return srcDuration;
  };

  for (let outPos = 0; outPos < outFrames; outPos += hop) {
    const tSec = outPos / sr;
    const srcStart = Math.max(0, Math.min(frames - 1, Math.round(mapTimelineToSource(tSec) * sr)));
    for (let i = 0; i < grainLen && outPos + i < outFrames; i++) {
      const sIdx = Math.min(frames - 1, srcStart + i);
      const w = win[i];
      outL[outPos + i] += srcL[sIdx] * w;
      outR[outPos + i] += srcR[sIdx] * w;
      wSum[outPos + i] += w;
    }
  }

  for (let i = 0; i < outFrames; i++) {
    if (wSum[i] > 1e-4) {
      outL[i] /= wSum[i];
      outR[i] /= wSum[i];
    }
  }
  return { left: outL, right: outR };
}

/**
 * Encodes stereo PCM directly off-thread using browser-native `AudioEncoder`
 * and `mediabunny` (`AudioSample` f32-planar — zero main-thread `AudioBuffer` allocation!).
 */
async function encodeWebCodecsInWorker(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  codec: WebCodecsAudioFormat,
  bitrate: number,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const frames = Math.min(left.length, right.length);
  if (frames === 0) throw new Error('Cannot encode empty audio buffer');
  const sr = Math.round(sampleRate) || 48000;

  if (typeof AudioEncoder === 'undefined' || typeof AudioEncoder.isConfigSupported !== 'function') {
    throw new Error('Browser audio format encoding is unavailable');
  }
  const codecString = codec === 'opus' ? 'opus' : 'mp4a.40.2';
  const support = await AudioEncoder.isConfigSupported({
    codec: codecString,
    sampleRate: sr,
    numberOfChannels: 2,
    bitrate,
  });
  if (!support.supported) {
    throw new Error(`${codec.toUpperCase()} encoding is not supported by this browser`);
  }

  const {
    Output,
    WebMOutputFormat,
    Mp4OutputFormat,
    BufferTarget,
    AudioSample,
    AudioSampleSource,
  } = await import('mediabunny');

  const target = new BufferTarget();
  const output = new Output({
    format: codec === 'opus' ? new WebMOutputFormat() : new Mp4OutputFormat(),
    target,
  });

  const source = new AudioSampleSource({
    codec: codec === 'opus' ? 'opus' : 'aac',
    bitrate,
  });
  output.addAudioTrack(source);
  await output.start();

  // Stream planar Float32 frames in 4096-frame AudioSample chunks (zero AudioBuffer!)
  const chunkSize = 4096;
  let offset = 0;
  while (offset < frames) {
    const count = Math.min(chunkSize, frames - offset);
    const planar = new Float32Array(count * 2);
    planar.set(left.subarray(offset, offset + count), 0);
    planar.set(right.subarray(offset, offset + count), count);
    const sample = new AudioSample({
      data: planar,
      format: 'f32-planar',
      numberOfChannels: 2,
      sampleRate: sr,
      timestamp: offset / sr,
    });
    await source.add(sample);
    sample.close();
    offset += count;
  }

  source.close();
  await output.finalize();
  const buf = target.buffer;
  if (!buf || buf.byteLength === 0) {
    throw new Error(`${codec.toUpperCase()} encoder returned empty output`);
  }
  return {
    bytes: new Uint8Array(buf),
    mimeType: codec === 'opus' ? 'audio/webm;codecs=opus' : 'audio/mp4',
  };
}

// ---------- Multi-Channel ITU-R BS.2076 RF64 ADM BWF Writer (Bed + Discrete 3D Objects + Keyframes) ----------

function escapeAdmXml(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (ch === "'") out += '&apos;';
    else out += ch;
  }
  return out;
}

function formatAdmTimecode(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const remStr = rem.toFixed(5).padStart(8, '0');
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${remStr}`;
}

function writeAsciiFixed(dst: Uint8Array, offset: number, maxLen: number, text: string): void {
  const len = Math.min(maxLen, text.length);
  for (let i = 0; i < len; i++) {
    dst[offset + i] = text.charCodeAt(i) & 0x7f;
  }
}

function parseIsoDateParts(raw?: string): { iso: string; year: number; month: number; day: number } {
  if (typeof raw === 'string' && raw.length >= 10 && raw[4] === '-' && raw[7] === '-') {
    const y = Number(raw.slice(0, 4));
    const m = Number(raw.slice(5, 7));
    const d = Number(raw.slice(8, 10));
    if (
      Number.isInteger(y) &&
      y >= 1970 &&
      y <= 9999 &&
      Number.isInteger(m) &&
      m >= 1 &&
      m <= 12 &&
      Number.isInteger(d) &&
      d >= 1 &&
      d <= 31
    ) {
      return {
        iso: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        year: y,
        month: m,
        day: d,
      };
    }
  }
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const day = now.getUTCDate();
  return {
    iso: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    year,
    month,
    day,
  };
}

function buildMultichannelAdmBwf(
  bedL: Float32Array,
  bedR: Float32Array,
  rawObjects: readonly WorkerAdmBwfObject[],
  sampleRate: number,
  programmeName: string,
  bpm: number,
  lufsI: number,
  truePeakDbtp: number,
  shapeCode: number,
  customAxml?: Uint8Array,
  originationDate?: string,
): Uint8Array {
  const sr = Math.max(8000, Math.min(192000, Math.round(sampleRate) || 48000));
  const frames = Math.min(bedL.length, bedR.length);
  const durSec = frames / sr;
  const durTc = formatAdmTimecode(durSec);

  const clampedObjects = rawObjects.slice(0, 26); // Bed L/R + up to 26 discrete 3D objects = max 28ch
  const numCh = 2 + clampedObjects.length;

  const channelPcm: Float32Array[] = [bedL, bedR];
  const descriptors: Array<{
    name: string;
    isBed: boolean;
    blocks: WorkerAdmBwfKeyframe[];
  }> = [
    {
      name: 'Bed_L',
      isBed: true,
      blocks: [{ rtimeSec: 0, durationSec: durSec, azimuth: 30, elevation: 0, distance: 1, gain: 1 }],
    },
    {
      name: 'Bed_R',
      isBed: true,
      blocks: [{ rtimeSec: 0, durationSec: durSec, azimuth: -30, elevation: 0, distance: 1, gain: 1 }],
    },
  ];

  for (const obj of clampedObjects) {
    channelPcm.push(obj.pcm);
    const kfs =
      Array.isArray(obj.keyframes) && obj.keyframes.length > 0
        ? obj.keyframes
        : [
            {
              rtimeSec: 0,
              durationSec: durSec,
              azimuth: Number.isFinite(obj.azimuth) ? (obj.azimuth as number) : 0,
              elevation: Number.isFinite(obj.elevation) ? (obj.elevation as number) : 0,
              distance: Number.isFinite(obj.distance) ? (obj.distance as number) : 1,
              gain: Number.isFinite(obj.gain) ? (obj.gain as number) : 1,
            },
          ];
    descriptors.push({
      name: obj.name || `Object_${descriptors.length - 1}`,
      isBed: Boolean(obj.isBed),
      blocks: kfs,
    });
  }

  // 1. `bext` Broadcast Wave v2 chunk (602 bytes with EBU R128 loudness & max true peak)
  const bext = new Uint8Array(602);
  const bextDv = new DataView(bext.buffer);
  writeAsciiFixed(bext, 0, 256, programmeName || 'Rawchunks ADM BWF Master');
  writeAsciiFixed(bext, 256, 32, 'Rawchunks Studio');
  writeAsciiFixed(bext, 288, 32, 'RC-ADM-BWF');
  const nowIso = new Date().toISOString();
  const dateParts = parseIsoDateParts(originationDate);
  writeAsciiFixed(bext, 320, 10, dateParts.iso);
  writeAsciiFixed(bext, 330, 8, nowIso.slice(11, 19));
  bextDv.setUint16(346, 2, true);
  const clampedLufs = Math.max(-70, Math.min(0, lufsI));
  const clampedTp = Math.max(-70, Math.min(12, truePeakDbtp));
  bextDv.setInt16(412, Math.round(clampedLufs * 100), true);
  bextDv.setInt16(416, Math.round(clampedTp * 100), true);

  // 2. `chna` ITU-R BS.2076 binary channel-to-ADM-ID map
  const stereoBed = descriptors.length >= 2 && descriptors[0].isBed && descriptors[1].isBed;
  const chna = new Uint8Array(4 + numCh * 40);
  const chnaDv = new DataView(chna.buffer);
  chnaDv.setUint16(0, numCh, true);
  chnaDv.setUint16(2, numCh, true);
  for (let idx = 0; idx < numCh; idx++) {
    const isBed = descriptors[idx].isBed;
    const typeLbl = isBed ? '0001' : '0003';
    const base = 4 + idx * 40;
    const num4 = String(idx + 1).padStart(4, '0');
    const num8 = String(idx + 1).padStart(8, '0');
    const packId = stereoBed && idx < 2 ? 'AP_00010002' : `AP_${typeLbl}${num4}`;
    chnaDv.setUint16(base + 0, idx + 1, true);
    writeAsciiFixed(chna, base + 2, 12, `ATU_${num8}`);
    writeAsciiFixed(chna, base + 14, 14, `AT_${typeLbl}${num4}_01`);
    writeAsciiFixed(chna, base + 28, 11, packId);
  }

  // 3. `axml` ITU-R BS.2076-2 XML
  const enc = new TextEncoder();
  let axmlBytes: Uint8Array;
  if (customAxml && customAxml.byteLength > 0) {
    axmlBytes = customAxml;
  } else {
    const lines: string[] = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<ebuCoreMain xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="urn:ebu:metadata-schema:ebuCore_2014">`,
      `  <coreMetadata>`,
      `    <format>`,
      `      <audioFormatExtended version="ITU-R_BS.2076-2">`,
      `        <audioProgramme audioProgrammeID="APR_1001" audioProgrammeName="${escapeAdmXml(programmeName || 'Master')}" start="00:00:00.00000" end="${durTc}">`,
      `          <audioContentIDRef>ACO_1001</audioContentIDRef>`,
      `        </audioProgramme>`,
      `        <audioContent audioContentID="ACO_1001" audioContentName="Mix">`,
    ];
    const objRefCount = stereoBed ? 1 + Math.max(0, numCh - 2) : numCh;
    for (let oi = 0; oi < objRefCount; oi++) {
      lines.push(`          <audioObjectIDRef>AO_${String(1001 + oi).padStart(4, '0')}</audioObjectIDRef>`);
    }
    lines.push(`        </audioContent>`);

    let nextOid = 1001;
    let startIdx = 0;
    if (stereoBed) {
      const bedOid = String(nextOid++).padStart(4, '0');
      lines.push(
        `        <audioObject audioObjectID="AO_${bedOid}" audioObjectName="Stereo Bed" start="00:00:00.00000" duration="${durTc}">`,
        `          <audioPackFormatIDRef>AP_00010002</audioPackFormatIDRef>`,
        `          <audioTrackUIDRef>ATU_00000001</audioTrackUIDRef>`,
        `          <audioTrackUIDRef>ATU_00000002</audioTrackUIDRef>`,
        `        </audioObject>`,
        `        <audioPackFormat audioPackFormatID="AP_00010002" audioPackFormatName="RoomCentricStereo" typeLabel="0001" typeDefinition="DirectSpeakers">`,
        `          <audioChannelFormatIDRef>AC_00010001</audioChannelFormatIDRef>`,
        `          <audioChannelFormatIDRef>AC_00010002</audioChannelFormatIDRef>`,
        `        </audioPackFormat>`,
      );
      const bedSpecs: ReadonlyArray<readonly [string, string, string, string, number]> = [
        ['AC_00010001', 'RoomCentricLeft', 'M+030', '0001', 30.0],
        ['AC_00010002', 'RoomCentricRight', 'M-030', '0002', -30.0],
      ];
      bedSpecs.forEach(([chId, chName, spkLbl, num4, azDeg], bi) => {
        const trId = `AT_0001${num4}_01`;
        const asId = `AS_0001${num4}`;
        const uidId = `ATU_${String(bi + 1).padStart(8, '0')}`;
        lines.push(
          `        <audioChannelFormat audioChannelFormatID="${chId}" audioChannelFormatName="${chName}" typeLabel="0001" typeDefinition="DirectSpeakers">`,
          `          <audioBlockFormat audioBlockFormatID="AB_0001${num4}_00000001" rtime="00:00:00.00000" duration="${durTc}">`,
          `            <speakerLabel>${spkLbl}</speakerLabel>`,
          `            <position coordinate="azimuth">${azDeg.toFixed(1)}</position>`,
          `            <position coordinate="elevation">0.0</position>`,
          `            <position coordinate="distance">1.0</position>`,
          `          </audioBlockFormat>`,
          `        </audioChannelFormat>`,
          `        <audioTrackFormat audioTrackFormatID="${trId}" audioTrackFormatName="${chName}" formatLabel="0001" formatDefinition="PCM">`,
          `          <audioStreamFormatIDRef>${asId}</audioStreamFormatIDRef>`,
          `        </audioTrackFormat>`,
          `        <audioStreamFormat audioStreamFormatID="${asId}" audioStreamFormatName="${chName}" formatLabel="0001" formatDefinition="PCM">`,
          `          <audioChannelFormatIDRef>${chId}</audioChannelFormatIDRef>`,
          `          <audioPackFormatIDRef>AP_00010002</audioPackFormatIDRef>`,
          `          <audioTrackFormatIDRef>${trId}</audioTrackFormatIDRef>`,
          `        </audioStreamFormat>`,
          `        <audioTrackUID UID="${uidId}" sampleRate="${sr}" bitDepth="24">`,
          `          <audioTrackFormatIDRef>${trId}</audioTrackFormatIDRef>`,
          `          <audioPackFormatIDRef>AP_00010002</audioPackFormatIDRef>`,
          `        </audioTrackUID>`,
        );
      });
      startIdx = 2;
    }

    for (let idx = startIdx; idx < numCh; idx++) {
      const desc = descriptors[idx];
      const oid = String(nextOid++).padStart(4, '0');
      const num4 = String(idx + 1).padStart(4, '0');
      const num8 = String(idx + 1).padStart(8, '0');
      const typeDef = desc.isBed ? 'DirectSpeakers' : 'Objects';
      const typeLbl = desc.isBed ? '0001' : '0003';
      const chId = `AC_${typeLbl}${num4}`;
      const pkId = `AP_${typeLbl}${num4}`;
      const trId = `AT_${typeLbl}${num4}_01`;
      const asId = `AS_${typeLbl}${num4}`;
      const uidId = `ATU_${num8}`;
      const safeName = escapeAdmXml(desc.name);

      lines.push(
        `        <audioObject audioObjectID="AO_${oid}" audioObjectName="${safeName}" start="00:00:00.00000" duration="${durTc}">`,
        `          <audioPackFormatIDRef>${pkId}</audioPackFormatIDRef>`,
        `          <audioTrackUIDRef>${uidId}</audioTrackUIDRef>`,
        `        </audioObject>`,
        `        <audioPackFormat audioPackFormatID="${pkId}" audioPackFormatName="${safeName}" typeLabel="${typeLbl}" typeDefinition="${typeDef}">`,
        `          <audioChannelFormatIDRef>${chId}</audioChannelFormatIDRef>`,
        `        </audioPackFormat>`,
        `        <audioChannelFormat audioChannelFormatID="${chId}" audioChannelFormatName="${safeName}" typeLabel="${typeLbl}" typeDefinition="${typeDef}">`,
      );
      desc.blocks.forEach((blk, bi) => {
        const blkId = `AB_${typeLbl}${num4}_${String(bi + 1).padStart(8, '0')}`;
        const blkGain = Number.isFinite(blk.gain) ? (blk.gain as number) : 1.0;
        lines.push(
          `          <audioBlockFormat audioBlockFormatID="${blkId}" rtime="${formatAdmTimecode(blk.rtimeSec)}" duration="${formatAdmTimecode(Math.max(0.001, blk.durationSec))}">`,
          `            <position coordinate="azimuth">${blk.azimuth.toFixed(3)}</position>`,
          `            <position coordinate="elevation">${blk.elevation.toFixed(3)}</position>`,
          `            <position coordinate="distance">${blk.distance.toFixed(3)}</position>`,
        );
        if (Math.abs(blkGain - 1.0) > 1e-4) {
          lines.push(`            <gain gainUnit="linear">${blkGain.toFixed(6)}</gain>`);
        }
        lines.push(`          </audioBlockFormat>`);
      });
      lines.push(
        `        </audioChannelFormat>`,
        `        <audioTrackFormat audioTrackFormatID="${trId}" audioTrackFormatName="${safeName}" formatLabel="0001" formatDefinition="PCM">`,
        `          <audioStreamFormatIDRef>${asId}</audioStreamFormatIDRef>`,
        `        </audioTrackFormat>`,
        `        <audioStreamFormat audioStreamFormatID="${asId}" audioStreamFormatName="${safeName}" formatLabel="0001" formatDefinition="PCM">`,
        `          <audioChannelFormatIDRef>${chId}</audioChannelFormatIDRef>`,
        `          <audioPackFormatIDRef>${pkId}</audioPackFormatIDRef>`,
        `          <audioTrackFormatIDRef>${trId}</audioTrackFormatIDRef>`,
        `        </audioStreamFormat>`,
        `        <audioTrackUID UID="${uidId}" sampleRate="${sr}" bitDepth="24">`,
        `          <audioTrackFormatIDRef>${trId}</audioTrackFormatIDRef>`,
        `          <audioPackFormatIDRef>${pkId}</audioPackFormatIDRef>`,
        `        </audioTrackUID>`,
      );
    }

    lines.push(
      `      </audioFormatExtended>`,
      `    </format>`,
      `  </coreMetadata>`,
      `</ebuCoreMain>`,
      '',
    );
    axmlBytes = enc.encode(lines.join('\n'));
  }

  // 4. `iXML` chunk
  const safeBpm = Math.max(20, Math.min(320, bpm)).toFixed(2);
  const ixmlBytes = enc.encode(
    `<?xml version="1.0" encoding="UTF-8"?><BWFXML><IXML_VERSION>1.5</IXML_VERSION><SPEED><MASTER_SPEED>${sr}/1</MASTER_SPEED><TIMECODE_RATE>24/1</TIMECODE_RATE><NOTE>BPM=${safeBpm}</NOTE></SPEED></BWFXML>`,
  );

  // 5. WAVEFORMATEXTENSIBLE `fmt ` chunk (40 bytes, 24-bit PCM)
  const blockAlign = numCh * 3;
  const byteRate = sr * blockAlign;
  const dataBytes = frames * numCh * 3;
  const fmt = new Uint8Array(40);
  const fmtDv = new DataView(fmt.buffer);
  fmtDv.setUint16(0, 0xfffe, true);
  fmtDv.setUint16(2, numCh, true);
  fmtDv.setUint32(4, sr, true);
  fmtDv.setUint32(8, byteRate, true);
  fmtDv.setUint16(12, blockAlign, true);
  fmtDv.setUint16(14, 24, true);
  fmtDv.setUint16(16, 22, true);
  fmtDv.setUint16(18, 24, true);
  fmtDv.setUint32(20, numCh === 2 ? 0x3 : 0, true);
  fmt.set([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 24);

  const paddedLen = (n: number) => n + (n & 1);
  const ds64BodyLen = 28;
  const totalPayload =
    4 +
    (8 + ds64BodyLen) +
    (8 + paddedLen(bext.byteLength)) +
    (8 + paddedLen(fmt.byteLength)) +
    (8 + paddedLen(dataBytes)) +
    (8 + paddedLen(chna.byteLength)) +
    (8 + paddedLen(axmlBytes.byteLength)) +
    (8 + paddedLen(ixmlBytes.byteLength));

  const out = new Uint8Array(8 + totalPayload);
  const dv = new DataView(out.buffer);
  let pos = 0;

  const writeTag = (tag: string) => {
    for (let i = 0; i < 4; i++) out[pos++] = tag.charCodeAt(i);
  };
  const writeU32 = (v: number) => {
    dv.setUint32(pos, v >>> 0, true);
    pos += 4;
  };
  const writeU64 = (v: number) => {
    dv.setUint32(pos, v >>> 0, true);
    dv.setUint32(pos + 4, Math.floor(v / 4294967296) >>> 0, true);
    pos += 8;
  };
  const writeChunk = (tag: string, payload: Uint8Array) => {
    writeTag(tag);
    writeU32(payload.byteLength);
    out.set(payload, pos);
    pos += payload.byteLength;
    if (payload.byteLength & 1) out[pos++] = 0;
  };

  // RF64 + ds64
  writeTag('RF64');
  writeU32(0xffffffff);
  writeTag('WAVE');
  writeTag('ds64');
  writeU32(ds64BodyLen);
  writeU64(totalPayload);
  writeU64(dataBytes);
  writeU64(frames);
  writeU32(0);

  writeChunk('bext', bext);
  writeChunk('fmt ', fmt);

  // `data` interleaved 24-bit PCM with deterministic per-channel TPDF / 2nd-order F-weighted shaped dither
  writeTag('data');
  writeU32(dataBytes >= 0xffffffff ? 0xffffffff : dataBytes);
  const rngState = new Uint32Array(numCh);
  for (let c = 0; c < numCh; c++) {
    rngState[c] = (0xad000001 ^ Math.imul(c + 1, 0x9e3779b1)) >>> 0;
  }
  const nextUni = (c: number): number => {
    let x = rngState[c];
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    rngState[c] = x >>> 0;
    return (rngState[c] / 4294967296) - 0.5;
  };
  const e1 = new Float64Array(numCh);
  const e2 = new Float64Array(numCh);
  const C1 = 1.623;
  const C2 = -0.982;

  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numCh; c++) {
      const chBuf = channelPcm[c];
      const raw = i < chBuf.length ? chBuf[i] : 0;
      const clamped = raw < -1 ? -1 : raw > 1 ? 1 : raw;
      const scaled = clamped * 8388607.0;
      let q: number;
      if (shapeCode === 0) {
        q = Math.round(scaled);
      } else if (shapeCode === 2) {
        const shapedIn = scaled - (C1 * e1[c] + C2 * e2[c]);
        const tpdf = nextUni(c) + nextUni(c);
        const rounded = Math.max(-8388608, Math.min(8388607, Math.round(shapedIn + tpdf)));
        const err = Math.max(-2, Math.min(2, rounded - shapedIn));
        e2[c] = e1[c];
        e1[c] = err;
        q = rounded;
      } else {
        const tpdf = nextUni(c) + nextUni(c);
        q = Math.round(scaled + tpdf);
      }
      if (q < -8388608) q = -8388608;
      if (q > 8388607) q = 8388607;
      out[pos++] = q & 0xff;
      out[pos++] = (q >> 8) & 0xff;
      out[pos++] = (q >> 16) & 0xff;
    }
  }
  if (dataBytes & 1) out[pos++] = 0;

  writeChunk('chna', chna);
  writeChunk('axml', axmlBytes);
  writeChunk('iXML', ixmlBytes);
  return out;
}

export async function handleBounceRequest(
  msg: BounceWorkerRequest,
): Promise<{ response: BounceWorkerResponse; transfer: Transferable[] }> {
  try {
    switch (msg.kind) {
      case 'renderOffline': {
        const sr = Math.round(msg.sampleRate) || 48000;
        const bpm = msg.bpm ?? 120;
        const tsigNum = msg.timeSigNum ?? 4;
        const tsigDen = msg.timeSigDen ?? 4;
        const clapSlots = new Map<string, ClapWorkerInstance>();
        const slotMeta: Array<{
          trackNumId: number;
          slotId: number;
          pluginId: string;
          latencySamples: number;
          tailSamples: number;
        }> = [];

        if (msg.wclapSlots && msg.wclapSlots.length > 0) {
          const wasiImports = createWorkerWasiImports();
          for (const slot of msg.wclapSlots) {
            if (!slot.wasmBytes || slot.wasmBytes.byteLength === 0) continue;
            const copy = new Uint8Array(slot.wasmBytes.byteLength);
            copy.set(slot.wasmBytes);
            const { instance: clapMod } = await WebAssembly.instantiate(copy.buffer, wasiImports);
            const clapInst = new ClapWorkerInstance(
              clapMod,
              sr,
              bpm,
              tsigNum,
              tsigDen,
              msg.startSec,
            );
            if (clapInst.requiresHrir) {
              if (!slot.hrirBytes || slot.hrirBytes.byteLength === 0) {
                clapInst.destroy();
                throw new Error('Spatial HRIR dataset is required for offline binaural rendering');
              }
              if (!clapInst.loadHrirBytes(slot.hrirBytes)) {
                clapInst.destroy();
                throw new Error('Spatial HRIR dataset failed to load in offline renderer');
              }
            }
            if (clapInst.requiresWeights) {
              if (!slot.weightsBytes || slot.weightsBytes.byteLength === 0) {
                clapInst.destroy();
                throw new Error(`Neural weight asset is required for offline ${slot.pluginId ?? 'plugin'} rendering`);
              }
              if (!clapInst.loadWeightsBytes(slot.weightsBytes)) {
                clapInst.destroy();
                throw new Error(`Neural weight asset failed to load in offline ${slot.pluginId ?? 'plugin'} renderer`);
              }
            }
            const rawState =
              slot.stateBytes && slot.stateBytes.byteLength > 0
                ? slot.stateBytes
                : slot.stateBase64
                  ? decodeBase64Worker(slot.stateBase64)
                  : null;
            if (rawState && rawState.byteLength > 0) {
              clapInst.loadStateBytes(rawState);
            }
            if (slot.params) {
              for (const p of slot.params) {
                if (Number.isFinite(p.id) && Number.isFinite(p.value)) {
                  clapInst.queueParam(p.id, p.value);
                }
              }
            }
            clapInst.flushPendingParams();
            clapInst.refreshLatencyAndTail();
            if (clapInst.hasNotePorts && slot.notes) {
              for (const n of slot.notes) {
                clapInst.scheduleNote(n.startSec, n.durationSec, n.midi, n.velocity, n.channel ?? 0, {
                  pitchBend: n.pitchBend,
                  slide: n.slide,
                  pressure: n.pressure,
                  wave: n.wave,
                  lpfHz: n.lpfHz,
                  hpfHz: n.hpfHz,
                  pan: n.pan,
                  gain: n.gain,
                  reversed: n.reversed,
                });
              }
            }
            clapSlots.set(`${slot.trackNumId}:${slot.slotId}`, clapInst);
            slotMeta.push({
              trackNumId: slot.trackNumId,
              slotId: slot.slotId,
              pluginId: clapInst.pluginId || slot.pluginId || '',
              latencySamples: clapInst.latencySamples,
              tailSamples: clapInst.tailSamples,
            });
          }
        }

        const wasm = await instantiateIsolatedWorkerWasm(clapSlots);
        try {
          wasm.engine_init(sr);
          if (typeof wasm.engine_set_render_quality === 'function') {
            wasm.engine_set_render_quality(msg.renderQuality === 'live' ? 0 : 1);
          }
          if (
            typeof wasm.bounce_set_dither === 'function' &&
            (msg.ditherBits !== undefined || msg.ditherShape !== undefined || msg.maxTailSec !== undefined)
          ) {
            const bits = msg.ditherBits ?? (msg.format === 0 ? 16 : msg.format === 1 ? 24 : 0);
            // Canonical Rust `dither::Shape`: 0 = None, 1 = Tpdf, 2 = Shaped (F-weighted noise shaping)
            const shape = msg.ditherShape === 'shaped' ? 2 : msg.ditherShape === 'tpdf' ? 1 : 0;
            const maxTail = Math.max(0, Math.min(30, Number(msg.maxTailSec ?? 0) || 0));
            wasm.bounce_set_dither(bits >>> 0, shape >>> 0, maxTail);
          }
          const chunkMax = wasm.get_transfer_len();
          for (const clip of msg.clips) {
            const frames = Math.min(clip.left.length, clip.right.length);
            const clipSr = Math.round(clip.sampleRate) || 48000;
            wasm.clip_begin(clip.clipId >>> 0, 2, frames >>> 0, clipSr);
            const uploadCh = (chIdx: number, src: Float32Array) => {
              let offset = 0;
              while (offset < frames) {
                const count = Math.min(chunkMax, frames - offset);
                const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), chunkMax);
                view.set(src.subarray(offset, offset + count), 0);
                wasm.clip_write_chunk(clip.clipId >>> 0, chIdx >>> 0, offset >>> 0, count >>> 0);
                offset += count;
              }
            };
            uploadCh(0, clip.left);
            uploadCh(1, clip.right);
          }
          for (const cmd of msg.commands) {
            const fn =
              wasm[cmd.fn] ??
              (cmd.fn === 'automation_add_point_curved' ? wasm['automation_add_point'] : undefined);
            if (typeof fn === 'function') {
              (fn as (...a: number[]) => unknown)(...cmd.args);
            }
          }
          // Sync real queried `clap.latency`, `clap.tail`, and `accepts_strudel` onto every mounted external slot
          for (const sl of slotMeta) {
            if (typeof wasm.device_set_param === 'function') {
              wasm.device_set_param(sl.trackNumId, sl.slotId, 2, sl.latencySamples);
              wasm.device_set_param(
                sl.trackNumId,
                sl.slotId,
                4,
                sl.pluginId === SYNTH_PLUGIN_ID ? 1.0 : 0.0,
              );
            }
            if (sl.tailSamples > 0 && typeof wasm.external_set_tail === 'function') {
              wasm.external_set_tail(sl.trackNumId, sl.slotId, sl.tailSamples);
            }
          }
          // Load persisted Pitch-Blobs into mounted Pitch devices for exact offline/live parity
          if (
            msg.pitchBlobs &&
            msg.pitchBlobs.length > 0 &&
            typeof wasm.blobs_set_list === 'function' &&
            typeof wasm.wasm_alloc === 'function' &&
            typeof wasm.wasm_free === 'function'
          ) {
            for (const entry of msg.pitchBlobs) {
              const count = Math.min(512, entry.blobs.length);
              if (count === 0) continue;
              const floatsNeeded = count * 14;
              const ptr = wasm.wasm_alloc(floatsNeeded >>> 0) >>> 0;
              if (ptr === 0) continue;
              try {
                const dv = new DataView(wasm.memory.buffer, ptr, count * 56);
                for (let i = 0; i < count; i++) {
                  const b = entry.blobs[i];
                  const off = i * 56;
                  dv.setFloat64(off + 0, Number(b.startSec) || 0, true);
                  dv.setFloat64(off + 8, Number(b.endSec) || 0, true);
                  dv.setUint32(off + 16, (b.id || i + 1) >>> 0, true);
                  dv.setFloat32(off + 20, Number(b.origMidi) || 69, true);
                  dv.setFloat32(off + 24, Number(b.targetMidi ?? b.origMidi) || 69, true);
                  dv.setFloat32(off + 28, b.driftAmt !== undefined ? Number(b.driftAmt) : 1.0, true);
                  dv.setFloat32(off + 32, b.vibScale !== undefined ? Number(b.vibScale) : 1.0, true);
                  dv.setFloat32(off + 36, Number(b.formantSt) || 0, true);
                  dv.setFloat32(off + 40, Number(b.gainDb) || 0, true);
                  dv.setFloat32(off + 44, Number(b.timeShiftS) || 0, true);
                  dv.setUint8(off + 48, b.unpitched ? 1 : 0);
                }
                wasm.blobs_set_list(entry.trackNumId >>> 0, entry.slotId >>> 0, ptr >>> 0, count >>> 0);
              } finally {
                wasm.wasm_free(ptr >>> 0, floatsNeeded >>> 0);
              }
            }
          }
          // Load persisted custom Reverb impulse responses into mounted Reverb slots
          if (
            msg.reverbIrs &&
            msg.reverbIrs.length > 0 &&
            typeof wasm.reverb_load_ir === 'function' &&
            typeof wasm.wasm_alloc === 'function' &&
            typeof wasm.wasm_free === 'function'
          ) {
            for (const entry of msg.reverbIrs) {
              const ch = entry.channels === 2 ? 2 : 1;
              const frames = Math.min(Math.floor(entry.samples.length / ch), 48000 * 6);
              if (frames <= 0) continue;
              const total = frames * ch;
              const ptr = wasm.wasm_alloc(total >>> 0) >>> 0;
              if (ptr === 0) continue;
              try {
                new Float32Array(wasm.memory.buffer, ptr, total).set(entry.samples.subarray(0, total));
                wasm.reverb_load_ir(entry.trackNumId >>> 0, entry.slotId >>> 0, ptr >>> 0, frames >>> 0, ch >>> 0);
              } finally {
                wasm.wasm_free(ptr >>> 0, total >>> 0);
              }
            }
          }
          const totalFrames =
            typeof wasm.bounce_begin_opts === 'function'
              ? wasm.bounce_begin_opts(msg.startSec, msg.durationSec, msg.honorMasterMute ? 1 : 0) >>> 0
              : wasm.bounce_begin(msg.startSec, msg.durationSec) >>> 0;
          const maxTailSec = Math.max(0, Math.min(30, Number(msg.maxTailSec ?? 0) || 0));
          const maxCapFrames = totalFrames + Math.ceil((maxTailSec + 1) * sr);
          let rendered = 0;
          while (
            typeof wasm.bounce_is_active === 'function'
              ? wasm.bounce_is_active() !== 0 && rendered < maxCapFrames
              : rendered < totalFrames
          ) {
            const next = wasm.bounce_chunk(4096) >>> 0;
            if (next <= rendered) break;
            rendered = next;
          }
          const pcmFrames = wasm.bounce_get_frames() >>> 0;
          const pcmL = new Float32Array(wasm.memory.buffer, wasm.bounce_get_pcm_left_ptr() >>> 0, pcmFrames);
          const pcmR = new Float32Array(wasm.memory.buffer, wasm.bounce_get_pcm_right_ptr() >>> 0, pcmFrames);
          let hasAudible = false;
          for (let i = 0; i < pcmFrames; i++) {
            if (Math.abs(pcmL[i]) > 1e-7 || Math.abs(pcmR[i]) > 1e-7) {
              hasAudible = true;
              break;
            }
          }
          if (!hasAudible && !msg.allowSilent) {
            throw new Error('Selected reference lanes contain no audible sound');
          }
          if (msg.returnPcm) {
            const left = new Float32Array(pcmFrames);
            const right = new Float32Array(pcmFrames);
            left.set(pcmL);
            right.set(pcmR);
            return {
              response: {
                id: msg.id,
                ok: true,
                kind: 'renderOffline',
                wavBytes: new Uint8Array(0),
                left,
                right,
                sampleRate: sr,
              },
              transfer: [left.buffer, right.buffer],
            };
          }
          const wavLen = wasm.bounce_finish(msg.format >>> 0) >>> 0;
          if (wavLen === 0) {
            throw new Error('Offline audio bounce produced empty output');
          }
          const wavBytes = new Uint8Array(wavLen);
          wavBytes.set(new Uint8Array(wasm.memory.buffer, wasm.bounce_get_ptr() >>> 0, wavLen));
          return {
            response: { id: msg.id, ok: true, kind: 'renderOffline', wavBytes },
            transfer: [wavBytes.buffer],
          };
        } finally {
          for (const clap of clapSlots.values()) {
            clap.destroy();
          }
          clapSlots.clear();
          wasm.bounce_clear();
        }
      }

      case 'encodeWav': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) throw new Error('Cannot encode empty audio buffer to WAV');
        const wasm = await getWorkerWasm();
        const sr = Math.max(8000, Math.round(msg.sampleRate) || 48000);
        try {
          loadBouncePlanar(wasm, msg.left, msg.right, frames, sr);
          const shapeCode =
            msg.bitDepth === 32
              ? 0
              : msg.ditherShape === 'shaped'
                ? 2
                : msg.ditherShape === 'tpdf'
                  ? 1
                  : 0;
          if (typeof wasm.bounce_set_dither === 'function') {
            wasm.bounce_set_dither(msg.bitDepth >>> 0, shapeCode >>> 0, 0);
          }
          const fmt = msg.bitDepth === 16 ? 0 : msg.bitDepth === 24 ? 1 : 2;
          const outLen = wasm.bounce_finish(fmt) >>> 0;
          if (outLen === 0) {
            throw new Error('WAV encoder produced empty output');
          }
          const ptr = wasm.bounce_get_ptr() >>> 0;
          const bytes = new Uint8Array(outLen);
          bytes.set(new Uint8Array(wasm.memory.buffer, ptr, outLen));
          return {
            response: { id: msg.id, ok: true, kind: 'encodeWav', bytes },
            transfer: [bytes.buffer],
          };
        } finally {
          wasm.bounce_clear();
        }
      }

      case 'encodeFlac': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) throw new Error('Cannot encode empty audio buffer to FLAC');
        const wasm = await getWorkerWasm();
        const sr = Math.round(msg.sampleRate) || 48000;
        wasm.flac_encode_begin(frames >>> 0, sr >>> 0, msg.bitDepth >>> 0);
        const chunkMax = wasm.get_transfer_len();
        const writeChan = (chIdx: number, src: Float32Array) => {
          let offset = 0;
          while (offset < frames) {
            const count = Math.min(chunkMax, frames - offset);
            const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), chunkMax);
            view.set(src.subarray(offset, offset + count), 0);
            wasm.flac_encode_write_chunk(chIdx >>> 0, offset >>> 0, count >>> 0);
            offset += count;
          }
        };
        writeChan(0, msg.left);
        writeChan(1, msg.right);
        const outLen = wasm.flac_encode_finish() >>> 0;
        if (outLen === 0) {
          wasm.bounce_clear();
          throw new Error('FLAC encoder returned 0 bytes');
        }
        const ptr = wasm.bounce_get_ptr() >>> 0;
        const bytes = new Uint8Array(outLen);
        bytes.set(new Uint8Array(wasm.memory.buffer, ptr, outLen));
        wasm.bounce_clear();
        const rawPcmBytes = frames * 2 * (msg.bitDepth / 8);
        return {
          response: {
            id: msg.id,
            ok: true,
            kind: 'encodeFlac',
            bytes,
            rawPcmBytes,
            compressionRatio: rawPcmBytes > 0 ? bytes.byteLength / rawPcmBytes : 1,
          },
          transfer: [bytes.buffer],
        };
      }

      case 'encodeMp3': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) throw new Error('Cannot encode empty audio buffer to MP3');
        const wasm = await getWorkerWasm();
        const sr = Math.round(msg.sampleRate) || 48000;
        if ((wasm.mp3_encode_begin(sr >>> 0, msg.kbps >>> 0) >>> 0) === 0) {
          throw new Error(`Unsupported MP3 parameters (${sr} Hz, ${msg.kbps} kbps)`);
        }
        const maxChunkFrames = Math.max(1, Math.floor(wasm.get_transfer_len() / 2));
        let offset = 0;
        while (offset < frames) {
          const count = Math.min(maxChunkFrames, frames - offset);
          const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), count * 2);
          for (let i = 0; i < count; i++) {
            view[i * 2] = msg.left[offset + i];
            view[i * 2 + 1] = msg.right[offset + i];
          }
          if ((wasm.mp3_encode_write_chunk(count >>> 0) >>> 0) === 0) {
            wasm.bounce_clear();
            throw new Error('MP3 chunk encode failed');
          }
          offset += count;
        }
        const outLen = wasm.mp3_encode_finish() >>> 0;
        if (outLen === 0) {
          wasm.bounce_clear();
          throw new Error('MP3 encoder produced empty output');
        }
        const ptr = wasm.bounce_get_ptr() >>> 0;
        const bytes = new Uint8Array(outLen);
        bytes.set(new Uint8Array(wasm.memory.buffer, ptr, outLen));
        wasm.bounce_clear();
        return {
          response: { id: msg.id, ok: true, kind: 'encodeMp3', bytes },
          transfer: [bytes.buffer],
        };
      }

      case 'encodeAdmBwf': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) throw new Error('Cannot encode empty audio buffer to spatial master');
        const wasm = await getWorkerWasm();
        const sr = Math.max(8000, Math.round(msg.sampleRate) || 48000);
        const shapeCode =
          msg.ditherShape === 'shaped' ? 2 : msg.ditherShape === 'none' ? 0 : 1;

        if (msg.objects && msg.objects.length > 0) {
          let lufsI = -14.0;
          let truePeakDbtp = -1.0;
          try {
            loadBouncePlanar(wasm, msg.left, msg.right, frames, sr);
            lufsI = wasm.bounce_measure_lufs();
            truePeakDbtp = wasm.bounce_measure_true_peak_dbtp();
          } finally {
            wasm.bounce_clear();
          }
          const bytes = buildMultichannelAdmBwf(
            msg.left,
            msg.right,
            msg.objects,
            sr,
            msg.title || 'Master',
            Number.isFinite(msg.bpm) && (msg.bpm as number) > 0 ? (msg.bpm as number) : 120,
            Number.isFinite(lufsI) ? lufsI : -14.0,
            Number.isFinite(truePeakDbtp) ? truePeakDbtp : -1.0,
            shapeCode,
            msg.customAxml,
            msg.originationDate,
          );
          return {
            response: { id: msg.id, ok: true, kind: 'encodeAdmBwf', bytes },
            transfer: [bytes.buffer],
          };
        }

        if (typeof wasm.adm_bwf_encode !== 'function') {
          throw new Error('Spatial master encoder is unavailable');
        }
        loadBouncePlanar(wasm, msg.left, msg.right, frames, sr);
        let axmlPtr = 0;
        let axmlFloats = 0;
        let axmlLen = 0;
        try {
          if (typeof wasm.bounce_set_dither === 'function') {
            wasm.bounce_set_dither(24, shapeCode >>> 0, 0);
          }
          if (typeof wasm.adm_bwf_set_date === 'function') {
            const dp = parseIsoDateParts(msg.originationDate);
            wasm.adm_bwf_set_date(dp.year, dp.month, dp.day);
          }
          if (msg.customAxml && msg.customAxml.byteLength > 0 && typeof wasm.wasm_alloc === 'function') {
            axmlLen = msg.customAxml.byteLength;
            axmlFloats = Math.ceil(axmlLen / 4);
            axmlPtr = wasm.wasm_alloc(axmlFloats >>> 0) >>> 0;
            if (axmlPtr !== 0) {
              new Uint8Array(wasm.memory.buffer, axmlPtr, axmlLen).set(msg.customAxml);
            } else {
              axmlLen = 0;
            }
          }
          const outLen = wasm.adm_bwf_encode(axmlPtr >>> 0, axmlLen >>> 0) >>> 0;
          if (outLen === 0) {
            throw new Error('Spatial master encoder produced empty output');
          }
          const ptr = wasm.bounce_get_ptr() >>> 0;
          const bytes = new Uint8Array(outLen);
          bytes.set(new Uint8Array(wasm.memory.buffer, ptr, outLen));
          return {
            response: { id: msg.id, ok: true, kind: 'encodeAdmBwf', bytes },
            transfer: [bytes.buffer],
          };
        } finally {
          if (axmlPtr !== 0 && axmlFloats > 0 && typeof wasm.wasm_free === 'function') {
            wasm.wasm_free(axmlPtr >>> 0, axmlFloats >>> 0);
          }
          wasm.bounce_clear();
        }
      }

      case 'encodeWebCodecs': {
        const { bytes, mimeType } = await encodeWebCodecsInWorker(
          msg.left,
          msg.right,
          msg.sampleRate,
          msg.codec,
          msg.bitrate,
        );
        return {
          response: { id: msg.id, ok: true, kind: 'encodeWebCodecs', bytes, mimeType },
          transfer: [bytes.buffer],
        };
      }

      case 'measureLoudness': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) {
          return {
            response: { id: msg.id, ok: true, kind: 'measureLoudness', lufsIntegrated: -70, truePeakDbTp: -96 },
            transfer: [],
          };
        }
        const wasm = await getWorkerWasm();
        const sr = Math.round(msg.sampleRate) || 48000;
        loadBouncePlanar(wasm, msg.left, msg.right, frames, sr);
        const lufsIntegrated = wasm.bounce_measure_lufs();
        const truePeakDbTp = wasm.bounce_measure_true_peak_dbtp();
        wasm.bounce_clear();
        return {
          response: { id: msg.id, ok: true, kind: 'measureLoudness', lufsIntegrated, truePeakDbTp },
          transfer: [],
        };
      }

      case 'normalizeBounce': {
        const frames = Math.min(msg.left.length, msg.right.length);
        if (frames === 0) {
          const emptyL = new Float32Array(0);
          const emptyR = new Float32Array(0);
          return {
            response: {
              id: msg.id,
              ok: true,
              kind: 'normalizeBounce',
              left: emptyL,
              right: emptyR,
              gainDb: 0,
              lufsIntegrated: -70,
              truePeakDbTp: -96,
            },
            transfer: [emptyL.buffer, emptyR.buffer],
          };
        }
        const wasm = await getWorkerWasm();
        const sr = Math.round(msg.sampleRate) || 48000;
        loadBouncePlanar(wasm, msg.left, msg.right, frames, sr);
        const gainDb = msg.mode === 0 ? 0 : wasm.bounce_normalize(msg.mode >>> 0, msg.targetLufs, msg.ceilingDbTp);
        const lufsIntegrated = wasm.bounce_measure_lufs();
        const truePeakDbTp = wasm.bounce_measure_true_peak_dbtp();

        const outFrames = wasm.bounce_get_frames() >>> 0;
        const outL = new Float32Array(outFrames);
        const outR = new Float32Array(outFrames);
        if (outFrames > 0) {
          outL.set(new Float32Array(wasm.memory.buffer, wasm.bounce_get_pcm_left_ptr() >>> 0, outFrames));
          outR.set(new Float32Array(wasm.memory.buffer, wasm.bounce_get_pcm_right_ptr() >>> 0, outFrames));
        }
        wasm.bounce_clear();
        return {
          response: {
            id: msg.id,
            ok: true,
            kind: 'normalizeBounce',
            left: outL,
            right: outR,
            gainDb,
            lufsIntegrated,
            truePeakDbTp,
          },
          transfer: [outL.buffer, outR.buffer],
        };
      }

      case 'stretchPcm': {
        const sr = Math.round(msg.sampleRate) || 48000;
        const mode = msg.mode ?? 'elastic';
        const frames = Math.min(msg.left.length, msg.right.length);
        const dur = frames / sr;
        const ratio = Math.max(0.25, Math.min(4.0, Number.isFinite(msg.timeRatio) ? msg.timeRatio : 1.0));
        const segments: WorkerWarpSegment[] =
          msg.segments && msg.segments.length > 0
            ? msg.segments
            : [
                {
                  sourceStartSec: 0,
                  sourceEndSec: dur,
                  timelineStartSec: 0,
                  timelineEndSec: dur * ratio,
                  rate: 1 / ratio,
                },
              ];

        let stretched: { left: Float32Array; right: Float32Array };
        if (mode === 'sliced') {
          stretched = renderSlicedWarpWorker(msg.left, msg.right, sr, segments);
        } else if (mode === 'granular') {
          stretched = renderGranularWarpWorker(msg.left, msg.right, sr, segments);
        } else {
          stretched = stretchWithSignalsmithWasm(msg.left, msg.right, sr, segments, {
            semitones: msg.semitones,
            mode: mode === 'spectral' ? 'spectral' : 'elastic',
            formantSemitones: msg.formantSemitones,
            formantCompensation: msg.formantCompensation,
            formantBaseHz: msg.formantBaseHz,
            tonalityHz: msg.tonalityHz,
          });
        }
        return {
          response: {
            id: msg.id,
            ok: true,
            kind: 'stretchPcm',
            left: stretched.left,
            right: stretched.right,
            sampleRate: sr,
          },
          transfer: [stretched.left.buffer, stretched.right.buffer],
        };
      }

      case 'matchReference': {
        const sr = Math.max(8000, Math.round(msg.sampleRate) || 48000);
        const windowSec = msg.options?.analysisWindowSec ?? 3.0;
        const userWin = extractActiveExcerpt(msg.userLeft, msg.userRight, sr, windowSec);
        const refWin = extractActiveExcerpt(msg.refLeft, msg.refRight, sr, windowSec);
        const durSec = Math.max(0.1, userWin.left.length / sr);

        let wasm: WorkerCodecWasmExports | null = null;
        if (!msg.usePureDsp) {
          try {
            const inst = await instantiateIsolatedWorkerWasm(new Map());
            if (
              typeof inst.track_create === 'function' &&
              typeof inst.track_set_mixer === 'function' &&
              typeof inst.track_add_placement === 'function' &&
              typeof inst.device_add === 'function' &&
              typeof inst.device_set_param === 'function'
            ) {
              wasm = inst;
            }
          } catch (err) {
            console.warn('[bounce] reference match engine init unavailable:', err);
            wasm = null;
          }
        }

        if (wasm) {
          const activeWasm = wasm;
          const trackCreate = activeWasm.track_create as (id: number) => number;
          const trackSetMixer = activeWasm.track_set_mixer as (...args: number[]) => number;
          const trackAddPlacement = activeWasm.track_add_placement as (...args: number[]) => number;
          const deviceAdd = activeWasm.device_add as (t: number, s: number, k: number, idx: number) => number;
          const deviceSetBypass = activeWasm.device_set_bypass as ((t: number, s: number, b: number) => number) | undefined;
          const deviceSetParam = activeWasm.device_set_param as (t: number, s: number, p: number, v: number) => number;

          activeWasm.engine_init(sr >>> 0);
          const frames = Math.min(userWin.left.length, userWin.right.length);
          const chunkMax = activeWasm.get_transfer_len();
          activeWasm.clip_begin(1, 2, frames >>> 0, sr >>> 0);
          const uploadChan = (chIdx: number, src: Float32Array) => {
            let offset = 0;
            while (offset < frames) {
              const count = Math.min(chunkMax, frames - offset);
              const view = new Float32Array(activeWasm.memory.buffer, activeWasm.get_transfer_ptr(), chunkMax);
              view.set(src.subarray(offset, offset + count), 0);
              activeWasm.clip_write_chunk(1, chIdx >>> 0, offset >>> 0, count >>> 0);
              offset += count;
            }
          };
          uploadChan(0, userWin.left);
          uploadChan(1, userWin.right);

          trackCreate(1);
          trackSetMixer(1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1);
          trackAddPlacement(1, 1, 0, 0, durSec, 0, 0, 1.0);

          // Mount canonical stock chain: Eq8 (slot 1) -> Comp (slot 2) -> Saturator (slot 3) -> Limiter (slot 4)
          deviceAdd(1, 1, DEVICE_KIND_MAP.eq, -1);
          deviceAdd(1, 2, DEVICE_KIND_MAP.comp, -1);
          deviceAdd(1, 3, DEVICE_KIND_MAP.saturator, -1);
          deviceAdd(1, 4, DEVICE_KIND_MAP.limiter, -1);
          deviceSetBypass?.(1, 1, 0);
          deviceSetBypass?.(1, 2, 0);
          deviceSetBypass?.(1, 3, 0);
          deviceSetBypass?.(1, 4, 0);

          const evaluateWasm = (cand: MatchChainParams): MatchMetrics => {
            const maps = buildStockDeviceParamMaps(cand);
            trackSetMixer(1, 1, 0, 0, 0, maps.stereoWidth, 0, 0, 0, 0, 0, 0, 0, 0, -1);

            const applySlot = (
              slot: number,
              kind: 'eq' | 'comp' | 'saturator' | 'limiter',
              p: Record<string, number | string | boolean>,
            ) => {
              const encoded = encodeDeviceParams(kind, p);
              for (const [pid, val] of Object.entries(encoded)) {
                deviceSetParam(1, slot, Number(pid), val);
              }
            };
            applySlot(1, 'eq', maps.eq);
            applySlot(2, 'comp', maps.comp);
            applySlot(3, 'saturator', maps.saturator);
            applySlot(4, 'limiter', maps.limiter);

            try {
              const totalFrames = activeWasm.bounce_begin(0, durSec) >>> 0;
              let rendered = 0;
              while (rendered < totalFrames) {
                const next = activeWasm.bounce_chunk(4096) >>> 0;
                if (next <= rendered) break;
                rendered = next;
              }
              const outFrames = activeWasm.bounce_get_frames() >>> 0;
              const lufsI = activeWasm.bounce_measure_lufs();
              const truePeakDbtp = activeWasm.bounce_measure_true_peak_dbtp();
              const outL = new Float32Array(outFrames);
              const outR = new Float32Array(outFrames);
              if (outFrames > 0) {
                outL.set(new Float32Array(activeWasm.memory.buffer, activeWasm.bounce_get_pcm_left_ptr() >>> 0, outFrames));
                outR.set(new Float32Array(activeWasm.memory.buffer, activeWasm.bounce_get_pcm_right_ptr() >>> 0, outFrames));
              }
              return analyzeReferenceMetrics(outL, outR, sr, {
                lufsI: Number.isFinite(lufsI) && lufsI > -70 ? lufsI : undefined,
                truePeakDbtp: Number.isFinite(truePeakDbtp) && truePeakDbtp > -96 ? truePeakDbtp : undefined,
              });
            } finally {
              activeWasm.bounce_clear();
            }
          };

          const result = await runReferenceMatch({
            userLeft: userWin.left,
            userRight: userWin.right,
            refLeft: refWin.left,
            refRight: refWin.right,
            sampleRate: sr,
            options: msg.options,
            evaluator: evaluateWasm,
            backend: 'wasm',
          });
          return {
            response: { id: msg.id, ok: true, kind: 'matchReference', result },
            transfer: [],
          };
        }

        const result = await runReferenceMatch({
          userLeft: userWin.left,
          userRight: userWin.right,
          refLeft: refWin.left,
          refRight: refWin.right,
          sampleRate: sr,
          options: msg.options,
          backend: 'dsp',
        });
        return {
          response: { id: msg.id, ok: true, kind: 'matchReference', result },
          transfer: [],
        };
      }

      default:
        return {
          response: { id: (msg as { id?: number }).id ?? 0, ok: false, error: 'Unknown audio render command' },
          transfer: [],
        };
    }
  } catch (err: unknown) {
    return {
      response: {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

const workerSelf =
  typeof self !== 'undefined' && typeof window === 'undefined'
    ? (self as unknown as {
        onmessage: ((ev: MessageEvent<BounceWorkerRequest>) => void) | null;
        postMessage: (msg: unknown, transfer?: Transferable[]) => void;
      })
    : null;

if (workerSelf && typeof workerSelf.postMessage === 'function') {
  workerSelf.onmessage = (ev: MessageEvent<BounceWorkerRequest>) => {
    const msg = ev.data;
    if (!msg || typeof msg.id !== 'number') return;
    void handleBounceRequest(msg).then(({ response, transfer }) => {
      workerSelf.postMessage(response, transfer);
    });
  };
}
