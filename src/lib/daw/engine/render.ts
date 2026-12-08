import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  ORBIT_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  VOCODER_PLUGIN_ID,
  createSynthDevice,
  encodeSynthWave,
  isIdentityWaveSculpt,
  isInstrumentPlugin,
  isOrbitPluginDevice,
  isRangeCoveredByIntervals,
  isSectionEditModified,
  isSynthPluginDevice,
  mergeIntervals,
  spatialToOrbitParams,
  type DAWClip,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type PitchBlob,
  type TakeLane,
  type WaveSculptState,
} from '../types';
import { computeAutoCrossfades } from '../clips';
import { masterArrangement } from '../takes';
import { encodeWavBlob as encodeAudioWavBlob, parseWav } from '../../audio/decode';
import { getCachedDecodedAudioBuffer, getDecodedAudioBuffer } from '../../audio/fetch';
import { computeMakeupGain, resolveOffset } from '../../audio/measure';
import {
  applyWaveSculptToAudioBuffer,
  composeWaveSculpts,
  getTrackOwnSculpt,
} from '../../audio/sculpt';
import {
  DITHER_SHAPE_MAP,
  FADE_CURVE_MAP,
  MOD_MODE_MAP,
  MOD_SOURCE_KIND_MAP,
  SEND_TAP_MAP,
  SPATIAL_PARAM_TO_ORBIT_ID,
  WASM_URL,
  decodeIrFloat32Base64,
  encodeDeviceParams,
  encodeDrumVoice,
  expandDrumChokeParams,
  resolveDeviceParamId,
  scaleAutomationPoint,
  scaleDeviceAutomationPoint,
  shiftGainEnvelopeForSegment,
  volumeToAutomationNorm,
  type ClipPlacement,
} from '../host';
import type {
  BounceWorkerResponse,
  OfflineBounceClip,
  OfflineBounceCommand,
  OfflineBouncePitchBlobSlot,
  OfflineBounceReverbIrSlot,
  OfflineBounceWclapSlot,
} from '../worker/bounce';
import type { MatchOptions, MatchResult } from '../match';
import { callBounceWorker } from '../worker/pool';
import {
  allocClapHost,
  allocZeroed,
  base64ToBytes,
  bytesToBase64,
  encodeOrb1Chunk,
  encodeRcstState,
  fetchHrirBytes,
  fetchPluginShelf,
  fetchPluginWasmBytes,
  fetchShelfAssetBytes,
  getEventsTrampolineModule,
  getStreamTrampolineModule,
  migrateRetiredDevice,
  resolvePluginWeightAssetKey,
  wclapHost,
} from '../wclap';
import type { EngineContext, SessionState } from './context';
import {
  computeReversedOffset,
  getExtendClips,
  reverseAudioBuffer,
  subtractRegionsFromPlacement,
} from './clips';
import { DIM_SOLO_GAIN, fxConfigToDevices, hasDimmedAncestorBus, resolveGroupSoloState } from './graph';
import { buildPianoNotes, buildSequencerHits, buildStrudelEvents, resolveDrumChokeGroups } from './synths';

export interface RenderOptions {
  /** When true, skips all live FX racks, strip FX, spatial, mod routes, sculpt, and Master EQ/Limiter. */
  dry?: boolean;
  /** When true, bypasses per-track 3D spatialization (`track.spatial` & `space.rawchunks.space`) for dry discrete ADM object renders. */
  bypassSpatial?: boolean;
  /** Optional isolated session snapshot (used by Acoustic Git branch diff & phase-null preview). */
  stateOverride?: SessionState;
  /** When true, returns zero-filled silence instead of throwing when rendered audio is silent. */
  allowSilence?: boolean;
  /** Optional explicit sample rate override. */
  sampleRate?: number;
  /** Optional pre-hydrated clip audio buffers keyed by url or `trackId:clipId`. */
  hydratedBuffers?: ReadonlyMap<string, AudioBuffer>;
  /** Output encoding format: 0=WAV16, 1=WAV24, 2=WAV32f, 3=FLAC16, 4=FLAC24, 5=MP3-192, 6=MP3-320, 7=ADM-BWF */
  format?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  /** Output dither bit depth (0 = off, 16, 24). */
  ditherBits?: 0 | 16 | 24;
  /** Dither noise-shaping curve ('tpdf' | 'shaped' | 'none'). */
  ditherShape?: 'tpdf' | 'shaped' | 'none';
  /** Maximum reverb/delay tail ringout duration in seconds (0 = exact region). */
  maxTailSec?: number;
  /** Offline render quality (default true = 8x OS offline curves). */
  renderQualityOffline?: boolean;
}

export interface RenderedPcmResult {
  channels: Float32Array[];
  sampleRate: number;
}

export interface LoudnessMetrics {
  lufsIntegrated: number;
  truePeakDbTp: number;
}

export type BounceNormMode = 'none' | 'peak' | 'lufs14';

export interface NormalizedBounceResult {
  channels: Float32Array[];
  gainDb: number;
  lufsIntegrated: number;
  truePeakDbTp: number;
}

