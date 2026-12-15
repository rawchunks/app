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
  canUseNativeWasmSculpt,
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
    curveMode: number,
  ): number;
  automation_add_point_curved?(
    trackIdx: number,
    target: number,
    deviceIdx: number,
    paramId: number,
    timeSec: number,
    value: number,
    curve: number,
    curveMode: number,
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
    reversed: number,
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
    durationSec: number,
    reversed: number,
  ): number;
  sampler_clear_zones?(trackId: number, slotId: number): number;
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
    lowVel: number,
    highVel: number,
    gainDb: number,
    pan: number,
    loopMode: number,
    reversed: number,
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
  tempo_sec_to_beat?(sec: number): number;
  tempo_bpm_at_sec?(sec: number): number;
  tempo_bar_at_beat?(beat: number): number;
  tempo_bar_start_beat?(beat: number): number;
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
  vca_set_solo?(vcaIdx: number, solo: number): number;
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
const MAX_CLAP_EVENTS = 512;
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
  kind: 'on' | 'off' | 'expr' | 'param';
  midi: number;
  velocity: number;
  channel: number;
  exprId?: number;
  exprVal?: number;
  paramId?: number;
  paramVal?: number;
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
  private fnParamFlush: ((p: number, inEv: number, outEv: number) => void) | null = null;
  private fnGetLatency: ((p: number) => number) | null = null;
  private fnGetTail: ((p: number) => number) | null = null;
  private paramMetaById = new Map<number, OfflineClapParamMeta>();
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
      const flushIdx = dvPar.getUint32(paramsExtPtr + 20, true);
      const countFn = countIdx ? (this.table.get(countIdx) as (p: number) => number) : null;
      const infoFn = infoIdx ? (this.table.get(infoIdx) as (p: number, idx: number, outPtr: number) => number) : null;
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
    this.inEventsPtr = allocZeroed(this.memory, this.alloc, 12);
    this.outEventsPtr = allocZeroed(this.memory, this.alloc, 8);
    this.transportPtr = allocZeroed(this.memory, this.alloc, 104);
    this.processPtr = allocZeroed(this.memory, this.alloc, 40);
    this.valBufPtr = allocZeroed(this.memory, this.alloc, 8);

    const trampInst = new WebAssembly.Instance(getEventsTrampolineModule(), {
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
    // Port 0: Main Stereo Input
    dvSetup.setUint32(inAudioBufPtr + 0, inChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 8, 2, true);
    // Port 1: Sidechain Stereo Input
    dvSetup.setUint32(inAudioBufPtr + 24 + 0, scChanPtrs, true);
    dvSetup.setUint32(inAudioBufPtr + 24 + 8, 2, true);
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
        velocity: vel,
        channel: ch,
        paramId: 31, // STRUDEL_PARAM_REVERSE
        paramVal: mpe?.reversed ? 1.0 : 0.0,
      });
    }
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
      if (this.pluginId === SYNTH_PLUGIN_ID) {
        if (typeof mpe.wave === 'number' && Number.isFinite(mpe.wave) && mpe.wave >= 0) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: vel,
            channel: ch,
            paramId: 28, // Note Wave (0.4.1 CLAP_EVENT_PARAM_VALUE)
            paramVal: Math.max(-1, Math.min(5, Math.round(mpe.wave))),
          });
        }
        if (typeof mpe.lpfHz === 'number' && Number.isFinite(mpe.lpfHz) && mpe.lpfHz > 20 && mpe.lpfHz < 19999) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: vel,
            channel: ch,
            paramId: 29, // Note LPF (0.4.1 CLAP_EVENT_PARAM_VALUE)
            paramVal: Math.max(20, Math.min(20000, mpe.lpfHz)),
          });
        }
        if (typeof mpe.hpfHz === 'number' && Number.isFinite(mpe.hpfHz) && mpe.hpfHz > 20) {
          this.scheduledNotes.push({
            sample: startSample,
            kind: 'param',
            midi: key,
            velocity: vel,
            channel: ch,
            paramId: 30, // Note HPF (0.4.1 CLAP_EVENT_PARAM_VALUE)
            paramVal: Math.max(20, Math.min(16000, mpe.hpfHz)),
          });
        }
      }
      if (typeof mpe.slide === 'number' && Number.isFinite(mpe.slide) && Math.abs(mpe.slide - 0.5) > 0.005) {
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
    transportResolver?: {
      secToBeat?: (sec: number) => number;
      bpmAtSec?: (sec: number) => number;
      barAtBeat?: (beat: number) => number;
      barStartBeat?: (beat: number) => number;
    },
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
      const rank = (k: OfflineClapNoteEvent['kind']) =>
        k === 'off' ? 0 : k === 'param' ? 1 : k === 'on' ? 2 : 3;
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
        // CLAP_EVENT_PARAM_VALUE (type = 5, size = 48)
        this.dv.setUint32(base + 0, 48, true);
        this.dv.setUint32(base + 4, sampleOffset, true);
        this.dv.setUint16(base + 8, 0, true);
        this.dv.setUint16(base + 10, 5, true);
        this.dv.setUint32(base + 12, 0, true);
        this.dv.setUint32(base + 16, (note.paramId ?? 0) >>> 0, true);
        this.dv.setUint32(base + 20, 0, true);
        this.dv.setInt32(base + 24, -1, true);
        this.dv.setInt16(base + 28, -1, true);
        this.dv.setInt16(base + 30, -1, true);
        this.dv.setInt16(base + 32, -1, true);
        this.dv.setFloat64(base + 40, note.paramVal ?? 0, true);
        this.evRanks[evIdx] = 1;
      } else if (note.kind === 'expr') {
        // CLAP_EVENT_NOTE_EXPRESSION (type = 4, size = 40)
        this.dv.setUint32(base + 0, 40, true);
        this.dv.setUint32(base + 4, sampleOffset, true);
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

    // Populate live ClapEventTransport for tempo-synced plugins during offline bounce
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
    sampler_clear_zones: rec('sampler_clear_zones'),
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
    vca_set_solo: rec('vca_set_solo'),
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
 * Isolated 64-bit Rust/WASM Offline Bounce Renderer — renders all clips, devices, external
 * `.wclap` plugins, instruments (Keys/Drums/Sampler/Patterns), buses, sends, automation,
 * modulation routes, and Master EQ/Limiter identically to live playback without interrupting
 * real-time audio.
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

  public render(
    trackIds: string[],
    duration: number,
    commit = false,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<Blob> {
    const task = this.renderQueue.then(
      () => this.executeRender(trackIds, duration, commit, startTime, options),
      () => this.executeRender(trackIds, duration, commit, startTime, options),
    );
    this.renderQueue = task.catch((err) => {
      console.warn('[render] queued wav render failed:', err);
    });
    return task;
  }

  /**
   * Renders directly to raw stereo planar Float32Array PCM + sampleRate (zero main-thread WAV re-decode).
   */
  public renderPcm(
    trackIds: string[],
    duration: number,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<RenderedPcmResult> {
    const task = this.renderQueue.then(
      () => this.executeRenderPcm(trackIds, duration, startTime, options),
      () => this.executeRenderPcm(trackIds, duration, startTime, options),
    );
    this.renderQueue = task.catch((err) => {
      console.warn('[render] queued pcm render failed:', err);
    });
    return task;
  }

  /**
   * Concurrent isolated snapshot render (used by `dawEngine.renderBranchState` and
   * `dawEngine.renderPhaseNullDelta`). Never disturbs live transport or queues behind other snapshots.
   */
  public renderStatePcm(
    stateOverride: SessionState,
    trackIds: string[],
    duration: number,
    startTime = 0,
    options?: Omit<RenderOptions, 'stateOverride'>,
  ): Promise<RenderedPcmResult> {
    return this.executeRenderPcm(trackIds, duration, startTime, {
      ...options,
      stateOverride,
      allowSilence: options?.allowSilence ?? true,
    });
  }

  private async executeRender(
    trackIds: string[],
    duration: number,
    commit = false,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<Blob> {
    return (await this.executeRenderCore(trackIds, duration, commit, startTime, options, 'wav')) as Blob;
  }

  private async executeRenderPcm(
    trackIds: string[],
    duration: number,
    startTime = 0,
    options?: RenderOptions,
  ): Promise<RenderedPcmResult> {
    return (await this.executeRenderCore(trackIds, duration, false, startTime, options, 'pcm')) as RenderedPcmResult;
  }

  private async executeRenderCore(
    trackIds: string[],
    duration: number,
    commit: boolean,
    startTime: number,
    options: RenderOptions | undefined,
    outputMode: 'wav' | 'pcm',
  ): Promise<Blob | RenderedPcmResult> {
    const safeStart = Math.max(0, Number.isFinite(startTime) ? startTime : 0);
    if (!trackIds.length || !Number.isFinite(duration) || duration <= safeStart) {
      throw new Error('Select reference lanes with a valid duration');
    }

    const state = options?.stateOverride ?? this.ctx.session.getState();
    const dry = Boolean(options?.dry);
    const bypassFx = dry || Boolean(state.abCompareOriginal);

    const requestedTracks: DAWTrack[] = trackIds.map((id) => {
      const track = state.tracks.find((t) => t.id === id);
      if (!track) throw new Error('A reference lane is unavailable');
      return cloneTrackForRender(track);
    });

    if (commit) {
      this.onPauseTransport();
    }

    // Collect routing dependencies (outBus, sidechainSource, assigned aux tracks, feeding tracks of requested aux buses,
    // child tracks of group buses, and Master summing bus Track 0 config)
    const requestedIdSet = new Set(trackIds);
    const includeMasterClip = requestedIdSet.has('master');
    const includedIds = new Set<string>(trackIds);
    const masterTrackForRef = state.tracks.find((t) => t.id === 'master');
    if (masterTrackForRef && !includedIds.has('master')) {
      includedIds.add('master');
      requestedTracks.push(cloneTrackForRender(masterTrackForRef));
    }

    const auxTracks = this.ctx.host.getAuxTracks();
    const groupSoloState = resolveGroupSoloState(state.tracks, undefined, state.auxBuses);
    if (!bypassFx) {
      const queue = [...requestedTracks];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const bus = cur.bus;
        const deps: string[] = [];
        if (bus) {
          if (bus.outBus && bus.outBus !== 'master') deps.push(bus.outBus);
          if (bus.sidechainSource && bus.sidechainSource !== 'none') deps.push(bus.sidechainSource);
          if (bus.sendA > 1e-4 && auxTracks.auxA) deps.push(auxTracks.auxA);
          if (bus.sendB > 1e-4 && auxTracks.auxB) deps.push(auxTracks.auxB);
          if (Array.isArray(bus.sends) && state.auxBuses) {
            for (const s of bus.sends) {
              if (!s.muted && s.gain > 1e-4 && s.auxIdx >= 2) {
                const auxTargetId = state.auxBuses[s.auxIdx];
                if (auxTargetId && auxTargetId !== cur.id) deps.push(auxTargetId);
              }
            }
          }
        }
        // Include child tracks routed to a requested NON-MASTER group bus AND tracks feeding a requested Aux 3–16 bus
        if (cur.id !== 'master') {
          for (const candidate of state.tracks) {
            if (candidate.bus?.outBus === cur.id && !includedIds.has(candidate.id)) {
              deps.push(candidate.id);
            }
          }
          if (state.auxBuses) {
            for (const [idxStr, auxTargetId] of Object.entries(state.auxBuses)) {
              const auxIdx = Number(idxStr);
              if (auxTargetId !== cur.id || !Number.isFinite(auxIdx) || auxIdx < 2 || auxIdx >= 16) continue;
              const targetIdx = Math.round(auxIdx);
              for (const candidate of state.tracks) {
                if (includedIds.has(candidate.id) || candidate.id === cur.id) continue;
                const feedsAux = candidate.bus?.sends?.some(
                  (s) => !s.muted && s.gain > 1e-4 && Math.round(s.auxIdx) === targetIdx,
                );
                if (feedsAux) deps.push(candidate.id);
              }
            }
          }
        }
        for (const depId of deps) {
          if (includedIds.has(depId)) continue;
          const depTrack = state.tracks.find((t) => t.id === depId);
          if (depTrack) {
            includedIds.add(depId);
            const cloned = cloneTrackForRender(depTrack);
            requestedTracks.push(cloned);
            queue.push(cloned);
          }
        }
      }
    }

    const buffers = new Map<string, AudioBuffer>();
    if (options?.hydratedBuffers) {
      for (const [k, v] of options.hydratedBuffers.entries()) {
        buffers.set(k, v);
      }
    }
    for (const track of requestedTracks) {
      if (track.id === 'master' && !includeMasterClip) continue;
      for (const clip of track.clips) {
        const key = clip.url || `${track.id}:${clip.id}`;
        if (clip.buffer) {
          buffers.set(key, clip.buffer);
          continue;
        }
        if (buffers.has(key) || (clip.url && buffers.has(clip.url))) continue;
        if (!clip.url) continue;
        const cached = getCachedDecodedAudioBuffer(clip.url);
        if (cached) {
          buffers.set(clip.url, cached);
          continue;
        }
        buffers.set(
          clip.url,
          await getDecodedAudioBuffer(clip.url, 'high', {
            songId: (state as SessionState & { songId?: string }).songId,
          }),
        );
      }
      for (const zone of track.samplerZones ?? []) {
        const zUrl = typeof zone.url === 'string' ? zone.url.trim() : '';
        if (!zUrl || buffers.has(zUrl)) continue;
        const cached = getCachedDecodedAudioBuffer(zUrl);
        if (cached) {
          buffers.set(zUrl, cached);
          continue;
        }
        try {
          buffers.set(
            zUrl,
            await getDecodedAudioBuffer(zUrl, 'high', {
              songId: (state as SessionState & { songId?: string }).songId,
            }),
          );
        } catch (err) {
          console.warn(`[render] skipped unreachable sampler zone URL (${zUrl}):`, err);
        }
      }
    }

    const masterRefUrl = masterTrackForRef?.originalUrl ?? masterTrackForRef?.clips[0]?.url;
    let masterRefBuf = masterRefUrl ? buffers.get(masterRefUrl) : undefined;
    if (
      !masterRefBuf &&
      masterRefUrl &&
      requestedTracks.some((t) => t.activeTakeId && t.id === t.activeTakeId && !t.id.startsWith('paste-'))
    ) {
      masterRefBuf =
        getCachedDecodedAudioBuffer(masterRefUrl) ??
        (await getDecodedAudioBuffer(masterRefUrl, 'high', {
          songId: (state as SessionState & { songId?: string }).songId,
        }));
    }

    const sampleRate =
      options?.sampleRate ||
      buffers.values().next().value?.sampleRate ||
      this.ctx.host.sampleRate ||
      48000;
    const bounceDurationSec = Math.max(0.01, duration - safeStart);
    const {
      hasSolo: solo,
      directSoloIds,
      effectiveSoloIds,
      ancestorBusOfSoloIds,
      soloedExtraAuxIds,
      auxFeedIds,
    } = groupSoloState;
    const dimSolo = Boolean(state.dimSolo);
    const activeSectionEdits = state.sectionEdits.filter(
      (e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01,
    );
    let composedSectionSculpt: WaveSculptState | undefined;
    if (!bypassFx) {
      for (const edit of activeSectionEdits) {
        if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
          composedSectionSculpt = composeWaveSculpts(composedSectionSculpt, edit.sculpt);
        }
      }
    }

    const mutedMasterRanges = mergeIntervals(state.originals);
    const applyMasterBus = !commit || includeMasterClip;
    const bpm = options?.stateOverride?.bpm || this.ctx.pendingBpm || state.bpm || 120;
    const [timeSigNum, timeSigDen] = state.timeSignature ?? [4, 4];

    // Pre-scan for per-note MPE expressions (pitchBend / slide / pressure) so offline bounce
    // injects sample-accurate `event_push_note` events identically to live WASM synth playback
    const hasActiveMpeNotes = requestedTracks.some((t) => {
      const notes = t.midiNotes ?? t.pianoRollNotes;
      if (!notes?.length) return false;
      const synthDev = (t.devices ?? []).find((d) => isSynthPluginDevice(d));
      if (typeof synthDev?.params?.mpeMap === 'string' && synthDev.params.mpeMap.trim().length > 2) {
        return true;
      }
      return notes.some(
        (n) =>
          (typeof n.pitchBend === 'number' && Math.abs(n.pitchBend) > 1e-4) ||
          (typeof n.slide === 'number' && Math.abs(n.slide - 0.5) > 0.005) ||
          (typeof n.pressure === 'number' && n.pressure > 1e-4),
      );
    });

    // Offload engine.wasm + WCLAP offline bounces to dedicated `worker/bounce.ts` whenever
    // Web Workers are available (only sample-accurate per-chunk MPE `event_push_note` runs direct).
    const useWorkerBounce =
      typeof Worker !== 'undefined' &&
      typeof window !== 'undefined' &&
      !hasActiveMpeNotes;

    const tapeClips: OfflineBounceClip[] = [];
    const tapeCommands: OfflineBounceCommand[] = [];
    const tapeWclapSlots: OfflineBounceWclapSlot[] = [];
    const tapePitchBlobs: OfflineBouncePitchBlobSlot[] = [];
    const tapeReverbIrs: OfflineBounceReverbIrSlot[] = [];
    const workerClapSlotsByTrack = new Map<string, OfflineBounceWclapSlot[]>();
    const tapeTransfers: Transferable[] = [];

    // Load any needed WCLAP binaries up front before starting synchronous WASM chunk rendering
    const clapSlots = new Map<string, ClapOfflineInstance>();
    let offlineWasm: OfflineEngineWasm | null = null;
    const wasm = useWorkerBounce
      ? createOfflineTapeRecorder(tapeCommands)
      : await instantiateOfflineEngine((tId, sId, frames) => {
          const clap = clapSlots.get(`${tId}:${sId}`);
          if (!clap || !offlineWasm || frames <= 0) return 0;
          const buf = offlineWasm.memory.buffer;
          if (
            typeof offlineWasm.get_ext_param_count === 'function' &&
            typeof offlineWasm.get_ext_param_ids_ptr === 'function' &&
            typeof offlineWasm.get_ext_param_vals_ptr === 'function' &&
            typeof offlineWasm.get_ext_param_offsets_ptr === 'function'
          ) {
            const pc = offlineWasm.get_ext_param_count() >>> 0;
            if (pc > 0) {
              const limit = Math.min(pc, MAX_CLAP_EVENTS);
              const ids = new Uint32Array(buf, offlineWasm.get_ext_param_ids_ptr() >>> 0, limit);
              const vals = new Float64Array(buf, offlineWasm.get_ext_param_vals_ptr() >>> 0, limit);
              const offs = new Uint32Array(buf, offlineWasm.get_ext_param_offsets_ptr() >>> 0, limit);
              const kinds =
                typeof offlineWasm.get_ext_param_kinds_ptr === 'function'
                  ? new Uint8Array(buf, offlineWasm.get_ext_param_kinds_ptr() >>> 0, limit)
                  : null;
              for (let i = 0; i < limit; i++) {
                clap.queueParamAt(ids[i], vals[i], offs[i], kinds ? kinds[i] : 0);
              }
            }
          }
          if (
            !clap.hasScheduledNotes &&
            typeof offlineWasm.get_ext_note_count === 'function' &&
            typeof offlineWasm.get_ext_notes_ptr === 'function'
          ) {
            const nc = offlineWasm.get_ext_note_count() >>> 0;
            if (nc > 0) {
              const limit = Math.min(nc, MAX_CLAP_EVENTS);
              const notes = new Float32Array(buf, offlineWasm.get_ext_notes_ptr() >>> 0, limit * 8);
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
          const inL = new Float32Array(buf, offlineWasm.get_ext_in_left_ptr() >>> 0, frames);
          const inR = new Float32Array(buf, offlineWasm.get_ext_in_right_ptr() >>> 0, frames);
          const outL = new Float32Array(buf, offlineWasm.get_ext_out_left_ptr() >>> 0, frames);
          const outR = new Float32Array(buf, offlineWasm.get_ext_out_right_ptr() >>> 0, frames);
          const hasSc =
            typeof offlineWasm.get_ext_has_sc === 'function' &&
            typeof offlineWasm.get_ext_sc_left_ptr === 'function' &&
            typeof offlineWasm.get_ext_sc_right_ptr === 'function' &&
            offlineWasm.get_ext_has_sc() !== 0;
          const scL = hasSc
            ? new Float32Array(buf, offlineWasm.get_ext_sc_left_ptr!() >>> 0, frames)
            : null;
          const scR = hasSc
            ? new Float32Array(buf, offlineWasm.get_ext_sc_right_ptr!() >>> 0, frames)
            : null;
          const barResolver =
            typeof offlineWasm.tempo_bar_at_beat === 'function' &&
            typeof offlineWasm.tempo_bar_start_beat === 'function'
              ? {
                  secToBeat:
                    typeof offlineWasm.tempo_sec_to_beat === 'function'
                      ? (s: number) => offlineWasm!.tempo_sec_to_beat!(s)
                      : undefined,
                  bpmAtSec:
                    typeof offlineWasm.tempo_bpm_at_sec === 'function'
                      ? (s: number) => offlineWasm!.tempo_bpm_at_sec!(s)
                      : undefined,
                  barAtBeat: (b: number) => offlineWasm!.tempo_bar_at_beat!(b),
                  barStartBeat: (b: number) => offlineWasm!.tempo_bar_start_beat!(b),
                }
              : undefined;
          return clap.processBlock(inL, inR, outL, outR, frames, scL, scR, barResolver) ? 1 : 0;
        });
    offlineWasm = wasm;

    try {
      wasm.engine_init(sampleRate);
      wasm.engine_set_render_quality?.(options?.renderQualityOffline === false ? 0 : 1);
      wasm.engine_set_dim_solo?.(dimSolo ? 1 : 0);
      wasm.transport_set_bpm(bpm);
      wasm.transport_set_time_sig(Math.max(1, Math.round(timeSigNum)), Math.max(1, Math.round(timeSigDen)));
      if (Array.isArray(state.tempoMap) && state.tempoMap.length > 0) {
        wasm.tempo_clear?.();
        for (const node of state.tempoMap) {
          wasm.tempo_add_node?.(
            Math.max(0, Number(node.beat) || 0),
            Math.max(20, Math.min(360, Number(node.bpm) || bpm)),
            Number(node.curve) || 0,
          );
        }
      }
      if (Array.isArray(state.meterMap) && state.meterMap.length > 0) {
        wasm.meter_clear?.();
        for (const node of state.meterMap) {
          wasm.meter_add_node?.(
            Math.max(0, Math.round(node.bar || 0)),
            Math.max(1, Math.round(node.num || timeSigNum)),
            Math.max(1, Math.round(node.den || timeSigDen)),
          );
        }
      }
      const soloedVcaIndices = new Set<number>();
      if (Array.isArray(state.vcaGroups)) {
        for (const vca of state.vcaGroups) {
          const idx = Math.max(0, Math.min(15, Math.round(vca.index)));
          wasm.vca_set_gain?.(idx, Math.max(0, Math.min(2.0, Number.isFinite(vca.gain) ? vca.gain : 1)));
          wasm.vca_set_mute?.(idx, vca.muted ? 1 : 0);
          wasm.vca_set_solo?.(idx, vca.solo ? 1 : 0);
          if (vca.solo) soloedVcaIndices.add(idx);
        }
      }
      const hasVcaSolo = soloedVcaIndices.size > 0;
      if (
        options?.ditherBits !== undefined ||
        options?.ditherShape !== undefined ||
        (options?.maxTailSec !== undefined && options.maxTailSec > 0)
      ) {
        const shapeCode =
          options.ditherShape !== undefined ? (DITHER_SHAPE_MAP[options.ditherShape] ?? 0) : 0;
        wasm.bounce_set_dither?.(
          options.ditherBits ?? (commit ? 24 : 16),
          shapeCode,
          Math.max(0, options.maxTailSec ?? 0),
        );
      }

      // Map track string IDs -> WASM numeric IDs ('master' -> 0, others -> 1..N)
      const trackNumIds = new Map<string, number>([['master', 0]]);
      let nextTrackNum = 1;
      const getNumTrackId = (id: string): number => {
        const hit = trackNumIds.get(id);
        if (hit !== undefined) return hit;
        const assigned = nextTrackNum++;
        trackNumIds.set(id, assigned);
        wasm.track_create(assigned);
        return assigned;
      };
      for (const track of requestedTracks) {
        getNumTrackId(track.id);
      }

      if (!bypassFx) {
        let auxANum = auxTracks.auxA && trackNumIds.has(auxTracks.auxA) ? trackNumIds.get(auxTracks.auxA)! : -1;
        let auxBNum = auxTracks.auxB && trackNumIds.has(auxTracks.auxB) ? trackNumIds.get(auxTracks.auxB)! : -1;
        if (state.auxReturns) {
          if (auxANum < 0) auxANum = getNumTrackId('__aux_a__');
          if (auxBNum < 0) auxBNum = getNumTrackId('__aux_b__');
        }
        wasm.aux_assign(auxANum, auxBNum);
        if (state.auxBuses) {
          for (const [idxStr, auxTrackId] of Object.entries(state.auxBuses)) {
            const auxIdx = Number(idxStr);
            if (!Number.isFinite(auxIdx) || auxIdx < 2 || auxIdx >= 16 || !auxTrackId) continue;
            const auxNum = trackNumIds.get(auxTrackId);
            if (auxNum !== undefined) {
              wasm.aux_set_bus?.(Math.round(auxIdx), auxNum);
            }
          }
        }
      }

      let nextClipId = 1;
      let nextSlotId = 1;
      const deviceSlotMap = new Map<string, number>();
      const getSlotId = (trackId: string, deviceId: string): number => {
        const k = `${trackId}:${deviceId}`;
        const hit = deviceSlotMap.get(k);
        if (hit !== undefined) return hit;
        const assigned = nextSlotId++;
        deviceSlotMap.set(k, assigned);
        return assigned;
      };

      const uploadedClipIds = new Map<string, number>();
      const firstUploadedClipIdByTrack = new Map<string, number>();
      const uploadedClipIdByTrackClip = new Map<string, number>();
      const recordUploadedClip = (trackId: string, clipId: string, wasmClipId: number): number => {
        if (!firstUploadedClipIdByTrack.has(trackId)) {
          firstUploadedClipIdByTrack.set(trackId, wasmClipId);
        }
        uploadedClipIdByTrackClip.set(`${trackId}:${clipId}`, wasmClipId);
        return wasmClipId;
      };
      const ensureUploadedClip = (key: string, buf: AudioBuffer): number => {
        const existing = uploadedClipIds.get(key);
        if (existing !== undefined) return existing;
        const cid = nextClipId++;
        if (useWorkerBounce) {
          const left = new Float32Array(buf.getChannelData(0));
          const right =
            buf.numberOfChannels > 1 ? new Float32Array(buf.getChannelData(1)) : new Float32Array(left);
          tapeClips.push({
            clipId: cid,
            sampleRate: buf.sampleRate || 48000,
            left,
            right,
          });
          tapeTransfers.push(left.buffer, right.buffer);
        } else {
          uploadBufferToOfflineClip(wasm, cid, buf);
        }
        uploadedClipIds.set(key, cid);
        return cid;
      };

      // Lazy shelf fetch only if any active track mounts a WCLAP device not already in wclapHost
      let shelfPromise: ReturnType<typeof fetchPluginShelf> | null = null;
      const resolveWclapMeta = async (
        dev: Device,
      ): Promise<{ bytes: ArrayBuffer; category?: string } | null> => {
        const liveInst = wclapHost.getInstance(dev.id);
        if (liveInst?.manifest.wasmBytes) {
          return { bytes: liveInst.manifest.wasmBytes.slice(0), category: liveInst.manifest.category };
        }
        if (liveInst?.manifest.moduleWasmUrl) {
          return {
            bytes: await fetchPluginWasmBytes(liveInst.manifest.moduleWasmUrl),
            category: liveInst.manifest.category,
          };
        }
        if (!dev.pluginId) return null;
        if (!shelfPromise) shelfPromise = fetchPluginShelf();
        const shelf = await shelfPromise;
        const manifest = shelf.find((m) => m.id === dev.pluginId);
        if (!manifest) return null;
        if (manifest.wasmBytes) {
          return { bytes: manifest.wasmBytes.slice(0), category: manifest.category };
        }
        if (manifest.moduleWasmUrl) {
          return {
            bytes: await fetchPluginWasmBytes(manifest.moduleWasmUrl),
            category: manifest.category,
          };
        }
        return null;
      };

      const masterSculpt = bypassFx ? undefined : getTrackOwnSculpt(masterTrackForRef);
      const trackById = new Map(requestedTracks.map((t) => [t.id, t]));
      const masterExplicitMuted = Boolean(masterTrackForRef?.muted || masterTrackForRef?.mixer?.muted);
      const masterEffectiveSolo = effectiveSoloIds.has('master');
      const masterBusMuted = applyMasterBus && masterExplicitMuted && !masterEffectiveSolo;
      const hasExtraAuxSolo = !bypassFx && !commit && soloedExtraAuxIds.size > 0;

      // Single-source audibility, Group Bus Solo (bidirectional), Aux 3–16 Return Solo, DIM SOLO (-12 dB), and Master Mute evaluation
      const resolveTrackRenderMix = (
        track: DAWTrack,
      ): { audible: boolean; gainScale: number; wasmSolo: boolean } => {
        if (track.id === 'master' && !includeMasterClip) {
          return { audible: false, gainScale: 1.0, wasmSolo: false };
        }
        const explicitMuted = Boolean(track.mixer?.muted ?? track.muted) || track.mounted === false;
        const isDirectSolo = directSoloIds.has(track.id);
        const isVcaSoloed =
          hasVcaSolo &&
          typeof track.bus?.vcaIndex === 'number' &&
          soloedVcaIndices.has(Math.round(track.bus.vcaIndex));
        const isEffectiveSolo = effectiveSoloIds.has(track.id) || isVcaSoloed;
        const isExplicitlyMuted = explicitMuted && !isDirectSolo && !ancestorBusOfSoloIds.has(track.id);
        const isSoloSafe = Boolean(track.bus?.soloSafe);
        const isAuxFeed = hasExtraAuxSolo && auxFeedIds.has(track.id) && !isExplicitlyMuted && !isEffectiveSolo;
        const wasmSolo =
          (hasExtraAuxSolo || hasVcaSolo) &&
          track.id !== 'master' &&
          effectiveSoloIds.has(track.id) &&
          !isExplicitlyMuted;

        if (!requestedIdSet.has(track.id)) {
          // Routing dependency (bus / aux / sidechain / feeder / child of a soloed bus)
          if (isExplicitlyMuted) return { audible: false, gainScale: 1.0, wasmSolo: false };
          if (isAuxFeed) return { audible: true, gainScale: 1.0, wasmSolo: false };
          if (isSoloSafe) return { audible: true, gainScale: 1.0, wasmSolo };
          if (solo && !isEffectiveSolo) {
            if (!dimSolo) return { audible: false, gainScale: 1.0, wasmSolo: false };
            const ancestorDimmed = !bypassFx && hasDimmedAncestorBus(track.id, trackById, effectiveSoloIds);
            return {
              audible: true,
              gainScale: hasExtraAuxSolo || hasVcaSolo || ancestorDimmed ? 1.0 : DIM_SOLO_GAIN,
              wasmSolo: false,
            };
          }
          return { audible: true, gainScale: 1.0, wasmSolo };
        }
        if (commit) {
          return { audible: track.id === 'master' ? !explicitMuted : true, gainScale: 1.0, wasmSolo: false };
        }
        if (isExplicitlyMuted) {
          return { audible: false, gainScale: 1.0, wasmSolo: false };
        }
        if (isAuxFeed) {
          return { audible: true, gainScale: 1.0, wasmSolo: false };
        }
        if (isSoloSafe) {
          return { audible: true, gainScale: 1.0, wasmSolo };
        }
        if (solo && !isEffectiveSolo) {
          if (dimSolo) {
            const ancestorDimmed = !bypassFx && hasDimmedAncestorBus(track.id, trackById, effectiveSoloIds);
            return {
              audible: true,
              gainScale: hasExtraAuxSolo || hasVcaSolo || ancestorDimmed ? 1.0 : DIM_SOLO_GAIN,
              wasmSolo: false,
            };
          }
          return { audible: false, gainScale: 1.0, wasmSolo: false };
        }
        return { audible: true, gainScale: 1.0, wasmSolo };
      };

      const hasAudibleNonMaster = requestedTracks.some(
        (t) => t.id !== 'master' && resolveTrackRenderMix(t).audible,
      );
      interface OfflineMpeEvent {
        sample: number;
        trackNumId: number;
        midi: number;
        velocity: number;
        isOn: number;
        channel: number;
        pitchBend: number;
        slide: number;
        pressure: number;
      }
      const offlineMpeEvents: OfflineMpeEvent[] = [];
      let nextMpeChannel = 1;
      const mountedInstruments = new Map<string, Set<'synth' | 'drums' | 'sampler'>>();
      const markInstrument = (trackId: string, kind: 'synth' | 'drums' | 'sampler') => {
        let set = mountedInstruments.get(trackId);
        if (!set) {
          set = new Set();
          mountedInstruments.set(trackId, set);
        }
        set.add(kind);
      };

      let hrirBytesPromise: Promise<Uint8Array> | null = null;
      const getVerifiedHrirBytes = (): Promise<Uint8Array> => {
        if (!hrirBytesPromise) {
          hrirBytesPromise = fetchHrirBytes();
        }
        return hrirBytesPromise;
      };
      const weightBytesPromises = new Map<'amp' | 'denoise', Promise<Uint8Array>>();
      const getVerifiedWeightBytes = (assetKey: 'amp' | 'denoise'): Promise<Uint8Array> => {
        let p = weightBytesPromises.get(assetKey);
        if (!p) {
          p = fetchShelfAssetBytes(assetKey);
          weightBytesPromises.set(assetKey, p);
        }
        return p;
      };

      const trackClapInsts = new Map<string, ClapOfflineInstance[]>();
      const mountOfflineWclap = async (
        trackId: string,
        numId: number,
        slotId: number,
        dev: Device,
        insertIndex = -1,
      ): Promise<void> => {
        const meta = await resolveWclapMeta(dev);
        if (!meta) return;
        const { bytes, category } = meta;
        const hrirBytes = dev.pluginId === ORBIT_PLUGIN_ID ? await getVerifiedHrirBytes() : null;
        const weightKey = resolvePluginWeightAssetKey(dev.pluginId);
        const weightsBytes = weightKey ? await getVerifiedWeightBytes(weightKey) : null;
        const stateBase64 = dev.stateBase64 ?? wclapHost.getInstanceState(dev.id);
        const numericParams: Array<{ id: number; value: number }> = [];
        for (const [pk, pv] of Object.entries(dev.params ?? {})) {
          if (pk.length === 0) continue;
          let allDigits = true;
          for (let ci = 0; ci < pk.length; ci++) {
            const cc = pk.charCodeAt(ci);
            if (cc < 48 || cc > 57) {
              allDigits = false;
              break;
            }
          }
          if (!allDigits) continue;
          const pid = Number(pk);
          if (Number.isFinite(pid) && typeof pv === 'number' && Number.isFinite(pv)) {
            numericParams.push({ id: pid, value: pv });
          }
        }
        const wrapEncoded = encodeDeviceParams('wclap', dev.params ?? {});

        if (useWorkerBounce) {
          const wasmBytes = new Uint8Array(bytes.slice(0));
          const hrirCopy = hrirBytes ? new Uint8Array(hrirBytes) : undefined;
          const weightsCopy = weightsBytes ? new Uint8Array(weightsBytes) : undefined;
          const slot: OfflineBounceWclapSlot = {
            trackNumId: numId,
            slotId,
            ...(dev.pluginId ? { pluginId: dev.pluginId } : {}),
            ...(category ? { category } : {}),
            wasmBytes,
            ...(hrirCopy ? { hrirBytes: hrirCopy } : {}),
            ...(weightsCopy ? { weightsBytes: weightsCopy } : {}),
            ...(stateBase64 ? { stateBase64 } : {}),
            ...(numericParams.length > 0 ? { params: numericParams } : {}),
            notes: [],
          };
          tapeWclapSlots.push(slot);
          tapeTransfers.push(wasmBytes.buffer);
          if (hrirCopy) tapeTransfers.push(hrirCopy.buffer);
          if (weightsCopy) tapeTransfers.push(weightsCopy.buffer);
          const wList = workerClapSlotsByTrack.get(trackId) ?? [];
          wList.push(slot);
          workerClapSlotsByTrack.set(trackId, wList);

          wasm.device_add(numId, slotId, DEVICE_KIND_TO_RUST.wclap, insertIndex);
          wasm.device_set_bypass(numId, slotId, 0);
          wasm.device_set_param(numId, slotId, 0, wrapEncoded[0] ?? 1.0);
          wasm.device_set_param(numId, slotId, 1, wrapEncoded[1] ?? 0.0);
          wasm.device_set_param(numId, slotId, 2, 0);
          wasm.device_set_param(numId, slotId, 3, 1.0);
          wasm.device_set_param(numId, slotId, 4, dev.pluginId === SYNTH_PLUGIN_ID ? 1.0 : 0.0);
          return;
        }

        const { instance: clapMod } = await WebAssembly.instantiate(
          bytes,
          createSandboxedWasiImports(),
        );
        const clapInst = new ClapOfflineInstance(
          clapMod,
          sampleRate,
          bpm,
          timeSigNum,
          timeSigDen,
          safeStart,
        );
        if (clapInst.requiresHrir) {
          const verifiedHrir = hrirBytes ?? (await getVerifiedHrirBytes());
          if (!clapInst.loadHrirBytes(verifiedHrir)) {
            clapInst.destroy();
            throw new Error(`Failed to load binaural HRIR asset for ${dev.pluginId ?? dev.id}`);
          }
        }
        if (clapInst.requiresWeights) {
          const fallbackKey = weightKey ?? resolvePluginWeightAssetKey(clapInst.pluginId);
          const verifiedWeights =
            weightsBytes ?? (fallbackKey ? await getVerifiedWeightBytes(fallbackKey) : null);
          if (!verifiedWeights || !clapInst.loadWeightsBytes(verifiedWeights)) {
            clapInst.destroy();
            throw new Error(`Failed to load neural weights asset for ${dev.pluginId ?? dev.id}`);
          }
        }
        if (stateBase64) {
          clapInst.loadState(stateBase64);
        }
        for (const p of numericParams) {
          clapInst.queueParam(p.id, p.value);
        }
        clapInst.flushPendingParams();
        clapInst.refreshLatencyAndTail();
        clapSlots.set(`${numId}:${slotId}`, clapInst);
        const list = trackClapInsts.get(trackId) ?? [];
        list.push(clapInst);
        trackClapInsts.set(trackId, list);

        wasm.device_add(numId, slotId, DEVICE_KIND_TO_RUST.wclap, insertIndex);
        wasm.device_set_bypass(numId, slotId, 0);
        // Set ONLY canonical External wrapper params (0=mix, 1=output_db, 2=latency, 3=active, 4=accepts_strudel);
        // NEVER leak numeric CLAP param IDs ('0'..'N') into the Rust External wrapper!
        wasm.device_set_param(numId, slotId, 0, wrapEncoded[0] ?? 1.0);
        wasm.device_set_param(numId, slotId, 1, wrapEncoded[1] ?? 0.0);
        wasm.device_set_param(numId, slotId, 2, clapInst.latencySamples);
        wasm.device_set_param(numId, slotId, 3, 1.0);
        wasm.device_set_param(
          numId,
          slotId,
          4,
          (clapInst.pluginId || dev.pluginId) === SYNTH_PLUGIN_ID ? 1.0 : 0.0,
        );
        if (clapInst.tailSamples > 0) {
          wasm.external_set_tail?.(numId, slotId, clapInst.tailSamples);
        }
      };

      // 1. Configure mixer strips, clips, instruments, FX devices, WCLAPs, and spatial per track
      for (const track of requestedTracks) {
        const numId = getNumTrackId(track.id);
        const { audible, gainScale, wasmSolo } = resolveTrackRenderMix(track);
        const isMaster = track.id === 'master';

        const vol = track.mixer?.volume ?? track.volume ?? 1.0;
        const pan = Math.max(-1, Math.min(1, track.mixer?.pan ?? track.pan ?? 0));
        let makeup = 1.0;
        if (
          track.activeTakeId &&
          track.id === track.activeTakeId &&
          !track.id.startsWith('paste-') &&
          masterRefBuf &&
          track.clips[0]
        ) {
          const takeBuf = buffers.get(track.clips[0].url || `${track.id}:${track.clips[0].id}`);
          makeup = computeMakeupGain(
            takeBuf,
            masterRefBuf,
            track.clips[0].startTime,
            track.clips[0].offset,
            track.clips[0].duration,
          );
        }
        if (isMaster) {
          // Attenuate Master's own clip by -12 dB during DIM SOLO while keeping Track 0 summing bus at unity for soloed children
          makeup *= gainScale;
        }

        const bus = { ...DEFAULT_BUS, ...(track.bus ?? {}) };
        const outBusNum =
          !bypassFx && bus.outBus && bus.outBus !== 'master' && trackNumIds.has(bus.outBus)
            ? trackNumIds.get(bus.outBus)!
            : 0;
        const scNum =
          !bypassFx &&
          bus.sidechainSource &&
          bus.sidechainSource !== 'none' &&
          trackNumIds.has(bus.sidechainSource)
            ? trackNumIds.get(bus.sidechainSource)!
            : -1;

        const stripMute = isMaster
          ? masterBusMuted || !(audible || hasAudibleNonMaster)
          : !audible;
        const effectiveVol = isMaster
          ? stripMute
            ? 0
            : applyMasterBus
              ? vol
              : 1.0
          : vol * gainScale;
        const effectiveMono = !bypassFx && (bus.mono || (isMaster && Boolean(state.monoMaster)));
        const masterWidth = bypassFx ? 1.0 : effectiveMono ? 0.0 : bus.width;

        wasm.track_set_mixer(
          numId,
          effectiveVol,
          isMaster && !applyMasterBus ? 0.0 : pan,
          bypassFx || (isMaster && !applyMasterBus) ? 0 : bus.trimDb,
          bypassFx || (isMaster && !applyMasterBus) ? 0 : bus.hpfHz,
          masterWidth,
          !bypassFx && (!isMaster || applyMasterBus) && bus.polarity ? 1 : 0,
          effectiveMono ? 1 : 0,
          stripMute ? 1 : 0,
          wasmSolo ? 1 : 0,
          !bypassFx && (!isMaster || applyMasterBus) && bus.dim ? 1 : 0,
          bypassFx ? 0 : bus.sendA,
          bypassFx ? 0 : bus.sendB,
          outBusNum,
          scNum,
        );
        if (bus.soloSafe) {
          wasm.track_set_solo_safe?.(numId, 1);
        }
        if (typeof bus.vcaIndex === 'number' && bus.vcaIndex >= 0) {
          wasm.track_set_vca?.(numId, bus.vcaIndex);
        }
        if (!bypassFx && Array.isArray(bus.sends)) {
          for (const send of bus.sends) {
            wasm.track_set_send?.(
              numId,
              Math.max(0, Math.min(15, Math.round(send.auxIdx))),
              Math.max(0, Math.min(2, Number(send.gain) || 0)),
              Math.max(-1, Math.min(1, Number(send.pan) || 0)),
              send.tap ? (SEND_TAP_MAP[send.tap] ?? 2) : 2,
              send.followPan !== false ? 1 : 0,
              send.muted ? 1 : 0,
            );
          }
        }

        // Place clips if audible (for master, only when master clip was explicitly requested & unmuted)
        if (
          audible &&
          !(isMaster && (!includeMasterClip || masterBusMuted)) &&
          !(isMaster && isRangeCoveredByIntervals(mutedMasterRanges, safeStart, duration))
        ) {
          const extendClips = isMaster ? getExtendClips(state, requestedIdSet) : [];
          const masterSegs =
            isMaster && extendClips.length > 0
              ? masterArrangement(state.duration, extendClips).segments
              : null;

          const placementsToAdd: Array<{ clipId: number; placement: ClipPlacement }> = [];

          if (masterSegs && masterSegs.length > 1 && track.clips[0]) {
            const clip = track.clips[0];
            const bufKey = clip.url || `${track.id}:${clip.id}`;
            const rawBuf = buffers.get(bufKey);
            if (rawBuf) {
              const ownSculpt = bypassFx
                ? undefined
                : clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
                  ? clip.sculpt
                  : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
                    ? track.sculpt
                    : undefined;
              const clipSculpt = bypassFx ? undefined : composeWaveSculpts(ownSculpt, composedSectionSculpt);
              const isReversed = Boolean(clip.reversed);
              const hasActiveSculpt = Boolean(clipSculpt && !isIdentityWaveSculpt(clipSculpt));
              const useNativeWasmSculpt = hasActiveSculpt && canUseNativeWasmSculpt(clipSculpt);
              const rawSculptAnchors = useNativeWasmSculpt
                ? (clipSculpt!.anchors && clipSculpt!.anchors.length > 0
                    ? clipSculpt!.anchors
                    : clipSculpt!.granularAnchors) ?? []
                : [];
              const nativeSculptAnchors = rawSculptAnchors.map((a) => ({
                position: Math.max(0, Math.min(1, Number(a.position) || 0)),
                radius: Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
                gainDb: Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
                timeShift: Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
                bend: Math.max(-1, Math.min(1, Number(a.bend) || 0)),
                smash: Math.max(0, Math.min(1, Number(a.smash) || 0)),
                smooth: Math.max(0, Math.min(1, Number(a.smooth) || 0)),
                sharpen: Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
              }));
              const mergedAnchors =
                nativeSculptAnchors.length > 0
                  ? [...(clip.anchors ?? []), ...nativeSculptAnchors]
                  : clip.anchors;
              const off = resolveOffset(rawBuf.duration, clip.offset);
              const maxSpan = Math.max(0.01, rawBuf.duration - off);
              const winDur =
                clip.duration !== undefined && clip.duration > 0 ? Math.min(clip.duration, maxSpan) : maxSpan;
              const sculptedBuf =
                hasActiveSculpt && !useNativeWasmSculpt
                  ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt, undefined, undefined, {
                      offsetSec: off,
                      durationSec: winDur,
                    })
                  : rawBuf;
              const effBuf = isReversed ? reverseAudioBuffer(sculptedBuf) : sculptedBuf;
              const wasmClipId = recordUploadedClip(
                track.id,
                clip.id,
                ensureUploadedClip(
                  `${track.id}:${clip.id}:${hasActiveSculpt && !useNativeWasmSculpt ? 'sculpt' : 'raw'}:${isReversed ? 'rev' : 'fwd'}`,
                  effBuf,
                ),
              );
              for (const seg of masterSegs) {
                const effOff = isReversed
                  ? computeReversedOffset(effBuf.duration, seg.offset, seg.duration)
                  : resolveOffset(effBuf.duration, seg.offset);
                const segShiftSec = Math.max(0, seg.offset - (clip.offset || 0));
                const shiftedEnv =
                  clip.gainEnvelope && clip.gainEnvelope.length > 0
                    ? shiftGainEnvelopeForSegment(clip.gainEnvelope, segShiftSec)
                    : undefined;
                const segPlacements = subtractRegionsFromPlacement(
                  {
                    clipKey: `${wasmClipId}`,
                    clipId: clip.id,
                    startSec: seg.startTime,
                    offsetSec: effOff,
                    durationSec: seg.duration,
                    fadeInSec: clip.fadeIn ?? 0,
                    fadeOutSec: clip.fadeOut ?? 0,
                    fadeCurve: clip.fadeCurve,
                    fadeInShape: clip.fadeInShape,
                    fadeInBend: clip.fadeInBend,
                    fadeOutShape: clip.fadeOutShape,
                    fadeOutBend: clip.fadeOutBend,
                    gain: makeup,
                    gainDb: clip.gainDb,
                    pan: clip.pan,
                    warpMarkers: clip.warpMarkers,
                    anchors: mergedAnchors,
                    ...(segShiftSec > 1e-6 ? { envShiftSec: segShiftSec } : {}),
                    ...(shiftedEnv && shiftedEnv.length > 0 ? { gainEnvelope: shiftedEnv } : {}),
                    ...(clip.devices && clip.devices.length > 0 ? { devices: clip.devices } : {}),
                  },
                  mutedMasterRanges,
                );
                for (const sp of segPlacements) {
                  placementsToAdd.push({ clipId: wasmClipId, placement: sp });
                }
              }
            }
          } else {
            for (const clip of track.clips) {
              if (clip.muted) continue;
              const bufKey = clip.url || `${track.id}:${clip.id}`;
              const rawBuf = buffers.get(bufKey);
              if (!rawBuf) continue;
              const ownSculpt = bypassFx
                ? undefined
                : clip.sculpt && !isIdentityWaveSculpt(clip.sculpt)
                  ? clip.sculpt
                  : track.sculpt && !isIdentityWaveSculpt(track.sculpt)
                    ? track.sculpt
                    : undefined;
              const clipSculpt = bypassFx
                ? undefined
                : isMaster
                  ? composeWaveSculpts(ownSculpt, composedSectionSculpt)
                  : composeWaveSculpts(masterSculpt, ownSculpt);
              const isReversed = Boolean(clip.reversed);
              const hasActiveSculpt = Boolean(clipSculpt && !isIdentityWaveSculpt(clipSculpt));
              const useNativeWasmSculpt = hasActiveSculpt && canUseNativeWasmSculpt(clipSculpt);
              const rawSculptAnchors = useNativeWasmSculpt
                ? (clipSculpt!.anchors && clipSculpt!.anchors.length > 0
                    ? clipSculpt!.anchors
                    : clipSculpt!.granularAnchors) ?? []
                : [];
              const nativeSculptAnchors = rawSculptAnchors.map((a) => ({
                position: Math.max(0, Math.min(1, Number(a.position) || 0)),
                radius: Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
                gainDb: Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
                timeShift: Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
                bend: Math.max(-1, Math.min(1, Number(a.bend) || 0)),
                smash: Math.max(0, Math.min(1, Number(a.smash) || 0)),
                smooth: Math.max(0, Math.min(1, Number(a.smooth) || 0)),
                sharpen: Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
              }));
              const mergedAnchors =
                nativeSculptAnchors.length > 0
                  ? [...(clip.anchors ?? []), ...nativeSculptAnchors]
                  : clip.anchors;
              const off = resolveOffset(rawBuf.duration, clip.offset);
              const maxSpan = Math.max(0.01, rawBuf.duration - off);
              const winDur =
                clip.duration !== undefined && clip.duration > 0 ? Math.min(clip.duration, maxSpan) : maxSpan;
              const sculptedBuf =
                hasActiveSculpt && !useNativeWasmSculpt
                  ? applyWaveSculptToAudioBuffer(rawBuf, clipSculpt, undefined, undefined, {
                      offsetSec: off,
                      durationSec: winDur,
                    })
                  : rawBuf;
              const effBuf = isReversed ? reverseAudioBuffer(sculptedBuf) : sculptedBuf;
              const wasmClipId = recordUploadedClip(
                track.id,
                clip.id,
                ensureUploadedClip(
                  `${track.id}:${clip.id}:${hasActiveSculpt && !useNativeWasmSculpt ? 'sculpt' : 'raw'}:${isReversed ? 'rev' : 'fwd'}`,
                  effBuf,
                ),
              );
              const baseOff = resolveOffset(effBuf.duration, clip.offset || 0);
              const effDur = Math.max(0.01, clip.duration || Math.max(0.01, effBuf.duration - baseOff));
              const effOff = isReversed
                ? computeReversedOffset(effBuf.duration, clip.offset || 0, effDur)
                : baseOff;
              const autoXfades = computeAutoCrossfades(track.clips);
              const autoFi = autoXfades.reduce(
                (m, x) => (x.rightClipId === clip.id ? Math.max(m, x.durationSec) : m),
                0,
              );
              const autoFo = autoXfades.reduce(
                (m, x) => (x.leftClipId === clip.id ? Math.max(m, x.durationSec) : m),
                0,
              );
              const fadeInSec = (clip.fadeIn ?? 0) > 0 ? (clip.fadeIn ?? 0) : autoFi;
              const fadeOutSec = (clip.fadeOut ?? 0) > 0 ? (clip.fadeOut ?? 0) : autoFo;
              const basePl: ClipPlacement = {
                clipKey: `${wasmClipId}`,
                clipId: clip.id,
                startSec: clip.startTime || 0,
                offsetSec: effOff,
                durationSec: effDur,
                fadeInSec,
                fadeOutSec,
                fadeCurve: clip.fadeCurve ?? (autoFi > 0 || autoFo > 0 ? 'equalPower' : undefined),
                fadeInShape: clip.fadeInShape,
                fadeInBend: clip.fadeInBend,
                fadeOutShape: clip.fadeOutShape,
                fadeOutBend: clip.fadeOutBend,
                gain: makeup,
                gainDb: clip.gainDb,
                pan: clip.pan,
                warpMarkers: clip.warpMarkers,
                anchors: mergedAnchors,
                ...(clip.gainEnvelope && clip.gainEnvelope.length > 0
                  ? { gainEnvelope: shiftGainEnvelopeForSegment(clip.gainEnvelope, 0) }
                  : {}),
                ...(clip.devices && clip.devices.length > 0 ? { devices: clip.devices } : {}),
              };
              const finalPls =
                isMaster && mutedMasterRanges.length > 0
                  ? subtractRegionsFromPlacement(basePl, mutedMasterRanges)
                  : [basePl];
              for (const pl of finalPls) {
                placementsToAdd.push({ clipId: wasmClipId, placement: pl });
              }
            }
          }

          for (const { clipId, placement } of placementsToAdd) {
            const pIdx = wasm.track_add_placement(
              numId,
              clipId,
              placement.startSec,
              placement.offsetSec,
              placement.durationSec,
              placement.fadeInSec ?? 0,
              placement.fadeOutSec ?? 0,
              placement.gain ?? 1.0,
            );
            if (pIdx >= 0) {
              if (
                typeof wasm.clip_set_fades === 'function' &&
                (placement.fadeCurve !== undefined || (placement.fadeInSec ?? 0) > 0 || (placement.fadeOutSec ?? 0) > 0)
              ) {
                wasm.clip_set_fades(
                  numId,
                  pIdx >>> 0,
                  Math.max(0, Math.round((placement.fadeInSec ?? 0) * sampleRate)) >>> 0,
                  Math.max(0, Math.round((placement.fadeOutSec ?? 0) * sampleRate)) >>> 0,
                  placement.fadeCurve ? (FADE_CURVE_MAP[placement.fadeCurve] ?? 3) : 3,
                );
              }
              if (
                typeof wasm.clip_set_fade_curves === 'function' &&
                (placement.fadeInShape !== undefined ||
                  placement.fadeInBend !== undefined ||
                  placement.fadeOutShape !== undefined ||
                  placement.fadeOutBend !== undefined)
              ) {
                wasm.clip_set_fade_curves(
                  numId,
                  pIdx >>> 0,
                  placement.fadeInShape ?? 0,
                  placement.fadeInBend ?? 0,
                  placement.fadeOutShape ?? 0,
                  placement.fadeOutBend ?? 0,
                );
              }
              if (
                typeof wasm.clip_set_gain_pan === 'function' &&
                (placement.gainDb !== undefined || placement.pan !== undefined)
              ) {
                wasm.clip_set_gain_pan(numId, pIdx >>> 0, placement.gainDb ?? 0, placement.pan ?? 0);
              }
              if (
                typeof wasm.clip_clear_warp_markers === 'function' &&
                typeof wasm.clip_add_warp_marker === 'function' &&
                placement.warpMarkers &&
                placement.warpMarkers.length > 0
              ) {
                wasm.clip_clear_warp_markers(numId, pIdx >>> 0);
                for (const m of placement.warpMarkers) {
                  wasm.clip_add_warp_marker(numId, pIdx >>> 0, m.timelineSec, m.sourceSec);
                }
              }
              const srcClip = placement.clipId ? track.clips.find((c) => c.id === placement.clipId) : undefined;
              const effectiveAnchors =
                placement.anchors && placement.anchors.length > 0
                  ? placement.anchors
                  : srcClip?.anchors && srcClip.anchors.length > 0
                    ? srcClip.anchors
                    : undefined;
              if (
                typeof wasm.placement_add_anchor === 'function' &&
                effectiveAnchors &&
                effectiveAnchors.length > 0
              ) {
                for (const a of effectiveAnchors) {
                  wasm.placement_add_anchor(
                    numId,
                    pIdx >>> 0,
                    Math.max(0, Math.min(1, Number(a.position) || 0)),
                    Math.max(0.004, Math.min(0.5, Number(a.radius) || 0.02)),
                    Math.max(-24, Math.min(24, Number(a.gainDb) || 0)),
                    Math.max(-0.25, Math.min(0.25, Number(a.timeShift) || 0)),
                    Math.max(-1, Math.min(1, Number(a.bend) || 0)),
                    Math.max(0, Math.min(1, Number(a.smash) || 0)),
                    Math.max(0, Math.min(1, Number(a.smooth) || 0)),
                    Math.max(0, Math.min(1, Number(a.sharpen) || 0)),
                  );
                }
              }
              const effectiveGainEnvelope = placement.gainEnvelope ?? srcClip?.gainEnvelope;
              if (effectiveGainEnvelope && effectiveGainEnvelope.length > 0) {
                wasm.placement_gain_clear?.(numId, pIdx >>> 0);
                for (const pt of effectiveGainEnvelope) {
                  wasm.placement_gain_add_point?.(
                    numId,
                    pIdx >>> 0,
                    Math.max(0, pt.relSec),
                    Math.max(-60, Math.min(24, pt.gainDb)),
                    pt.curve ?? 0,
                  );
                }
              }
              const effectiveDevices = placement.devices ?? srcClip?.devices;
              if (!bypassFx && effectiveDevices && effectiveDevices.length > 0) {
                for (const cdev of effectiveDevices) {
                  if (!cdev.enabled || cdev.bypassed) continue;
                  const cKind = DEVICE_KIND_TO_RUST[cdev.kind];
                  if (!cKind || cdev.kind === 'wclap') continue;
                  const cSlot = getSlotId(`${track.id}:${placement.clipId ?? srcClip?.id ?? pIdx}`, cdev.id);
                  wasm.placement_fx_add?.(numId, pIdx >>> 0, cSlot, cKind);
                  const cEncoded = encodeDeviceParams(cdev.kind, cdev.params ?? {});
                  for (const [pidStr, val] of Object.entries(cEncoded)) {
                    wasm.placement_fx_set_param?.(numId, pIdx >>> 0, cSlot, Number(pidStr), val);
                  }
                }
              }
            }
          }
        }

        // Mount devices (instruments ALWAYS mount even in dry mode so instrument tracks produce audio;
        // insert FX / WCLAP / spatial only mount when !bypassFx, and Master bus FX mount whenever applyMasterBus)
        const combinedDevices =
          isMaster && !applyMasterBus
            ? []
            : fxConfigToDevices(track.id, track.fx ?? DEFAULT_FX, track.devices ?? []).map(
                migrateRetiredDevice,
              );
        for (const dev of combinedDevices) {
          const isSynthWclap = isSynthPluginDevice(dev);
          const isInst = dev.kind === 'drums' || dev.kind === 'sampler' || isSynthWclap;
          if (!isInst && bypassFx) continue;
          if (options?.bypassSpatial && isOrbitPluginDevice(dev)) continue;
          const userBypassed = !dev.enabled || Boolean(dev.bypassed);
          if (userBypassed) continue;

          const slotId = getSlotId(track.id, dev.id);
          if (dev.kind === 'wclap') {
            await mountOfflineWclap(track.id, numId, slotId, dev, isSynthWclap ? 0 : -1);
            if (isSynthWclap) {
              markInstrument(track.id, 'synth');
            }
            continue;
          }

          const kindCode = DEVICE_KIND_TO_RUST[dev.kind];
          if (!kindCode) continue;
          wasm.device_add(numId, slotId, kindCode, isInst ? 0 : -1);
          wasm.device_set_bypass(numId, slotId, 0);
          let paramsForEncode = dev.params ?? {};
          if (dev.kind === 'drums') {
            const { merged, chokeList } = expandDrumChokeParams(dev.params);
            paramsForEncode = merged;
            for (const c of chokeList) {
              wasm.engine_drum_set_choke_group?.(numId, c.voice, c.group);
            }
          }
          const encoded = encodeDeviceParams(dev.kind, paramsForEncode);
          for (const [pidStr, val] of Object.entries(encoded)) {
            wasm.device_set_param(numId, slotId, Number(pidStr), val);
          }
          if (dev.kind === 'reverb' && typeof dev.params?.irBase64 === 'string' && dev.params.irBase64.length > 0) {
            const irSamples = decodeIrFloat32Base64(dev.params.irBase64);
            const irChannels = Number(dev.params.irChannels) === 2 ? 2 : 1;
            if (irSamples.length >= irChannels) {
              tapeReverbIrs.push({ trackNumId: numId, slotId, channels: irChannels, samples: irSamples });
              if (useWorkerBounce) tapeTransfers.push(irSamples.buffer);
            }
          }
          if (isInst) {
            markInstrument(track.id, dev.kind as 'drums' | 'sampler');
          }
        }

        // Load persisted Pitch-Blobs into mounted Pitch device (or auto-mount Pitch device if blobs exist)
        if (!bypassFx) {
          const clipBlobs: PitchBlob[] = [];
          for (const clip of track.clips) {
            if (Array.isArray(clip.pitchBlobs) && clip.pitchBlobs.length > 0) {
              for (const b of clip.pitchBlobs) clipBlobs.push(b);
            }
          }
          const trackBlobs = clipBlobs.length > 0 ? clipBlobs : (track.pitchBlobs ?? []);
          if (trackBlobs.length > 0) {
            const activePitch = combinedDevices.find(
              (d) => d.kind === 'pitch' && d.enabled && !d.bypassed,
            );
            let pitchSlotId: number;
            if (activePitch) {
              pitchSlotId = getSlotId(track.id, activePitch.id);
              wasm.device_set_param(numId, pitchSlotId, 14, 1);
            } else {
              pitchSlotId = getSlotId(track.id, '__pitch_blobs__');
              wasm.device_add(numId, pitchSlotId, DEVICE_KIND_TO_RUST.pitch, -1);
              wasm.device_set_bypass(numId, pitchSlotId, 0);
              wasm.device_set_param(numId, pitchSlotId, 5, 1.0);
              wasm.device_set_param(numId, pitchSlotId, 14, 1);
            }
            tapePitchBlobs.push({
              trackNumId: numId,
              slotId: pitchSlotId,
              blobs: trackBlobs,
            });
          }
        }

        // Single canonical 3D Spatializer via `space.wasm` + verified `hrir.bin`
        // (skipped if the track already mounts an active user `Orbit` plugin device).
        const hasUserOrbit = combinedDevices.some(
          (d) => isOrbitPluginDevice(d) && d.enabled && !d.bypassed,
        );
        const activeSpatial = track.spatial?.enabled
          ? track.spatial
          : track.fx?.spatial?.enabled
            ? { ...DEFAULT_SPATIAL, ...track.fx.spatial }
            : null;
        if (!bypassFx && !options?.bypassSpatial && activeSpatial?.enabled && !hasUserOrbit) {
          const spSlotId = getSlotId(track.id, '__spatial__');
          const orbitParams = spatialToOrbitParams(activeSpatial);
          const kfs = activeSpatial.orbitKeyframes ?? [];
          let orbStateBase64: string | undefined;
          if (kfs.length > 0) {
            const orbChunk = encodeOrb1Chunk(
              kfs.map((k) => ({
                timeSec: k.time,
                azimuthDeg: k.azimuth,
                elevationDeg: k.elevation,
                distance: k.distance,
              })),
            );
            orbStateBase64 = bytesToBase64(encodeRcstState(orbitParams, [orbChunk]));
          }
          await mountOfflineWclap(track.id, numId, spSlotId, {
            id: '__spatial__',
            kind: 'wclap',
            pluginId: ORBIT_PLUGIN_ID,
            name: 'Orbit',
            enabled: true,
            params: orbitParams,
            ...(orbStateBase64 ? { stateBase64: orbStateBase64 } : {}),
          });
        }

        // Schedule instruments (Keys/PianoRoll, Drums/Sequencer, Strudel, Sampler)
        if (audible) {
          const renderHorizon = Math.max(duration, state.duration || duration);
          const instMounted = mountedInstruments.get(track.id);

          // Sampler zones (supports 64-zone samplerZones with velocity layers, reverse, RR & loopMode)
          const allSamplerDevs = (track.devices ?? []).filter((d) => d.kind === 'sampler');
          const activeSamplerDev = allSamplerDevs.find((d) => d.enabled && !d.bypassed);
          const hasExplicitDisabledSampler = allSamplerDevs.length > 0 && !activeSamplerDev;
          if (!track.frozen && !hasExplicitDisabledSampler && track.samplerZones && track.samplerZones.length > 0) {
            if (!instMounted?.has('sampler')) {
              const smSlot = getSlotId(track.id, '__inst_sampler__');
              wasm.device_add(numId, smSlot, DEVICE_KIND_TO_RUST.sampler, 0);
              markInstrument(track.id, 'sampler');
            }
            const smSlotId = getSlotId(track.id, activeSamplerDev?.id ?? '__inst_sampler__');
            wasm.sampler_clear_zones?.(numId, smSlotId);
            const firstClip = track.clips[0];
            const defaultCid =
              (firstClip ? uploadedClipIdByTrackClip.get(`${track.id}:${firstClip.id}`) : undefined) ??
              firstUploadedClipIdByTrack.get(track.id);
            track.samplerZones.slice(0, 64).forEach((z, zIdx) => {
              const loopNum =
                z.loopMode === 'pingpong' ? 2 : z.loopMode === 'forward' || z.loopMode === true ? 1 : 0;
              const lowVel = Math.max(0, Math.min(1, Number.isFinite(z.lowVel) ? z.lowVel! : 0));
              const highVel = Math.max(lowVel, Math.min(1, Number.isFinite(z.highVel) ? z.highVel! : 1));
              if (typeof wasm.sampler_set_zone === 'function') {
                wasm.sampler_set_zone(
                  numId,
                  smSlotId,
                  zIdx,
                  z.startSample >>> 0,
                  z.endSample >>> 0,
                  z.rootNote >>> 0,
                  z.lowKey >>> 0,
                  z.highKey >>> 0,
                  lowVel,
                  highVel,
                  z.gainDb ?? 0,
                  z.pan ?? 0,
                  loopNum,
                  z.reversed ? 1 : 0,
                );
              }
              // NEVER reuse live dspHost numeric clipIds offline; resolve strictly via string clipKey/url -> offline clipId
              const zWithKey = z as typeof z & { clipKey?: string };
              const strKey =
                typeof zWithKey.clipKey === 'string' && zWithKey.clipKey.trim().length > 0
                  ? zWithKey.clipKey.trim()
                  : typeof z.clipId === 'string' && (z.clipId as string).trim().length > 0
                    ? (z.clipId as string).trim()
                    : undefined;
              let resolvedCid: number | undefined = strKey
                ? uploadedClipIdByTrackClip.get(strKey) ??
                  uploadedClipIdByTrackClip.get(`${track.id}:${strKey}`) ??
                  uploadedClipIds.get(strKey)
                : undefined;
              if (resolvedCid === undefined && typeof z.url === 'string' && z.url.trim().length > 0) {
                const zUrl = z.url.trim();
                const matchingClip = track.clips.find((c) => c.url === zUrl);
                if (matchingClip) {
                  resolvedCid = uploadedClipIdByTrackClip.get(`${track.id}:${matchingClip.id}`);
                }
                if (resolvedCid === undefined) {
                  const zoneBuf = buffers.get(zUrl);
                  if (zoneBuf) {
                    resolvedCid = recordUploadedClip(
                      track.id,
                      `__zone_${zIdx}`,
                      ensureUploadedClip(`sampler-zone:${zUrl}`, zoneBuf),
                    );
                  }
                }
              }
              const cid = resolvedCid ?? defaultCid;
              if (cid !== undefined && typeof wasm.sampler_set_zone_clip === 'function') {
                wasm.sampler_set_zone_clip(numId, smSlotId, zIdx, cid >>> 0);
              }
              if (
                typeof wasm.sampler_set_zone_rr === 'function' &&
                ((z.rrGroup ?? 0) > 0 || (z.rrIndex ?? 0) > 0)
              ) {
                wasm.sampler_set_zone_rr(
                  numId,
                  smSlotId,
                  zIdx,
                  Math.max(0, Math.min(16, Math.round(z.rrGroup ?? 0))),
                  Math.max(0, Math.min(255, Math.round(z.rrIndex ?? 0))),
                );
              }
            });
          } else if (!track.frozen && !hasExplicitDisabledSampler && instMounted?.has('sampler')) {
            const firstClip = track.clips[0];
            const cid =
              (firstClip ? uploadedClipIdByTrackClip.get(`${track.id}:${firstClip.id}`) : undefined) ??
              firstUploadedClipIdByTrack.get(track.id);
            if (cid !== undefined) {
              wasm.sampler_add_zone(numId, cid, 0, 127, 60, 0, 1, 0, 0, 0, 0, 0);
            }
          }

          // Piano roll / Keys notes (skip live synths when track is frozen into PCM clip)
          if (
            !track.frozen &&
            (track.type === 'pianoroll' ||
              track.instrumentKind === 'keys' ||
              instMounted?.has('sampler') ||
              (Boolean(track.activeVersionId) && (track.midiNotes !== undefined || track.pianoRollNotes !== undefined)))
          ) {
            const notes = buildPianoNotes(track, bpm, renderHorizon);
            if (notes.length > 0) {
              let noteClaps = (trackClapInsts.get(track.id) ?? []).filter((c) => c.hasNotePorts);
              let instClaps = noteClaps.filter((c) => c.isInstrument || isInstrumentPlugin(c.pluginId));
              let workerClaps = workerClapSlotsByTrack.get(track.id) ?? [];
              let workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
              const hasDrums = Boolean(
                instMounted?.has('drums') ||
                  track.type === 'sequencer' ||
                  track.instrumentKind === 'drums',
              );
              if (
                !instMounted?.has('synth') &&
                !instMounted?.has('sampler') &&
                !hasDrums &&
                instClaps.length === 0 &&
                workerInstClaps.length === 0
              ) {
                const sSlot = getSlotId(track.id, '__inst_synth__');
                const firstWave = notes.find((n) => n.wave !== undefined)?.wave;
                await mountOfflineWclap(
                  track.id,
                  numId,
                  sSlot,
                  {
                    ...createSynthDevice(firstWave !== undefined ? String(firstWave) : undefined),
                    id: '__inst_synth__',
                  },
                  0,
                );
                markInstrument(track.id, 'synth');
                noteClaps = (trackClapInsts.get(track.id) ?? []).filter((c) => c.hasNotePorts);
                instClaps = noteClaps.filter((c) => c.isInstrument || isInstrumentPlugin(c.pluginId));
                workerClaps = workerClapSlotsByTrack.get(track.id) ?? [];
                workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
              }
              const workerNoteTargets = workerClaps.filter(
                (s) => isInstrumentPlugin(s.pluginId, s.category) || s.pluginId === VOCODER_PLUGIN_ID || !s.pluginId,
              );
              for (const n of notes) {
                const bend =
                  typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend) ? n.pitchBend : 0;
                const slide =
                  typeof n.slide === 'number' && Number.isFinite(n.slide) ? n.slide : 0.5;
                const pressure =
                  typeof n.pressure === 'number' && Number.isFinite(n.pressure) ? n.pressure : 0;
                const hasMpe =
                  Math.abs(bend) > 1e-4 || Math.abs(slide - 0.5) > 0.005 || pressure > 1e-4;
                const mpeChannel = hasMpe ? ((nextMpeChannel++ - 1) % 15) + 1 : 0;
                const waveCode = encodeSynthWave(n.wave);

                const explicitLpfHz = n.slide === undefined ? n.lpfHz : undefined;

                for (const nc of noteClaps) {
                  nc.scheduleNote(
                    n.startSec ?? 0,
                    n.durationSec ?? 0.25,
                    n.midi,
                    n.velocity,
                    mpeChannel,
                    hasMpe || waveCode >= 0 || explicitLpfHz !== undefined || n.hpfHz !== undefined || n.pan !== undefined || n.gain !== undefined || n.reversed
                      ? {
                          ...(hasMpe ? { pitchBend: bend, slide, pressure } : {}),
                          ...(waveCode >= 0 ? { wave: waveCode } : {}),
                          ...(explicitLpfHz !== undefined ? { lpfHz: explicitLpfHz } : {}),
                          ...(n.hpfHz !== undefined ? { hpfHz: n.hpfHz } : {}),
                          ...(n.pan !== undefined ? { pan: n.pan } : {}),
                          ...(n.gain !== undefined ? { gain: n.gain } : {}),
                          ...(n.reversed ? { reversed: true } : {}),
                        }
                      : undefined,
                  );
                }
                for (const wc of workerNoteTargets) {
                  wc.notes?.push({
                    startSec: n.startSec ?? 0,
                    durationSec: n.durationSec ?? 0.25,
                    midi: n.midi,
                    velocity: n.velocity,
                    channel: mpeChannel,
                    ...(hasMpe ? { pitchBend: bend, slide, pressure } : {}),
                    ...(waveCode >= 0 ? { wave: waveCode } : {}),
                    ...(explicitLpfHz !== undefined ? { lpfHz: explicitLpfHz } : {}),
                    ...(n.hpfHz !== undefined ? { hpfHz: n.hpfHz } : {}),
                    ...(n.pan !== undefined ? { pan: n.pan } : {}),
                    ...(n.gain !== undefined ? { gain: n.gain } : {}),
                    ...(n.reversed ? { reversed: true } : {}),
                  });
                }

                if (hasMpe && !useWorkerBounce && typeof wasm.event_push_note === 'function') {
                  const noteStartSec = n.startSec ?? 0;
                  const noteEndSec = noteStartSec + Math.max(0.02, n.durationSec ?? 0.25);
                  if (noteEndSec > safeStart && noteStartSec < duration) {
                    const startSample = Math.max(0, Math.round((noteStartSec - safeStart) * sampleRate));
                    const endSample = Math.max(
                      startSample + 1,
                      Math.round((noteEndSec - safeStart) * sampleRate),
                    );
                    offlineMpeEvents.push({
                      sample: startSample,
                      trackNumId: numId,
                      midi: Math.max(0, Math.min(127, Math.round(n.midi))),
                      velocity: Math.max(0.01, Math.min(1, n.velocity ?? 0.8)),
                      isOn: 1,
                      channel: mpeChannel,
                      pitchBend: bend,
                      slide,
                      pressure,
                    });
                    offlineMpeEvents.push({
                      sample: endSample,
                      trackNumId: numId,
                      midi: Math.max(0, Math.min(127, Math.round(n.midi))),
                      velocity: 0,
                      isOn: 0,
                      channel: mpeChannel,
                      pitchBend: 0,
                      slide: 0.5,
                      pressure: 0,
                    });
                  }
                } else {
                  const shiftedMidi =
                    Math.abs(bend) > 1e-4
                      ? Math.max(0, Math.min(127, Math.round(n.midi + bend)))
                      : n.midi;
                  wasm.track_add_note(
                    numId,
                    n.startSec ?? 0,
                    n.durationSec ?? 0.25,
                    shiftedMidi,
                    n.velocity,
                    waveCode,
                    n.lpfHz ?? 0,
                    n.hpfHz ?? 0,
                    n.pan ?? 0,
                    n.gain ?? 1,
                    n.reversed ? 1 : 0,
                  );
                }
              }
            }
          }

          // Drum sequencer hits (skip live drums when track is frozen into PCM clip)
          if (
            !track.frozen &&
            (track.type === 'sequencer' ||
              track.instrumentKind === 'drums' ||
              (Boolean(track.activeVersionId) && (track.drumPattern !== undefined || track.sequencerVoices !== undefined)))
          ) {
            const hits = buildSequencerHits(track, bpm, renderHorizon);
            if (hits.length > 0) {
              if (!mountedInstruments.get(track.id)?.has('drums')) {
                const dSlot = getSlotId(track.id, '__inst_drums__');
                wasm.device_add(numId, dSlot, DEVICE_KIND_TO_RUST.drums, 0);
                markInstrument(track.id, 'drums');
              }
              const chokeGroups = resolveDrumChokeGroups(track);
              for (let v = 0; v < chokeGroups.length; v++) {
                wasm.engine_drum_set_choke_group?.(numId, v, chokeGroups[v]);
              }
              for (const h of hits) {
                wasm.track_add_drum(
                  numId,
                  h.startSec ?? 0,
                  encodeDrumVoice(h.voice),
                  h.velocity,
                  h.pan ?? 0,
                  h.tuneSemi ?? 0,
                  h.decayScale ?? 1,
                  h.durationSec ?? 0,
                  h.reversed ? 1 : 0,
                );
              }
            }
          }

          // Strudel / Pattern Code events (skip live pattern synthesis when track is frozen into PCM clip)
          const patternCode = track.patternCode ?? track.strudelCode ?? '';
          if (
            !track.frozen &&
            (track.type === 'strudel' || track.instrumentKind === 'pattern' || Boolean(patternCode.trim()))
          ) {
            const { synthNotes, drumHits } = buildStrudelEvents(patternCode, bpm, renderHorizon, {
              timeSignature: state.timeSignature,
              meterMap: state.meterMap,
              tempoMap: state.tempoMap,
            });
            if (synthNotes.length > 0) {
              let noteClaps = (trackClapInsts.get(track.id) ?? []).filter((c) => c.hasNotePorts);
              let instClaps = noteClaps.filter((c) => c.isInstrument || isInstrumentPlugin(c.pluginId));
              let workerClaps = workerClapSlotsByTrack.get(track.id) ?? [];
              let workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
              if (!mountedInstruments.get(track.id)?.has('synth') && instClaps.length === 0 && workerInstClaps.length === 0) {
                const sSlot = getSlotId(track.id, '__inst_synth__');
                const firstWave = synthNotes.find((n) => n.wave !== undefined)?.wave;
                await mountOfflineWclap(
                  track.id,
                  numId,
                  sSlot,
                  {
                    ...createSynthDevice(firstWave !== undefined ? String(firstWave) : undefined),
                    id: '__inst_synth__',
                  },
                  0,
                );
                markInstrument(track.id, 'synth');
                noteClaps = (trackClapInsts.get(track.id) ?? []).filter((c) => c.hasNotePorts);
                instClaps = noteClaps.filter((c) => c.isInstrument || isInstrumentPlugin(c.pluginId));
                workerClaps = workerClapSlotsByTrack.get(track.id) ?? [];
                workerInstClaps = workerClaps.filter((s) => isInstrumentPlugin(s.pluginId, s.category));
              }
              const workerNoteTargets = workerClaps.filter(
                (s) => isInstrumentPlugin(s.pluginId, s.category) || s.pluginId === VOCODER_PLUGIN_ID || !s.pluginId,
              );
              for (const n of synthNotes) {
                const waveCode = encodeSynthWave(n.wave);
                const overrides = {
                  ...(typeof n.pitchBend === 'number' && Math.abs(n.pitchBend) > 1e-4
                    ? { pitchBend: n.pitchBend }
                    : {}),
                  ...(waveCode >= 0 ? { wave: waveCode } : {}),
                  ...(n.lpfHz !== undefined ? { lpfHz: n.lpfHz } : {}),
                  ...(n.hpfHz !== undefined ? { hpfHz: n.hpfHz } : {}),
                  ...(n.pan !== undefined ? { pan: n.pan } : {}),
                  ...(n.gain !== undefined ? { gain: n.gain } : {}),
                  ...(n.reversed ? { reversed: true } : {}),
                };
                for (const nc of noteClaps) {
                  nc.scheduleNote(n.startSec ?? 0, n.durationSec ?? 0.25, n.midi, n.velocity, 0, overrides);
                }
                for (const wc of workerNoteTargets) {
                  wc.notes?.push({
                    startSec: n.startSec ?? 0,
                    durationSec: n.durationSec ?? 0.25,
                    midi: n.midi,
                    velocity: n.velocity,
                    ...overrides,
                  });
                }
                wasm.track_add_note(
                  numId,
                  n.startSec ?? 0,
                  n.durationSec ?? 0.25,
                  n.midi,
                  n.velocity,
                  waveCode,
                  n.lpfHz ?? 0,
                  n.hpfHz ?? 0,
                  n.pan ?? 0,
                  n.gain ?? 1,
                  n.reversed ? 1 : 0,
                );
              }
            }
            if (drumHits.length > 0) {
              if (!mountedInstruments.get(track.id)?.has('drums')) {
                const dSlot = getSlotId(track.id, '__inst_drums__');
                const drumIdx = mountedInstruments.get(track.id)?.has('synth') ? 1 : 0;
                wasm.device_add(numId, dSlot, DEVICE_KIND_TO_RUST.drums, drumIdx);
                markInstrument(track.id, 'drums');
              }
              for (const h of drumHits) {
                wasm.track_add_drum(
                  numId,
                  h.startSec ?? 0,
                  encodeDrumVoice(h.voice),
                  h.velocity,
                  h.pan ?? 0,
                  h.tuneSemi ?? 0,
                  h.decayScale ?? 1,
                  h.durationSec ?? 0,
                  h.reversed ? 1 : 0,
                );
              }
            }
          }
        }
      }

      // Ensure Track 0 Master summing bus honors `monoMaster` even when `state.tracks` omits a `'master'` entry
      if (!requestedTracks.some((t) => t.id === 'master')) {
        const effectiveMono = !bypassFx && Boolean(state.monoMaster);
        const stripMute = !hasAudibleNonMaster;
        wasm.track_set_mixer(
          0,
          stripMute ? 0 : 1.0,
          0,
          0,
          0,
          effectiveMono ? 0.0 : 1.0,
          0,
          effectiveMono ? 1 : 0,
          stripMute ? 1 : 0,
          0,
          0,
          0,
          0,
          0,
          -1,
        );
      }

      // 1b. Configure Aux A & Aux B Return channels (`state.auxReturns`) when rendering wet
      if (!bypassFx && state.auxReturns) {
        const mountAuxReturn = async (auxTrackId: string, ch: typeof state.auxReturns.a) => {
          const auxNumId = trackNumIds.get(auxTrackId);
          if (auxNumId === undefined) return;
          const gainLinear = Math.pow(10, Math.max(-60, Math.min(12, ch.gainDb)) / 20);
          wasm.track_set_mixer(
            auxNumId,
            gainLinear,
            Math.max(-1, Math.min(1, ch.pan)),
            0,
            0,
            1.0,
            0,
            0,
            ch.mute ? 1 : 0,
            ch.solo ? 1 : 0,
            0,
            0,
            0,
            0,
            -1,
          );
          if (ch.soloSafe) {
            wasm.track_set_solo_safe?.(auxNumId, 1);
          }
          for (const rawDev of ch.devices ?? []) {
            const dev = migrateRetiredDevice(rawDev);
            if (!dev.enabled || dev.bypassed) continue;
            const slotId = getSlotId(auxTrackId, dev.id);
            if (dev.kind === 'wclap') {
              await mountOfflineWclap(auxTrackId, auxNumId, slotId, dev);
              continue;
            }
            const kindCode = DEVICE_KIND_TO_RUST[dev.kind];
            if (!kindCode) continue;
            wasm.device_add(auxNumId, slotId, kindCode, -1);
            wasm.device_set_bypass(auxNumId, slotId, 0);
            const encoded = encodeDeviceParams(dev.kind, dev.params ?? {});
            for (const [pidStr, val] of Object.entries(encoded)) {
              wasm.device_set_param(auxNumId, slotId, Number(pidStr), val);
            }
            if (dev.kind === 'reverb' && typeof dev.params?.irBase64 === 'string' && dev.params.irBase64.length > 0) {
              const irSamples = decodeIrFloat32Base64(dev.params.irBase64);
              const irChannels = Number(dev.params.irChannels) === 2 ? 2 : 1;
              if (irSamples.length >= irChannels) {
                tapeReverbIrs.push({ trackNumId: auxNumId, slotId, channels: irChannels, samples: irSamples });
                if (useWorkerBounce) tapeTransfers.push(irSamples.buffer);
              }
            }
          }
        };
        await mountAuxReturn('__aux_a__', state.auxReturns.a);
        await mountAuxReturn('__aux_b__', state.auxReturns.b);
      }

      // 2. Single-source master chain: `master.devices` mounted in step 1 is the sole truth for Master EQ & Master Limiter.

      // 3. Apply ModRoutes when rendering wet
      if (!bypassFx && Array.isArray(state.modRoutes)) {
        for (const route of state.modRoutes) {
          const targetTrack = trackById.get(route.targetTrackId);
          if (!targetTrack) continue;
          const targetDev = (targetTrack.devices ?? []).find((d) => d.id === route.targetDeviceId);
          if (!targetDev || !targetDev.enabled || targetDev.bypassed) continue;
          const targetParamId = resolveDeviceParamId(targetDev.kind, route.targetParam);
          if (targetParamId === null) continue;
          const targetNumId = trackNumIds.get(route.targetTrackId);
          const targetSlotId = deviceSlotMap.get(`${route.targetTrackId}:${targetDev.id}`);
          if (targetNumId === undefined || targetSlotId === undefined) continue;

          const existingMod =
            route.sourceTrackId === route.targetTrackId
              ? (targetTrack.devices ?? []).find(
                  (d) => d.id === route.sourceId && d.kind === 'modulator' && d.enabled && !d.bypassed,
                )
              : undefined;

          if (existingMod) {
            const srcSlot = deviceSlotMap.get(`${route.targetTrackId}:${existingMod.id}`);
            if (srcSlot !== undefined) {
              wasm.device_set_param(targetNumId, srcSlot, 8, targetSlotId);
              wasm.device_set_param(targetNumId, srcSlot, 9, targetParamId);
              wasm.device_set_param(targetNumId, srcSlot, 10, route.depth);
            }
          } else {
            const modSlot = getSlotId(route.targetTrackId, `__mod_route_${route.id}__`);
            wasm.device_add(targetNumId, modSlot, DEVICE_KIND_TO_RUST.modulator, 0);
            wasm.device_set_param(targetNumId, modSlot, 0, 1.5);
            wasm.device_set_param(targetNumId, modSlot, 1, 1.0);
            wasm.device_set_param(targetNumId, modSlot, 2, 1.0);
            wasm.device_set_param(targetNumId, modSlot, 3, route.sourceId.toLowerCase().includes('env') ? 5 : 0);
            wasm.device_set_param(targetNumId, modSlot, 4, MOD_MODE_MAP.param);
            wasm.device_set_param(targetNumId, modSlot, 8, targetSlotId);
            wasm.device_set_param(targetNumId, modSlot, 9, targetParamId);
            wasm.device_set_param(targetNumId, modSlot, 10, route.depth);
          }
        }
      }

      // 3b. Apply Global DAW-Wide Modulation Matrix (macros, LFO/Env/S&H sources, and routes) when rendering wet
      if (
        !bypassFx &&
        ((Array.isArray(state.globalModRoutes) && state.globalModRoutes.length > 0) ||
          (Array.isArray(state.modSources) && state.modSources.length > 0) ||
          (Array.isArray(state.modMacros) && state.modMacros.length > 0))
      ) {
        wasm.mod_clear?.();
        if (Array.isArray(state.modMacros)) {
          for (let i = 0; i < Math.min(4, state.modMacros.length); i++) {
            wasm.mod_set_macro?.(i, Math.max(0, Math.min(1, Number(state.modMacros[i]) || 0)));
          }
        }
        if (Array.isArray(state.modSources)) {
          for (const src of state.modSources) {
            if (src.kind === 'macro') {
              wasm.mod_set_macro?.(
                Math.max(0, Math.min(7, Math.round(src.id))),
                Math.max(0, Math.min(1, Number(src.p0) || 0)),
              );
            } else {
              const kindCode = MOD_SOURCE_KIND_MAP[src.kind as keyof typeof MOD_SOURCE_KIND_MAP] ?? 0;
              wasm.mod_set_source?.(
                Math.max(0, Math.min(31, Math.round(src.id))),
                kindCode,
                Number(src.p0) || 0,
                Number(src.p1) || 0,
                Number(src.p2) || 0,
                Number(src.p3) || 0,
              );
            }
          }
        }
        if (Array.isArray(state.globalModRoutes)) {
          for (const route of state.globalModRoutes) {
            const targetTrack = trackById.get(route.targetTrackId);
            const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === route.targetDeviceId);
            const targetNumId = trackNumIds.get(route.targetTrackId);
            const targetSlotId = deviceSlotMap.get(`${route.targetTrackId}:${route.targetDeviceId}`);
            if (targetNumId === undefined || targetSlotId === undefined) continue;
            const targetParamId =
              typeof route.targetParam === 'number'
                ? route.targetParam
                : resolveDeviceParamId(route.deviceKind ?? targetDev?.kind ?? 'eq', route.targetParam);
            if (targetParamId === null) continue;
            wasm.mod_add_route?.(
              Math.max(0, Math.min(31, Math.round(route.srcId))),
              targetNumId,
              targetSlotId,
              targetParamId,
              Number(route.depth) || 0,
              route.bipolar ? 1 : 0,
            );
          }
        }
      }

      // 4. Apply automation lanes (Quad/Step/Smoothstep Curves + DeviceParam target) + section edit volume automation
      if (!dry) {
        let hasMasterVolAuto = false;
        const resolveAutoCurveMode = (mode?: string): number =>
          mode === 'step' ? 1 : mode === 'smoothstep' ? 2 : 0;
        const addAutoPoint = (
          tid: number,
          tgt: number,
          slotId: number,
          paramId: number,
          tSec: number,
          val: number,
          curve: number,
          curveMode = 0,
        ) => {
          if (typeof wasm.automation_add_point_curved === 'function') {
            wasm.automation_add_point_curved(tid, tgt, slotId, paramId, tSec, val, curve, curveMode);
          } else {
            wasm.automation_add_point(tid, tgt, slotId, paramId, tSec, val, curve, curveMode);
          }
        };
        for (const lane of state.automationLanes ?? []) {
          if (!lane.points.length) continue;
          const numId = trackNumIds.get(lane.trackId);
          if (numId === undefined) continue;

          if (lane.param.startsWith('spatial:')) {
            const pKey = lane.param.slice('spatial:'.length);
            const paramId = SPATIAL_PARAM_TO_ORBIT_ID[pKey];
            if (paramId === undefined) continue;
            const targetTrack = trackById.get(lane.trackId);
            const userOrbit = (targetTrack?.devices ?? []).find(
              (d) => isOrbitPluginDevice(d) && d.enabled && !d.bypassed,
            );
            const slotId =
              (userOrbit ? deviceSlotMap.get(`${lane.trackId}:${userOrbit.id}`) : undefined) ??
              deviceSlotMap.get(`${lane.trackId}:__spatial__`);
            if (slotId === undefined) continue;
            const trim = lane.trimOffset || 0;
            for (const pt of lane.points) {
              addAutoPoint(
                numId,
                8,
                slotId,
                paramId,
                pt.time,
                scaleDeviceAutomationPoint('spatial', pKey, pt.value, trim),
                pt.curve ?? 0,
                resolveAutoCurveMode(pt.curveMode),
              );
            }
            continue;
          }

          const isDeviceTarget = Boolean(lane.deviceId && lane.paramKey) || lane.param.startsWith('device:');
          if (isDeviceTarget) {
            let devId = lane.deviceId ?? '';
            let pKey = lane.paramKey ?? '';
            if (!devId || !pKey) {
              const parts = lane.param.split(':');
              if (parts.length >= 3 && parts[0] === 'device') {
                devId = parts[1];
                pKey = parts.slice(2).join(':');
              }
            }
            const targetTrack = trackById.get(lane.trackId);
            const targetDev = (targetTrack?.devices ?? []).find((d) => d.id === devId);
            const slotId = deviceSlotMap.get(`${lane.trackId}:${devId}`);
            if (!targetDev || slotId === undefined) continue;
            const paramId =
              resolveDeviceParamId(targetDev.kind, pKey) ??
              (targetDev.kind === 'wclap' && Number.isFinite(Number(pKey)) ? Number(pKey) : null);
            if (paramId === null) continue;
            const trim = lane.trimOffset || 0;
            const autoTargetCode = targetDev.kind === 'wclap' ? 8 : 7;
            for (const pt of lane.points) {
              addAutoPoint(
                numId,
                autoTargetCode,
                slotId,
                paramId,
                pt.time,
                scaleDeviceAutomationPoint(targetDev.kind, pKey, pt.value, trim),
                pt.curve ?? 0,
                resolveAutoCurveMode(pt.curveMode),
              );
            }
            continue;
          }

          const targetKey = lane.param.toLowerCase();
          const targetCode = AUTO_TARGET_TO_RUST[targetKey];
          if (targetCode === undefined) continue;
          if (lane.trackId === 'master' && targetCode === 0) {
            if (masterBusMuted) continue;
            hasMasterVolAuto = true;
          }
          for (const pt of lane.points) {
            addAutoPoint(
              numId,
              targetCode,
              0,
              0,
              pt.time,
              scaleAutomationPoint(lane.param, pt.value, lane.trimOffset || 0),
              pt.curve ?? 0,
              resolveAutoCurveMode(pt.curveMode),
            );
          }
        }

        if (includeMasterClip && !masterBusMuted && activeSectionEdits.length > 0 && !hasMasterVolAuto) {
          const sortedEdits = [...activeSectionEdits].sort((a, b) => a.region.start - b.region.start);
          const unityNorm = volumeToAutomationNorm(1.0);
          wasm.automation_add_point(0, 0, 0, 0, 0, scaleAutomationPoint('volume', unityNorm), 0, 0);
          for (const edit of sortedEdits) {
            const editVol = scaleAutomationPoint('volume', volumeToAutomationNorm(edit.volume ?? 1.0));
            const unityVol = scaleAutomationPoint('volume', unityNorm);
            wasm.automation_add_point(0, 0, 0, 0, Math.max(0, edit.region.start - 0.01), unityVol, 0, 0);
            wasm.automation_add_point(0, 0, 0, 0, edit.region.start, editVol, 0, 0);
            wasm.automation_add_point(0, 0, 0, 0, Math.max(edit.region.start, edit.region.end - 0.01), editVol, 0, 0);
            wasm.automation_add_point(0, 0, 0, 0, edit.region.end, unityVol, 0, 0);
          }
        }
      }

      // 5. Execute offline WASM (+ WCLAP) bounce off the main thread in `worker/bounce.ts` when possible
      const targetFormat: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 =
        options?.format !== undefined ? options.format : commit || outputMode === 'pcm' ? 2 : 0;
      const mimeByFormat: Record<number, string> = {
        0: 'audio/wav',
        1: 'audio/wav',
        2: 'audio/wav',
        3: 'audio/flac',
        4: 'audio/flac',
        5: 'audio/mpeg',
        6: 'audio/mpeg',
        7: 'audio/wav',
      };
      if (useWorkerBounce) {
        const res = await callBounceWorker<
          Extract<BounceWorkerResponse, { ok: true; kind: 'renderOffline' }>
        >(
          {
            kind: 'renderOffline',
            sampleRate,
            startSec: safeStart,
            durationSec: bounceDurationSec,
            format: targetFormat,
            clips: tapeClips,
            commands: tapeCommands,
            ...(tapeWclapSlots.length > 0 ? { wclapSlots: tapeWclapSlots } : {}),
            ...(tapePitchBlobs.length > 0 ? { pitchBlobs: tapePitchBlobs } : {}),
            ...(tapeReverbIrs.length > 0 ? { reverbIrs: tapeReverbIrs } : {}),
            bpm,
            timeSigNum,
            timeSigDen,
            honorMasterMute: true,
            renderQuality: options?.renderQualityOffline === false ? 'live' : 'offline',
            ...(options?.ditherBits !== undefined ? { ditherBits: options.ditherBits } : {}),
            ...(options?.ditherShape !== undefined ? { ditherShape: options.ditherShape } : {}),
            ...(options?.maxTailSec !== undefined ? { maxTailSec: options.maxTailSec } : {}),
            ...(outputMode === 'pcm' ? { returnPcm: true } : {}),
            ...(options?.allowSilence ? { allowSilent: true } : {}),
          },
          tapeTransfers,
        );
        if (outputMode === 'pcm') {
          if (res.left && res.right) {
            return {
              channels: [res.left, res.right],
              sampleRate: res.sampleRate || sampleRate,
            };
          }
          if (res.wavBytes && res.wavBytes.byteLength >= 44) {
            const ab = res.wavBytes.buffer.slice(
              res.wavBytes.byteOffset,
              res.wavBytes.byteOffset + res.wavBytes.byteLength,
            ) as ArrayBuffer;
            const parsed = parseWav(ab, { strict: false });
            if (parsed && parsed.totalFrames > 0) {
              const left = new Float32Array(parsed.totalFrames);
              const right = new Float32Array(parsed.totalFrames);
              const hasStereo = parsed.channels >= 2;
              for (let i = 0; i < parsed.totalFrames; i++) {
                left[i] = parsed.readSample(i, 0);
                right[i] = hasStereo ? parsed.readSample(i, 1) : left[i];
              }
              return { channels: [left, right], sampleRate: parsed.sampleRate || sampleRate };
            }
          }
          const emptyFrames = Math.max(1, Math.round(sampleRate * bounceDurationSec));
          return {
            channels: [new Float32Array(emptyFrames), new Float32Array(emptyFrames)],
            sampleRate,
          };
        }
        return new Blob([res.wavBytes.buffer as ArrayBuffer], {
          type: mimeByFormat[targetFormat] ?? 'audio/wav',
        });
      }

      // Direct engine.wasm chunked bounce (headless tests, external WCLAP plugins, or sample-accurate MPE)
      if (
        tapePitchBlobs.length > 0 &&
        typeof wasm.blobs_set_list === 'function' &&
        typeof wasm.wasm_alloc === 'function' &&
        typeof wasm.wasm_free === 'function'
      ) {
        for (const entry of tapePitchBlobs) {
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
      if (
        tapeReverbIrs.length > 0 &&
        typeof wasm.reverb_load_ir === 'function' &&
        typeof wasm.wasm_alloc === 'function' &&
        typeof wasm.wasm_free === 'function'
      ) {
        for (const entry of tapeReverbIrs) {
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
      if (offlineMpeEvents.length > 0) {
        offlineMpeEvents.sort((a, b) => a.sample - b.sample || a.isOn - b.isOn);
      }
      let mpeCursor = 0;
      const totalFrames = (
        typeof wasm.bounce_begin_opts === 'function'
          ? wasm.bounce_begin_opts(safeStart, bounceDurationSec, 1)
          : wasm.bounce_begin(safeStart, bounceDurationSec)
      ) >>> 0;
      const maxTailSec = Math.max(0, Math.min(30, Number(options?.maxTailSec ?? 0) || 0));
      const maxCapFrames = totalFrames + Math.ceil((maxTailSec + 1) * sampleRate);
      const CHUNK_FRAMES = 4096;
      let rendered = 0;
      let chunksSinceYield = 0;
      while (
        typeof wasm.bounce_is_active === 'function'
          ? wasm.bounce_is_active() !== 0 && rendered < maxCapFrames
          : rendered < totalFrames
      ) {
        const chunkLen =
          rendered < totalFrames ? Math.min(CHUNK_FRAMES, totalFrames - rendered) : CHUNK_FRAMES;
        if (offlineMpeEvents.length > 0 && typeof wasm.event_push_note === 'function') {
          const chunkEnd = rendered + chunkLen;
          while (mpeCursor < offlineMpeEvents.length && offlineMpeEvents[mpeCursor].sample < chunkEnd) {
            const ev = offlineMpeEvents[mpeCursor++];
            const offset = Math.max(0, Math.min(chunkLen - 1, ev.sample - rendered));
            wasm.event_push_note(
              ev.trackNumId >>> 0,
              ev.midi >>> 0,
              ev.velocity,
              ev.isOn >>> 0,
              offset >>> 0,
              ev.channel >>> 0,
              ev.pitchBend,
              ev.slide,
              ev.pressure,
            );
          }
        }
        const next = wasm.bounce_chunk(chunkLen) >>> 0;
        if (next <= rendered) break;
        rendered = next;
        chunksSinceYield += 1;
        if (chunksSinceYield >= 4) {
          chunksSinceYield = 0;
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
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
      if (!hasAudible && !options?.allowSilence) {
        throw new Error('Selected reference lanes contain no audible sound');
      }

      if (outputMode === 'pcm') {
        return {
          channels: [pcmL.slice(), pcmR.slice()],
          sampleRate,
        };
      }

      // Encode directly inside engine.wasm (0=WAV16, 1=WAV24, 2=WAV32f, 3=FLAC16, 4=FLAC24, 5=MP3-192, 6=MP3-320, 7=ADM-BWF)
      const wavLen = wasm.bounce_finish(targetFormat) >>> 0;
      if (wavLen === 0) {
        throw new Error('Offline audio bounce produced empty output');
      }
      const wavBytes = new Uint8Array(wavLen);
      wavBytes.set(new Uint8Array(wasm.memory.buffer, wasm.bounce_get_ptr() >>> 0, wavLen));
      return new Blob([wavBytes.buffer], { type: mimeByFormat[targetFormat] ?? 'audio/wav' });
    } finally {
      for (const clap of clapSlots.values()) {
        clap.destroy();
      }
      clapSlots.clear();
      if (!useWorkerBounce) {
        wasm.bounce_clear();
      }
    }
  }
}