interface OfflineEngineWasm {
  memory: WebAssembly.Memory;
  engine_init(sampleRate: number): number;
  get_transfer_ptr(): number;
  get_transfer_len(): number;
  get_ext_in_left_ptr(): number;
  get_ext_in_right_ptr(): number;
  get_ext_sc_left_ptr?(): number;
  get_ext_sc_right_ptr?(): number;
  get_ext_has_sc?(): number;
  get_ext_out_left_ptr(): number;
  get_ext_out_right_ptr(): number;
  get_ext_notes_ptr?(): number;
  get_ext_note_count?(): number;
  get_ext_param_ids_ptr?(): number;
  get_ext_param_vals_ptr?(): number;
  get_ext_param_offsets_ptr?(): number;
  get_ext_param_kinds_ptr?(): number;
  get_ext_param_count?(): number;
  external_set_tail?(trackId: number, slotId: number, tailSamples: number): number;
  blobs_set_list?(trackId: number, slotId: number, ptr: number, count: number): number;
  reverb_load_ir?(trackId: number, slotId: number, ptr: number, len: number, channels: number): number;
  wasm_alloc?(count: number): number;
  wasm_free?(ptr: number, count: number): void;
  engine_set_dim_solo?(enabled: number): void;
  transport_set_bpm(bpm: number): void;
  transport_set_time_sig(num: number, den: number): void;
  clip_begin(clipId: number, channels: number, frames: number, sampleRate: number): void;
  clip_write_chunk(clipId: number, channel: number, dstOffset: number, count: number): number;
  track_create(trackId: number): number;
  aux_assign(auxA: number, auxB: number): void;
  aux_set_bus?(auxIdx: number, trackId: number): number;
  track_set_mixer(
    trackId: number,
    volume: number,
    pan: number,
    trimDb: number,
    hpfHz: number,
    width: number,
    polarity: number,
    mono: number,
    mute: number,
    solo: number,
    dim: number,
    sendA: number,
    sendB: number,
    outBus: number,
    sidechainSrc: number,
  ): number;
  track_set_strip_field(trackId: number, field: number, value: number): number;
  track_add_placement(
    trackId: number,
    clipId: number,
    startSec: number,
    offsetSec: number,
    durationSec: number,
    fadeInSec: number,
    fadeOutSec: number,
    gain: number,
  ): number;
  clip_set_fades?(
    trackIdx: number,
    placementIdx: number,
    fadeInSamples: number,
    fadeOutSamples: number,
    fadeCurve: number,
  ): number;
  clip_set_fade_curves?(
    trackIdx: number,
    placementIdx: number,
    inShape: number,
    inBend: number,
    outShape: number,
    outBend: number,
  ): number;
  clip_set_gain_pan?(
    trackIdx: number,
    placementIdx: number,
    gainDb: number,
    pan: number,
  ): number;
  clip_clear_warp_markers?(trackIdx: number, placementIdx: number): number;
  clip_add_warp_marker?(
    trackIdx: number,
    placementIdx: number,
    timelineSec: number,
    sourceSec: number,
  ): number;
  placement_add_anchor?(
    trackId: number,
    placementIdx: number,
    position: number,
    radius: number,
    gainDb: number,
    timeShift: number,
    bend: number,
    smash: number,
    smooth: number,
    sharpen: number,
  ): number;
  device_add(trackId: number, slotId: number, kind: number, index: number): number;
  device_set_bypass(trackId: number, slotId: number, bypassed: number): number;
  device_set_param(trackId: number, slotId: number, paramId: number, value: number): number;
  automation_clear(trackId: number, targetFilter: number, slotId: number, paramId: number): number;
  automation_add_point(
    trackId: number,
    target: number,
    slotId: number,
    paramId: number,
    timeSec: number,
    value: number,
    curve: number,
  ): number;
  automation_add_point_curved?(
    trackIdx: number,
    target: number,
    deviceIdx: number,
    paramId: number,
    timeSec: number,
    value: number,
    curve: number,
  ): number;
  track_add_note(
    trackId: number,
    startSec: number,
    durationSec: number,
    midi: number,
    velocity: number,
    wave: number,
    lpfHz: number,
    hpfHz: number,
    pan: number,
    gain: number,
  ): number;
  event_push_note?(
    trackId: number,
    pitch: number,
    velocity: number,
    isOn: number,
    sampleOffset: number,
    channel: number,
    pitchBend: number,
    slide: number,
    pressure: number,
  ): number;
  track_add_drum(
    trackId: number,
    startSec: number,
    voice: number,
    velocity: number,
    pan: number,
    tuneSemi: number,
    decayScale: number,
  ): number;
  sampler_add_zone(
    trackId: number,
    clipId: number,
    lowNote: number,
    highNote: number,
    rootNote: number,
    lowVel: number,
    highVel: number,
    startSec: number,
    endSec: number,
    loopMode: number,
    gainDb: number,
    pan: number,
  ): number;
  sampler_set_zone?(
    trackIdx: number,
    devIdx: number,
    zoneIdx: number,
    startSample: number,
    endSample: number,
    rootNote: number,
    lowKey: number,
    highKey: number,
    gainDb: number,
    pan: number,
    loopMode: number,
  ): number;
  sampler_set_zone_clip?(
    trackIdx: number,
    devIdx: number,
    zoneIdx: number,
    clipId: number,
  ): number;
  sampler_set_zone_rr?(
    trackIdx: number,
    devIdx: number,
    zoneIdx: number,
    rrGroup: number,
    rrIndex: number,
  ): number;
  engine_set_render_quality?(offline: number): void;
  engine_drum_set_choke_group?(trackId: number, voice: number, group: number): void;
  tempo_clear?(): void;
  tempo_add_node?(beat: number, bpm: number, curve: number): void;
  meter_clear?(): void;
  meter_add_node?(bar: number, num: number, den: number): void;
  placement_gain_clear?(trackId: number, placementIdx: number): void;
  placement_gain_add_point?(
    trackId: number,
    placementIdx: number,
    relSec: number,
    gainDb: number,
    curve: number,
  ): void;
  placement_fx_add?(trackId: number, placementIdx: number, slotId: number, kind: number): void;
  placement_fx_set_param?(
    trackId: number,
    placementIdx: number,
    slotId: number,
    paramId: number,
    value: number,
  ): void;
  track_set_solo_safe?(trackId: number, enabled: number): void;
  track_set_vca?(trackId: number, vcaIdx: number): void;
  vca_set_gain?(vcaIdx: number, gain: number): number;
  vca_set_mute?(vcaIdx: number, muted: number): number;
  mod_clear?(): void;
  mod_set_source?(id: number, kind: number, p0: number, p1: number, p2: number, p3: number): number;
  mod_add_route?(
    srcId: number,
    targetTrack: number,
    targetSlot: number,
    targetParam: number,
    depth: number,
    bipolar: number,
  ): number;
  mod_set_macro?(id: number, value: number): number;
  track_set_send?(
    trackId: number,
    auxIdx: number,
    gain: number,
    pan: number,
    tap: number,
    followPan: number,
    muted: number,
  ): void;
  bounce_begin(startSec: number, durationSec: number): number;
  bounce_begin_opts?(startSec: number, durationSec: number, honorMasterMute: number): number;
  bounce_is_active?(): number;
  bounce_set_dither?(bitDepth: number, shape: number, maxTailSec: number): void;
  bounce_chunk(maxFrames: number): number;
  bounce_finish(format: number): number;
  bounce_get_frames(): number;
  bounce_get_pcm_left_ptr(): number;
  bounce_get_pcm_right_ptr(): number;
  bounce_load_begin(frames: number, sampleRate: number): void;
  bounce_load_chunk(channel: number, dstOffset: number, count: number): number;
  bounce_measure_lufs(): number;
  bounce_measure_true_peak_dbtp(): number;
  bounce_normalize(mode: number, targetLufs: number, ceilingDbTp: number): number;
  bounce_get_ptr(): number;
  bounce_get_len(): number;
  bounce_clear(): void;
}

const DEVICE_KIND_TO_RUST: Record<DeviceKind, number> = {
  sculpt: 1,
  eq: 2,
  comp: 3,
  limiter: 4,
  reverb: 5,
  delay: 6,
  saturator: 7,
  pitch: 8,
  modulator: 9,
  drums: 12,
  sampler: 13,
  filter: 14,
  wclap: 16,
  exciter: 17,
};

const AUTO_TARGET_TO_RUST: Record<string, number> = {
  volume: 0,
  volumedb: 0,
  pan: 1,
  trimdb: 2,
  trim: 2,
  hpfhz: 3,
  hpf: 3,
  width: 4,
  senda: 5,
  sendb: 6,
  deviceparam: 7,
  param: 7,
};

const MAX_CLAP_BLOCK = 1024;
const MAX_CLAP_EVENTS = 128;
const CLAP_PARAM_IS_READONLY = 1 << 3;
export const CLAP_PARAM_IS_MODULATABLE = 1 << 10;
const PARAM_KIND_MOD = 1;

interface OfflineClapParamMeta {
  min: number;
  max: number;
  default: number;
  flags: number;
}

interface OfflineClapNoteEvent {
  sample: number;
  kind: 'on' | 'off' | 'expr';
  midi: number;
  velocity: number;
  channel: number;
  exprId?: number;
  exprVal?: number;
}

let cachedEngineModule: Promise<WebAssembly.Module> | null = null;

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

function writeCStr(memory: WebAssembly.Memory, alloc: (n: number) => number, str: string): number {
  const ptr = alloc(str.length + 1);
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

interface OfflineClapRawNote {
  kind: number;
  key: number;
  value: number;
  channel: number;
  offset: number;
  exprId: number;
  port: number;
}

export class ClapOfflineInstance {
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
  private paramMetaById = new Map<number, OfflineClapParamMeta>();
  private paramBaseValues = new Map<number, number>();
  private inLPtr: number;
  private inRPtr: number;
  private scLPtr: number;
  private scRPtr: number;
  private outLPtr: number;
  private outRPtr: number;
  private eventsPoolPtr: number;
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
  private rawNotes: OfflineClapRawNote[] = [];
  private scheduledNotes: OfflineClapNoteEvent[] = [];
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
  public requiresHrir = false;
  public requiresWeights = false;
  public pluginId = '';
  public isInstrument = false;

  public get hasScheduledNotes(): boolean {
    return this.scheduledNotes.length > 0;
  }

  constructor(
    instance: WebAssembly.Instance,
    sampleRate: number,
    bpm = 120,
    tsigNum = 4,
    tsigDen = 4,
    startSec = 0,
  ) {
    this.sampleRate = sampleRate;
    this.bpm = bpm;
    this.tsigNum = tsigNum;
    this.tsigDen = tsigDen;
    this.startOffsetFrames = Math.max(0, Math.round(startSec * sampleRate));
    const exp = instance.exports as Record<string, unknown>;
    this.memory = exp.memory as WebAssembly.Memory;
    this.table = exp.__indirect_function_table as WebAssembly.Table;
    this.alloc = (exp.malloc || exp.wclap_alloc) as (n: number) => number;
    this.free = ((exp.free || exp.wclap_free) as ((p: number) => void) | undefined) ?? (() => {});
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
    const factoryPtr =
      ((this.table.get(entryGetFactoryIdx) as (s: number) => number)(facIdStr) >>> 0);
    if (!factoryPtr) throw new Error('Audio plugin factory unavailable');

    const dv2 = new DataView(this.memory.buffer);
    const getDescIdx = dv2.getUint32(factoryPtr + 4, true);
    const createPluginIdx = dv2.getUint32(factoryPtr + 8, true);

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

    const hostPtr = allocClapHost(this.memory, this.alloc, 'Studio', 'Studio');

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
    if (typeof exp.load_hrir === 'function') {
      this.fnLoadHrir = exp.load_hrir as (p: number, ptr: number, len: number) => number;
      this.requiresHrir = true;
    }
    if (typeof exp.load_weights === 'function') {
      this.fnLoadWeights = exp.load_weights as (p: number, ptr: number, len: number) => number;
      this.requiresWeights = true;
    }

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
      const countFn = countIdx ? (this.table.get(countIdx) as (p: number) => number) : null;
      const infoFn = infoIdx ? (this.table.get(infoIdx) as (p: number, idx: number, outPtr: number) => number) : null;
      if (getValIdx) {
        this.fnParamGetValue = this.table.get(getValIdx) as (p: number, id: number, outPtr: number) => number;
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
      const getLatFn = this.table.get(
        new DataView(this.memory.buffer).getUint32(latExtPtr + 0, true),
      ) as (p: number) => number;
      this.latencySamples = getLatFn(this.pluginPtr) >>> 0;
    }

    const tailIdStr = writeCStr(this.memory, this.alloc, 'clap.tail');
    const tailExtPtr = this.fnGetExt(this.pluginPtr, tailIdStr) >>> 0;
    this.free(tailIdStr);
    if (tailExtPtr) {
      const getTailFn = this.table.get(
        new DataView(this.memory.buffer).getUint32(tailExtPtr + 0, true),
      ) as ((p: number) => number) | undefined;
      if (getTailFn) {
        this.tailSamples = getTailFn(this.pluginPtr) >>> 0;
      }
    }

    const portsIdStr = writeCStr(this.memory, this.alloc, 'clap.audio-ports');
    const portsExtPtr = this.fnGetExt(this.pluginPtr, portsIdStr) >>> 0;
    this.free(portsIdStr);
    if (portsExtPtr) {
      const countFn = this.table.get(
        new DataView(this.memory.buffer).getUint32(portsExtPtr + 0, true),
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
    const inAudioBufPtr = allocZeroed(this.memory, this.alloc, 48);
    const outAudioBufPtr = allocZeroed(this.memory, this.alloc, 24);
    this.eventsPoolPtr = allocZeroed(this.memory, this.alloc, MAX_CLAP_EVENTS * 48);
    const inEventsPtr = allocZeroed(this.memory, this.alloc, 12);
    const outEventsPtr = allocZeroed(this.memory, this.alloc, 8);
    this.transportPtr = allocZeroed(this.memory, this.alloc, 104);
    this.processPtr = allocZeroed(this.memory, this.alloc, 40);
    this.valBufPtr = allocZeroed(this.memory, this.alloc, 8);

    const trampInst = new WebAssembly.Instance(getEventsTrampolineModule(), {
      env: {
        s: () => this.activeEventCount,
        g: (_listPtr: number, index: number) => this.eventsPoolPtr + (index >>> 0) * 48,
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
    // Port 0: Main Stereo Input
    dvSetup.setUint32(inAudioBufPtr + 0, inChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 8, 2, true);
    // Port 1: Sidechain Stereo Input
    dvSetup.setUint32(inAudioBufPtr + 24 + 0, scChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 24 + 8, 2, true);
    dvSetup.setUint32(outAudioBufPtr + 0, outChanPtrs, true);
    dvSetup.setUint32(outAudioBufPtr + 8, 2, true);
    dvSetup.setUint32(inEventsPtr + 0, 0, true);
    dvSetup.setUint32(inEventsPtr + 4, baseTableIdx, true);
    dvSetup.setUint32(inEventsPtr + 8, baseTableIdx + 1, true);
    dvSetup.setUint32(outEventsPtr + 0, 0, true);
    dvSetup.setUint32(outEventsPtr + 4, baseTableIdx + 2, true);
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
    dvSetup.setUint32(this.processPtr + 32, inEventsPtr, true);
    dvSetup.setUint32(this.processPtr + 36, outEventsPtr, true);

    this.refreshViews();
  }

  public loadHrirBytes(hrirBytes: Uint8Array): boolean {
    if (!this.fnLoadHrir || hrirBytes.byteLength === 0) return false;
    const ptr = this.alloc(hrirBytes.byteLength);
    if (!ptr) return false;
    new Uint8Array(this.memory.buffer, ptr, hrirBytes.byteLength).set(hrirBytes);
    const ok = (this.fnLoadHrir(this.pluginPtr, ptr, hrirBytes.byteLength) >>> 0) !== 0;
    this.free(ptr);
    this.refreshViews();
    return ok;
  }

  public loadWeightsBytes(weightsBytes: Uint8Array): boolean {
    if (!this.fnLoadWeights || weightsBytes.byteLength === 0) return false;
    const ptr = this.alloc(weightsBytes.byteLength);
    if (!ptr) return false;
    new Uint8Array(this.memory.buffer, ptr, weightsBytes.byteLength).set(weightsBytes);
    const ok = (this.fnLoadWeights(this.pluginPtr, ptr, weightsBytes.byteLength) >>> 0) !== 0;
    this.free(ptr);
    this.refreshViews();
    return ok;
  }

  public loadState(stateBase64: string): boolean {
    if (!stateBase64) return false;
    let stateBytes: Uint8Array;
    try {
      stateBytes = base64ToBytes(stateBase64);
    } catch (err) {
      console.warn('[render] invalid plugin state encoding:', err);
      return false;
    }
    if (stateBytes.byteLength === 0) return false;

    const stateIdStr = writeCStr(this.memory, this.alloc, 'clap.state');
    const stateExtPtr = this.fnGetExt(this.pluginPtr, stateIdStr) >>> 0;
    this.free(stateIdStr);
    if (!stateExtPtr) return false;

    let readPos = 0;
    const streamTramp = new WebAssembly.Instance(getStreamTrampolineModule(), {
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
    return ok;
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
    },
  ): void {
    const startSample = Math.max(0, Math.round(startSec * this.sampleRate));
    const endSample = Math.max(startSample + 1, Math.round((startSec + Math.max(0.01, durationSec)) * this.sampleRate));
    const vel = Math.max(0, Math.min(1, Number.isFinite(velocity) ? velocity : 0.8));
    const key = Math.max(0, Math.min(127, Math.round(midi)));
    const ch = Math.max(0, Math.min(15, Math.round(channel)));
    this.scheduledNotes.push({ sample: startSample, kind: 'on', midi: key, velocity: vel, channel: ch });
    if (mpe) {
      if (typeof mpe.gain === 'number' && Number.isFinite(mpe.gain) && Math.abs(mpe.gain - 1.0) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 0,
          exprVal: Math.max(0, Math.min(4, mpe.gain)),
        });
      }
      if (typeof mpe.pan === 'number' && Number.isFinite(mpe.pan) && Math.abs(mpe.pan) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 1,
          exprVal: Math.max(0, Math.min(1, (mpe.pan + 1) * 0.5)),
        });
      }
      if (typeof mpe.pitchBend === 'number' && Number.isFinite(mpe.pitchBend) && Math.abs(mpe.pitchBend) > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 2,
          exprVal: mpe.pitchBend,
        });
      }
      if (typeof mpe.wave === 'number' && Number.isFinite(mpe.wave) && mpe.wave >= 0) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 3,
          exprVal: Math.max(0, Math.min(3, Math.round(mpe.wave))) + 1,
        });
      }
      if (typeof mpe.hpfHz === 'number' && Number.isFinite(mpe.hpfHz) && mpe.hpfHz > 20) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 4,
          exprVal: Math.max(20, Math.min(16000, mpe.hpfHz)),
        });
      }
      if (typeof mpe.lpfHz === 'number' && Number.isFinite(mpe.lpfHz) && mpe.lpfHz > 20 && mpe.lpfHz < 19999) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 5,
          exprVal: Math.max(20, Math.min(20000, mpe.lpfHz)),
        });
      } else if (typeof mpe.slide === 'number' && Number.isFinite(mpe.slide) && Math.abs(mpe.slide - 0.5) > 0.005) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 5, // CLAP_NOTE_EXPRESSION_BRIGHTNESS
          exprVal: mpe.slide,
        });
      }
      if (typeof mpe.pressure === 'number' && Number.isFinite(mpe.pressure) && mpe.pressure > 1e-4) {
        this.scheduledNotes.push({
          sample: startSample,
          kind: 'expr',
          midi: key,
          velocity: vel,
          channel: ch,
          exprId: 6, // CLAP_NOTE_EXPRESSION_PRESSURE
          exprVal: mpe.pressure,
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

  public queueParam(paramId: number, value: number): void {
    this.queueParamAt(paramId, value, 0);
  }

  public queueParamAt(paramId: number, value: number, sampleOffset: number, kind = 0): void {
    if (!Number.isFinite(value)) return;
    const pid = paramId >>> 0;
    const off = sampleOffset >>> 0;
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
    offset: number,
    exprId = 0,
    port = 0,
  ): void {
    if (this.rawNotes.length < MAX_CLAP_EVENTS) {
      this.rawNotes.push({ kind, key, value, channel, offset, exprId, port });
    }
  }

  public processBlock(
    srcL: Float32Array,
    srcR: Float32Array,
    dstL: Float32Array,
    dstR: Float32Array,
    frames: number,
    scSrcL?: Float32Array | null,
    scSrcR?: Float32Array | null,
  ): boolean {
    this.refreshViews();
    this.inL.set(srcL.subarray(0, frames), 0);
    this.inR.set(srcR.subarray(0, frames), 0);
    const useSc = this.hasSidechain && Boolean(scSrcL) && Boolean(scSrcR);
    if (useSc && scSrcL && scSrcR) {
      this.scL.set(scSrcL.subarray(0, frames), 0);
      this.scR.set(scSrcR.subarray(0, frames), 0);
      this.dv.setUint32(this.processPtr + 24, 2, true);
    } else {
      this.dv.setUint32(this.processPtr + 24, 1, true);
    }

    const blockStart = this.startOffsetFrames + this.processedFrames;
    const blockEnd = blockStart + frames;

    if (!this.notesSorted && this.scheduledNotes.length > 0) {
      const rank = (k: OfflineClapNoteEvent['kind']) => (k === 'off' ? 0 : k === 'on' ? 1 : 2);
      this.scheduledNotes.sort((a, b) => a.sample - b.sample || rank(a.kind) - rank(b.kind));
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
        }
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
      const sampleOffset = Math.max(0, Math.min(frames - 1, note.sample - blockStart));
      const base = this.eventsPoolPtr + evIdx * 48;
      if (note.kind === 'expr') {
        // CLAP_EVENT_NOTE_EXPRESSION (type = 4, size = 40)
        this.dv.setUint32(base + 0, 40, true);
        this.dv.setUint32(base + 4, sampleOffset >>> 0, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, 4, true);
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setInt32(base + 16, note.exprId ?? 2, true);
        this.dv.setInt32(base + 20, -1, true);
        this.dv.setInt16(base + 24, 0, true);
        this.dv.setInt16(base + 26, note.channel, true);
        this.dv.setInt16(base + 28, note.midi, true);
        this.dv.setUint16(base + 30, 0, true);
        this.dv.setFloat64(base + 32, note.exprVal ?? 0, true);
      } else {
        this.dv.setUint32(base + 0, 40, true);
        this.dv.setUint32(base + 4, sampleOffset >>> 0, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, note.kind === 'on' ? 0 : 1, true);
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setInt32(base + 16, -1, true);
        this.dv.setInt16(base + 20, 0, true);
        this.dv.setInt16(base + 22, note.channel, true);
        this.dv.setInt16(base + 24, note.midi, true);
        this.dv.setUint16(base + 26, 0, true);
        this.dv.setFloat64(base + 32, note.velocity, true);
      }
      evIdx++;
    }
    this.activeEventCount = evIdx;

    // Populate live ClapEventTransport for tempo-synced plugins during offline bounce
    const posSec = blockStart / Math.max(8000, this.sampleRate);
    const posBeats = posSec * (this.bpm / 60);
    const beatsPerBar = this.tsigNum * (4 / Math.max(1, this.tsigDen));
    const barNumber = Math.floor(posBeats / Math.max(0.25, beatsPerBar));
    const fixedFactor = 2147483648;
    const writeI64 = (off: number, v: number) => {
      const r = Math.round(v);
      this.dv.setUint32(off, r >>> 0, true);
      this.dv.setInt32(off + 4, Math.floor(r / 4294967296) | 0, true);
    };
    this.dv.setUint32(this.transportPtr + 16, 1 | 2 | 4 | 8 | 16, true);
    writeI64(this.transportPtr + 24, posBeats * fixedFactor);
    writeI64(this.transportPtr + 32, posSec * fixedFactor);
    this.dv.setFloat64(this.transportPtr + 40, this.bpm, true);
    this.dv.setFloat64(this.transportPtr + 48, 0, true);
    writeI64(this.transportPtr + 88, barNumber * beatsPerBar * fixedFactor);
    this.dv.setInt32(this.transportPtr + 96, barNumber | 0, true);
    this.dv.setUint16(this.transportPtr + 100, this.tsigNum & 0xffff, true);
    this.dv.setUint16(this.transportPtr + 102, this.tsigDen & 0xffff, true);
    writeI64(this.processPtr + 0, this.processedFrames);
    this.dv.setUint32(this.processPtr + 8, frames >>> 0, true);
    this.processedFrames += frames;
    try {
      this.fnProcess(this.pluginPtr, this.processPtr);
    } catch (err) {
      console.warn('[render] WCLAP offline process failed:', err);
      return false;
    }

    this.refreshViews();
    dstL.set(this.outL.subarray(0, frames), 0);
    dstR.set(this.outR.subarray(0, frames), 0);
    return true;
  }

  public destroy(): void {
    try {
      this.fnStop?.(this.pluginPtr);
      this.fnDeactivate?.(this.pluginPtr);
      this.fnDestroy?.(this.pluginPtr);
    } catch (err) {
      console.warn('[render] WCLAP offline teardown failed:', err);
    }
  }
}

async function getEngineWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedEngineModule) {
    cachedEngineModule = (async () => {
      const res = await fetch(WASM_URL);
      if (!res.ok) throw new Error(`Failed to fetch audio engine (${res.status})`);
      const bytes = await res.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err) => {
      cachedEngineModule = null;
      throw err;
    });
  }
  return cachedEngineModule;
}

async function instantiateOfflineEngine(
  extSlotProcess: (trackId: number, slotId: number, frames: number) => number,
): Promise<OfflineEngineWasm> {
  const mod = await getEngineWasmModule();
  const instance = await WebAssembly.instantiate(mod, {
    env: {
      ext_slot_process: extSlotProcess,
    },
  });
  return instance.exports as unknown as OfflineEngineWasm;
}

function createOfflineTapeRecorder(commands: OfflineBounceCommand[]): OfflineEngineWasm {
  const placementCounts = new Map<number, number>();
  const rec =
    (fn: string) =>
    (...args: number[]): number => {
      commands.push({ fn, args });
      return 0;
    };
  return {
    memory: new WebAssembly.Memory({ initial: 1 }),
    engine_init: () => 0,
    get_transfer_ptr: () => 0,
    get_transfer_len: () => 0,
    get_ext_in_left_ptr: () => 0,
    get_ext_in_right_ptr: () => 0,
    get_ext_out_left_ptr: () => 0,
    get_ext_out_right_ptr: () => 0,
    transport_set_bpm: rec('transport_set_bpm'),
    transport_set_time_sig: rec('transport_set_time_sig'),
    clip_begin: () => {},
    clip_write_chunk: () => 0,
    track_create: rec('track_create'),
    aux_assign: rec('aux_assign'),
    track_set_mixer: rec('track_set_mixer'),
    track_set_strip_field: rec('track_set_strip_field'),
    track_add_placement: (trackId, clipId, startSec, offsetSec, durationSec, fadeInSec, fadeOutSec, gain) => {
      commands.push({
        fn: 'track_add_placement',
        args: [trackId, clipId, startSec, offsetSec, durationSec, fadeInSec, fadeOutSec, gain],
      });
      const idx = placementCounts.get(trackId) ?? 0;
      placementCounts.set(trackId, idx + 1);
      return idx;
    },
    clip_set_fades: rec('clip_set_fades'),
    clip_set_fade_curves: rec('clip_set_fade_curves'),
    clip_set_gain_pan: rec('clip_set_gain_pan'),
    clip_clear_warp_markers: rec('clip_clear_warp_markers'),
    clip_add_warp_marker: rec('clip_add_warp_marker'),
    placement_add_anchor: rec('placement_add_anchor'),
    device_add: rec('device_add'),
    device_set_bypass: rec('device_set_bypass'),
    device_set_param: rec('device_set_param'),
    external_set_tail: rec('external_set_tail'),
    automation_clear: rec('automation_clear'),
    automation_add_point: rec('automation_add_point'),
    automation_add_point_curved: rec('automation_add_point_curved'),
    track_add_note: rec('track_add_note'),
    track_add_drum: rec('track_add_drum'),
    sampler_add_zone: rec('sampler_add_zone'),
    sampler_set_zone: rec('sampler_set_zone'),
    sampler_set_zone_clip: rec('sampler_set_zone_clip'),
    sampler_set_zone_rr: rec('sampler_set_zone_rr'),
    engine_set_render_quality: rec('engine_set_render_quality'),
    engine_set_dim_solo: rec('engine_set_dim_solo'),
    engine_drum_set_choke_group: rec('engine_drum_set_choke_group'),
    tempo_clear: rec('tempo_clear'),
    tempo_add_node: rec('tempo_add_node'),
    meter_clear: rec('meter_clear'),
    meter_add_node: rec('meter_add_node'),
    placement_gain_clear: rec('placement_gain_clear'),
    placement_gain_add_point: rec('placement_gain_add_point'),
    placement_fx_add: rec('placement_fx_add'),
    placement_fx_set_param: rec('placement_fx_set_param'),
    aux_set_bus: rec('aux_set_bus'),
    track_set_solo_safe: rec('track_set_solo_safe'),
    track_set_vca: rec('track_set_vca'),
    vca_set_gain: rec('vca_set_gain'),
    vca_set_mute: rec('vca_set_mute'),
    mod_clear: rec('mod_clear'),
    mod_set_source: rec('mod_set_source'),
    mod_add_route: rec('mod_add_route'),
    mod_set_macro: rec('mod_set_macro'),
    track_set_send: rec('track_set_send'),
    bounce_begin: () => 0,
    bounce_begin_opts: () => 0,
    bounce_set_dither: rec('bounce_set_dither'),
    bounce_chunk: () => 0,
    bounce_finish: () => 0,
    bounce_get_frames: () => 0,
    bounce_get_pcm_left_ptr: () => 0,
    bounce_get_pcm_right_ptr: () => 0,
    bounce_load_begin: () => {},
    bounce_load_chunk: () => 0,
    bounce_measure_lufs: () => -70,
    bounce_measure_true_peak_dbtp: () => -96,
    bounce_normalize: () => 0,
    bounce_get_ptr: () => 0,
    bounce_get_len: () => 0,
    bounce_clear: () => {},
  };
}

function uploadBufferToOfflineClip(
  wasm: OfflineEngineWasm,
  clipId: number,
  buf: AudioBuffer,
): void {
  const channels = Math.min(2, Math.max(1, buf.numberOfChannels));
  const frames = buf.length;
  const sr = buf.sampleRate || 48000;
  wasm.clip_begin(clipId >>> 0, channels >>> 0, frames >>> 0, sr);
  const chunkMax = wasm.get_transfer_len();
  for (let ch = 0; ch < channels; ch++) {
    const src = buf.getChannelData(ch);
    let offset = 0;
    while (offset < frames) {
      const count = Math.min(chunkMax, frames - offset);
      const view = new Float32Array(wasm.memory.buffer, wasm.get_transfer_ptr(), chunkMax);
      view.set(src.subarray(offset, offset + count), 0);
      wasm.clip_write_chunk(clipId >>> 0, ch >>> 0, offset >>> 0, count >>> 0);
      offset += count;
    }
  }
}

/**
 * Measures true ITU-R BS.1770-4 K-weighted dual-gated Integrated LUFS and 4x oversampled
 * True-Peak (dBTP) off the main thread inside `worker/bounce.ts`.
 */
export async function measureLoudness(
  channels: Float32Array[],
  sampleRate: number,
): Promise<LoudnessMetrics> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    return { lufsIntegrated: -120, truePeakDbTp: -120 };
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'measureLoudness' }>>(
    {
      kind: 'measureLoudness',
      left,
      right,
      sampleRate: Math.round(sampleRate) || 48000,
    },
    [left.buffer, right.buffer],
  );
  return {
    lufsIntegrated: res.lufsIntegrated,
    truePeakDbTp: res.truePeakDbTp,
  };
}

/**
 * Normalizes stereo audio off the main thread inside `worker/bounce.ts` using real
 * ITU-R BS.1770-4 Integrated LUFS and 4x True-Peak ceiling/limiting.
 */
export async function normalizeBounceAudio(
  channels: Float32Array[],
  sampleRate: number,
  mode: BounceNormMode,
  opts?: { targetLufs?: number; ceilingDbTp?: number },
): Promise<NormalizedBounceResult> {
  const srcL = channels[0] ?? new Float32Array(0);
  const srcR = channels[1] ?? srcL;
  const frames = Math.min(srcL.length, srcR.length);
  if (frames === 0) {
    return {
      channels: [new Float32Array(0), new Float32Array(0)],
      gainDb: 0,
      lufsIntegrated: -120,
      truePeakDbTp: -120,
    };
  }
  const left = srcL.slice(0, frames);
  const right = srcR.slice(0, frames);
  const modeCode: 0 | 1 | 3 = mode === 'peak' ? 1 : mode === 'lufs14' ? 3 : 0;
  const res = await callBounceWorker<Extract<BounceWorkerResponse, { ok: true; kind: 'normalizeBounce' }>>(
    {
      kind: 'normalizeBounce',
      left,
      right,
      sampleRate: Math.round(sampleRate) || 48000,
      mode: modeCode,
      targetLufs: opts?.targetLufs ?? -14.0,
      ceilingDbTp: opts?.ceilingDbTp ?? -1.0,
    },
    [left.buffer, right.buffer],
  );
  return {
    channels: [res.left, res.right],
    gainDb: res.gainDb,
    lufsIntegrated: res.lufsIntegrated,
    truePeakDbTp: res.truePeakDbTp,
  };
}

/**
 * Off-main-thread `$0` Reference-to-DSP-Chain Matcher delegating directly to `worker/bounce.ts`
 * so EVERY candidate evaluation runs through real `engine.wasm` offline bounce (zero JS approximation).
 */
export async function runReferenceMatchOffThread(params: {
  userLeft: Float32Array;
  userRight: Float32Array;
  refLeft: Float32Array;
  refRight: Float32Array;
  sampleRate: number;
  options?: MatchOptions;
}): Promise<MatchResult> {
  const userLeft = params.userLeft.slice();
  const userRight = params.userRight.slice();
  const refLeft = params.refLeft.slice();
  const refRight = params.refRight.slice();
  const res = await callBounceWorker<
    Extract<BounceWorkerResponse, { ok: true; kind: 'matchReference' }>
  >(
    {
      kind: 'matchReference',
      userLeft,
      userRight,
      refLeft,
      refRight,
      sampleRate: Math.max(8000, Math.round(params.sampleRate) || 48000),
      options: params.options,
    },
    [userLeft.buffer, userRight.buffer, refLeft.buffer, refRight.buffer],
  );
  return res.result;
}

/**
 * Deep-clones a `DAWTrack` for isolated offline rendering without triggering `DataCloneError`
 * on non-cloneable `AudioBuffer` references stored on recorded/retrospective clips or take lanes,
 * re-attaching `clip.buffer` references by index onto the cloned clips.
 */
export function cloneTrackForRender(track: DAWTrack): DAWTrack {
  const clips = Array.isArray(track.clips) ? track.clips : [];
  const clipBuffers = clips.map((clip) => clip.buffer);
  const cleanClips = clips.map(({ buffer: _buffer, ...rest }) => rest);
  const cleanTakeLanes = Array.isArray(track.takeLanes)
    ? track.takeLanes.map((lane) => {
        const { buffer: _laneBuffer, ...laneRest } = lane as TakeLane & { buffer?: unknown };
        return {
          ...laneRest,
          ...(Array.isArray(lane.sourceClips)
            ? {
                sourceClips: lane.sourceClips.map((c) => {
                  const { buffer: _clipBuffer, ...clipRest } = c as DAWClip;
                  return clipRest;
                }),
              }
            : {}),
        };
      })
    : undefined;

  const cloned = structuredClone({
    ...track,
    clips: cleanClips,
    ...(cleanTakeLanes !== undefined ? { takeLanes: cleanTakeLanes } : {}),
  }) as DAWTrack;

  cloned.clips.forEach((clip, idx) => {
    const buf = clipBuffers[idx];
    if (buf) clip.buffer = buf;
  });
  return cloned;
}

/**
 * Pure 64-bit IEEE-754 headless offline renderer — zero Tone.js, never interrupts live audio playback.
 */
export class RenderController {
  private renderQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ctx: EngineContext,
    private readonly onPauseTransport: () => void,
  ) {}

  public encodeWavBlob(
    channels: Float32Array[],
    sampleRate: number,
    numSamples: number,
    floating = false,
  ): Blob {
    return encodeAudioWavBlob(channels, sampleRate, numSamples, floating);
  }

  public async extractAudioSection(
    audioUrl: string,
    startTime: number,
    endTime: number,
  ): Promise<{ blobUrl: string; duration: number }> {
    const audioBuffer = await getDecodedAudioBuffer(audioUrl, 'high');

    const safeStart = Math.max(0, Math.min(startTime, audioBuffer.duration));
    const safeEnd = Math.max(safeStart + 0.05, Math.min(endTime, audioBuffer.duration));
    const duration = safeEnd - safeStart;

    const sampleRate = audioBuffer.sampleRate;
    const startSample = Math.floor(safeStart * sampleRate);
    const endSample = Math.floor(safeEnd * sampleRate);
    const numSamples = Math.max(1, endSample - startSample);
    const numChannels = audioBuffer.numberOfChannels;

    const channels: Float32Array[] = [];
    for (let c = 0; c < numChannels; c++) {
      channels.push(audioBuffer.getChannelData(c).slice(startSample, endSample));
    }

    const wavBlob = this.encodeWavBlob(channels, sampleRate, numSamples);
    const blobUrl = URL.createObjectURL(wavBlob);
    return { blobUrl, duration };
  }

  public render(trackIds: string[], duration: number, commit = false, startTime = 0): Promise<Blob> {
    const task = this.renderQueue.then(
      () => this.executeRender(trackIds, duration, commit, startTime),
      () => this.executeRender(trackIds, duration, commit, startTime),
    );
    this.renderQueue = task.catch(() => {});
    return task;
  }

  private async executeRender(
    trackIds: string[],
    duration: number,
    commit = false,
    startTime = 0,
  ): Promise<Blob> {
    if (!trackIds.length || !Number.isFinite(duration) || duration <= 0) {
      throw new Error('Select reference lanes with a valid duration');
    }

    const state = this.ctx.session.getState();
    const tracks = trackIds.map((id) => {
      const track = state.tracks.find((t) => t.id === id);
      if (!track) throw new Error('A reference lane is unavailable');
      return structuredClone(track);
    });

    if (commit) {
      this.onPauseTransport();
    }

    const buffers = new Map<string, AudioBuffer>();
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (!clip.url || buffers.has(clip.url)) continue;
        buffers.set(clip.url, await getDecodedAudioBuffer(clip.url, 'high'));
      }
    }

    const sampleRate = buffers.values().next().value?.sampleRate || this.ctx.host.sampleRate || 48000;
    const totalFrames = Math.max(1, Math.round(duration * sampleRate));
    const startFrame = Math.max(0, Math.min(totalFrames, Math.round(startTime * sampleRate)));
    const outFrames = Math.max(1, totalFrames - startFrame);

    // 64-bit IEEE-754 stereo summing bus
    const mixL = new Float64Array(outFrames);
    const mixR = new Float64Array(outFrames);

    const solo = state.tracks.some((track) => track.solo);
    const activeSectionEdits = state.sectionEdits.filter(
      (e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01,
    );
    let composedSectionSculpt: WaveSculptState | undefined;
    for (const edit of activeSectionEdits) {
      if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
        composedSectionSculpt = composeWaveSculpts(composedSectionSculpt, edit.sculpt);
      }
    }

    const masterTrackForRef = state.tracks.find((t) => t.id === 'master');
    const masterRefUrl = masterTrackForRef?.originalUrl ?? masterTrackForRef?.clips[0]?.url;
    let masterRefBuf = masterRefUrl ? buffers.get(masterRefUrl) : undefined;
    if (
      !masterRefBuf &&
      masterRefUrl &&
      tracks.some((t) => t.activeTakeId && t.id === t.activeTakeId && !t.id.startsWith('paste-'))
    ) {
      masterRefBuf = await getDecodedAudioBuffer(masterRefUrl, 'high');
    }

    const mutedMasterRanges = mergeIntervals(state.originals);
    const trackIdSet = new Set(trackIds);

    const sumClipBuffer = (
      buf: AudioBuffer,
      clipStartSec: number,
      clipOffsetSec: number,
      clipDurationSec: number,
      gainL: number,
      gainR: number,
      isMaster: boolean,
    ) => {
      const srcL = buf.getChannelData(0);
      const srcR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : srcL;
      const effOff = resolveOffset(buf.duration, clipOffsetSec);
      const srcStartSample = Math.floor(effOff * buf.sampleRate);
      const clipEndSec = clipStartSec + clipDurationSec;
      const winStartSec = Math.max(startTime, clipStartSec);
      const winEndSec = Math.min(duration, clipEndSec);
      if (winEndSec <= winStartSec) return;

      const ratio = buf.sampleRate / sampleRate;
      const firstOut = Math.max(0, Math.floor((winStartSec - startTime) * sampleRate));
      const lastOut = Math.min(outFrames, Math.ceil((winEndSec - startTime) * sampleRate));

      for (let i = firstOut; i < lastOut; i++) {
        const timelineSec = startTime + i / sampleRate;
        if (isMaster && mutedMasterRanges.some((r) => timelineSec >= r.start && timelineSec < r.end)) {
          continue;
        }
        let secGain = 1;
        if (isMaster && activeSectionEdits.length > 0) {
          const hit = activeSectionEdits.find((e) => timelineSec >= e.region.start && timelineSec < e.region.end);
          if (hit) secGain = hit.volume ?? 1;
        }

        const relSec = timelineSec - clipStartSec;
        const srcIdx = Math.floor(srcStartSample + relSec * sampleRate * ratio);
        if (srcIdx < 0 || srcIdx >= srcL.length) continue;
        mixL[i] += srcL[srcIdx] * gainL * secGain;
        mixR[i] += srcR[srcIdx] * gainR * secGain;
      }
    };

    for (const track of tracks) {
      const isMuted = track.id === 'master'
        ? (commit ? Boolean(track.muted) : track.muted || (solo && !track.solo))
        : (commit ? false : track.muted || (solo && !track.solo));
      if (isMuted) continue;
      if (track.id === 'master' && isRangeCoveredByIntervals(mutedMasterRanges, startTime, duration)) {
        continue;
      }

      const vol = track.mixer?.volume ?? track.volume ?? 1.0;
      const pan = Math.max(-1, Math.min(1, track.mixer?.pan ?? track.pan ?? 0));
      const panAngle = ((pan + 1) * Math.PI) / 4;
      let makeup = 1.0;
      if (
        track.activeTakeId &&
        track.id === track.activeTakeId &&
        !track.id.startsWith('paste-') &&
        masterRefBuf &&
        track.clips[0]
      ) {
        const takeBuf = buffers.get(track.clips[0].url);
        makeup = computeMakeupGain(
          takeBuf,
          masterRefBuf,
          track.clips[0].startTime,
          track.clips[0].offset,
          track.clips[0].duration,
        );
      }

      const gainL = vol * makeup * Math.cos(panAngle) * Math.SQRT2;
      const gainR = vol * makeup * Math.sin(panAngle) * Math.SQRT2;

      const extendClips = track.id === 'master' ? getExtendClips(state, trackIdSet) : [];
      const masterSegs =
        track.id === 'master' && extendClips.length > 0
          ? masterArrangement(state.duration, extendClips).segments
          : null;

      if (masterSegs && masterSegs.length > 1 && track.clips[0]) {
        const clip = track.clips[0];
        const rawBuf = buffers.get(clip.url);
        if (!rawBuf) continue;
        const ownSculpt =
          clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
            ? clip.sculpt
            : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
              ? track.sculpt
              : undefined;
        const clipSculpt = composeWaveSculpts(ownSculpt, composedSectionSculpt);
        const effBuf =
          clipSculpt && !isIdentityWaveSculpt(clipSculpt)
            ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
            : rawBuf;
        for (const seg of masterSegs) {
          sumClipBuffer(effBuf, seg.startTime, seg.offset, seg.duration, gainL, gainR, true);
        }
      } else {
        const masterSculpt = getTrackOwnSculpt(masterTrackForRef);
        for (const clip of track.clips) {
          const rawBuf = buffers.get(clip.url);
          if (!rawBuf) continue;
          const ownSculpt =
            clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
              ? clip.sculpt
              : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
                ? track.sculpt
                : undefined;
          const clipSculpt =
            track.id === 'master'
              ? composeWaveSculpts(ownSculpt, composedSectionSculpt)
              : composeWaveSculpts(masterSculpt, ownSculpt);
          const effBuf =
            clipSculpt && !isIdentityWaveSculpt(clipSculpt)
              ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt)
              : rawBuf;
          sumClipBuffer(effBuf, clip.startTime, clip.offset, clip.duration, gainL, gainR, track.id === 'master');
        }
      }
    }

    // Flush denormals and downcast 64-bit summing bus to f32 output
    const outL = new Float32Array(outFrames);
    const outR = new Float32Array(outFrames);
    let hasAudible = false;
    for (let i = 0; i < outFrames; i++) {
      const l = Math.abs(mixL[i]) < 1e-24 ? 0 : mixL[i];
      const r = Math.abs(mixR[i]) < 1e-24 ? 0 : mixR[i];
      outL[i] = commit ? l : Math.max(-1, Math.min(1, l));
      outR[i] = commit ? r : Math.max(-1, Math.min(1, r));
      if (outL[i] !== 0 || outR[i] !== 0) hasAudible = true;
    }

    if (!hasAudible) {
      throw new Error('Selected reference lanes contain no audible sound');
    }
    return this.encodeWavBlob([outL, outR], sampleRate, outFrames, commit);
  }
}
