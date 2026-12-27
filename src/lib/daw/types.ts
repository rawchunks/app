import type { Stem } from '../schema';
import {
  DEFAULT_WAVE_SCULPT,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  type GranularPeakAnchor,
  type GranularTool,
  type SculptNode,
  type WaveSculptMode,
  type WaveSculptState,
} from '../audio/sculpt';

export {
  DEFAULT_WAVE_SCULPT,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  type GranularPeakAnchor,
  type GranularTool,
  type SculptNode,
  type WaveSculptMode,
  type WaveSculptState,
};

export interface StemRefreshTask {
  taskId: string;
  task?: string;
  stemType?: string;
  status?: string;
  userAddress?: string;
  stems?: any[];
}

export type TrackType = 'stem' | 'sample' | 'sequencer' | 'pianoroll' | 'strudel' | 'aux' | 'bus';

export type FadeCurve = 'linear' | 'equalPower' | 'exp' | 'log';
export type WarpMode =
  | 'off'
  | 'repitch'
  | 'transient'
  | 'polyphonic'
  | 'solo'
  | 'elastic'
  | 'sliced'
  | 'spectral'
  | 'granular';

/**
 * Maps client `WarpMode` (or numeric placement code) to `@rawchunks/dsp` placement `warp_mode`:
 * `0=Off/Repitch`, `1=Transient` (sliced/beats), `2=Polyphonic` (elastic/complex/granular), `3=Solo` (spectral/vocal).
 */
export function encodeWarpMode(mode?: WarpMode | number | null): 0 | 1 | 2 | 3 {
  if (typeof mode === 'number' && Number.isFinite(mode)) {
    const n = Math.round(mode);
    if (n <= 0) return 0;
    if (n === 1) return 1;
    if (n >= 3) return 3;
    return 2;
  }
  if (!mode) return 0;
  switch (mode) {
    case 'off':
    case 'repitch':
      return 0;
    case 'transient':
    case 'sliced':
      return 1;
    case 'solo':
    case 'spectral':
      return 3;
    case 'polyphonic':
    case 'elastic':
    case 'granular':
    default:
      return 2;
  }
}

export function resolveClipWarpMode(
  clip?: Pick<DAWClip, 'warpMode' | 'warpMarkers'> | null,
): 0 | 1 | 2 | 3 {
  if (!clip) return 0;
  if (clip.warpMode !== undefined) return encodeWarpMode(clip.warpMode);
  if (clip.warpMarkers && clip.warpMarkers.length > 0) return 2;
  return 0;
}
export type TrackMonitorMode = 'off' | 'in' | 'auto';
export type AutoMode = 'read' | 'touch' | 'latch' | 'write';
export type InstrumentKind = 'keys' | 'drums' | 'sampler' | 'pattern' | 'wclap';
export type SpectralTool = 'box' | 'brush' | 'lasso' | 'comb' | 'heal';
export type CountInBars = 0 | 1 | 2;
export type AuxReturnId = 'a' | 'b';
export type SamplerLoopMode = 'off' | 'forward' | 'pingpong';

export interface WarpMarker {
  id: string;
  sourceSec: number;
  timelineSec: number;
}

export interface ClipAnchor {
  position: number;
  radius: number;
  gainDb?: number;
  timeShift?: number;
  bend?: number;
  smash?: number;
  smooth?: number;
  sharpen?: number;
}

export interface CompRange {
  start: number;
  end: number;
}

export interface TakeLane {
  id: string;
  name: string;
  clipIds: string[];
  compRanges: CompRange[];
  sourceUrl?: string;
  sourceClips?: Array<Omit<DAWClip, 'buffer'>>;
}

export interface SamplerZone {
  id?: string;
  name?: string;
  url?: string;
  clipId?: number;
  startSample: number;
  endSample: number;
  rootNote: number;
  lowKey: number;
  highKey: number;
  lowVel?: number;
  highVel?: number;
  gainDb: number;
  pan: number;
  loopMode: SamplerLoopMode | boolean;
  reversed?: boolean;
  rrGroup?: number;
  rrIndex?: number;
  chokeGroup?: number;
  sliceOp?: number;
  stemMask?: number;
}

export interface PitchParams {
  semitones: number;
  cents: number;
  formant: number;
  stretch: number;
  scaleLock?: boolean;
  rootNote?: number;
  scaleMask?: number;
  retuneSpeed?: number;
  formantPreserve?: number;
  humanize?: number;
}

export interface ReverbParams {
  decay: number;
  predelayMs: number;
  damping: number;
  size: number;
  width: number;
  wet: number;
  shimmer: number;
  irName?: string;
  irBase64?: string;
  irChannels?: number;
  irSampleRate?: number;
}

export interface MidiDeviceInfo {
  id: string;
  name: string;
}

export interface MidiLearnTarget {
  trackId: string;
  deviceId: string;
  paramKey: string;
}

export interface MidiMapping {
  cc: number;
  channel: number;
  trackId: string;
  deviceId: string;
  paramKey: string;
  min: number;
  max: number;
}

export interface ClipGainPoint {
  relSec: number;
  gainDb: number;
  curve?: number;
}

export interface Marker {
  id: string;
  timeSec: number;
  label: string;
  color?: string;
  custom?: boolean;
}

export interface TempoNode {
  beat: number;
  bpm: number;
  curve?: number;
}

export interface MeterNode {
  bar: number;
  num: number;
  den: number;
}

export interface SendSlot {
  auxIdx: number;
  gain: number;
  pan?: number;
  tap?: 'pre-fx' | 'pre-fader' | 'post-fader';
  followPan?: boolean;
  muted?: boolean;
}

export interface VcaStrip {
  index: number;
  name: string;
  gain: number;
  muted: boolean;
  solo: boolean;
  color?: string;
}

export type MonitorCheckMode = 'stereo' | 'mono' | 'sides' | 'phone' | 'small' | 'sub';

export interface ControlRoomCalBand {
  band: number;
  freq: number;
  gainDb: number;
  q: number;
}

export interface ControlRoomState {
  refClipId: number;
  refActive: boolean;
  refGainDb: number;
  checkMode: MonitorCheckMode;
  crossfeed: number;
  dim: boolean;
  dimDb: number;
  monitorLevelDb: number;
  refDelta: boolean;
  talkbackDim: boolean;
  muted: boolean;
  calId?: string;
  calBands?: ControlRoomCalBand[];
  refLabel?: string;
  refLufsNote?: string;
}

export function createDefaultControlRoomState(): ControlRoomState {
  return {
    refClipId: -1,
    refActive: false,
    refGainDb: 0,
    checkMode: 'stereo',
    crossfeed: 0,
    dim: false,
    dimDb: -12,
    monitorLevelDb: 0,
    refDelta: false,
    talkbackDim: false,
    muted: false,
    calId: 'flat',
    calBands: [
      { band: 0, freq: 80, gainDb: 0, q: 0.7 },
      { band: 1, freq: 2500, gainDb: 0, q: 1.0 },
      { band: 2, freq: 10000, gainDb: 0, q: 0.8 },
    ],
    refLabel: '',
    refLufsNote: '',
  };
}

export interface PitchBlob {
  id: number;
  startSec: number;
  endSec: number;
  origMidi: number;
  targetMidi: number;
  driftAmt: number;
  vibScale: number;
  formantSt: number;
  gainDb: number;
  timeShiftS: number;
  unpitched: boolean;
}

export interface ReviewComment {
  id: string;
  timeSec: number;
  trackId?: string | null;
  author: string;
  text: string;
  resolved?: boolean;
  createdAt: number;
}

export interface EditGroup {
  id: string;
  name: string;
  trackIds: string[];
  phaseLocked: boolean;
  color?: string;
}

export interface GlobalModSource {
  id: number;
  kind: 'lfo' | 'env' | 'snh' | 'macro' | 'mpe' | 'sidechain' | 'chaos' | 'physics' | 'gesture';
  p0: number;
  p1: number;
  p2: number;
  p3: number;
}

export interface GlobalModRoute {
  id?: string;
  srcId: number;
  targetTrackId: string;
  targetDeviceId: string;
  targetParam: string | number;
  depth: number;
  bipolar?: boolean;
  curve?: number;
  deviceName?: string;
  deviceKind?: DeviceKind;
}

export interface ClipCasManifest {
  hash: string;
  totalBytes: number;
  contentType: string;
  chunkSize: number;
  chunkHashes: string[];
}

export interface DAWClip {
  id: string;
  name: string;
  url: string;
  opfsKey?: string;
  cas?: ClipCasManifest;
  startTime: number;
  duration: number;
  origin?: number;
  offset: number;
  peaks?: number[];
  buffer?: AudioBuffer;
  fadeIn?: number;
  fadeOut?: number;
  fadeCurve?: FadeCurve;
  fadeInShape?: number;
  fadeInBend?: number;
  fadeOutShape?: number;
  fadeOutBend?: number;
  gainDb?: number;
  pan?: number;
  gainEnvelope?: ClipGainPoint[];
  devices?: Device[];
  reversed?: boolean;
  warpMode?: WarpMode;
  warpMarkers?: WarpMarker[];
  anchors?: ClipAnchor[];
  pitchBlobs?: PitchBlob[];
  takeLaneId?: string;
  muted?: boolean;
  sculpt?: WaveSculptState;
}

export type AudioClip = DAWClip;

export interface ClipboardSegment {
  sourceTrackId: string;
  duration: number;
  clips: Array<Omit<DAWClip, 'buffer'>>;
}

export interface SilenceGap {
  start: number;
  end: number;
}

export interface SequencerVoice {
  name: string;
  steps: boolean[];
  velocity: number[];
  muted: boolean;
  volume?: number;
  voiceId?: number;
  chokeGroup?: number;
  rate?: 'half' | 'trip' | '1x' | '2x' | 0.5 | 0.75 | 1 | 2;
  stepOffsetsMs?: number[];
  probability?: number[];
  ratchet?: number[];
  stepLength?: number;
  patternLogic?: 'none' | 'or' | 'and' | 'xor';
  pLocks?: Record<number, Record<string, number>>;
}

export interface PianoRollNote {
  id: string;
  pitch: string;
  midi: number;
  startTime: number;
  duration: number;
  velocity: number;
  pitchBend?: number;
  slide?: number;
  pressure?: number;
  mod?: number;
  accent?: boolean;
  glide?: boolean;
}

export interface DSPFxConfig {
  eq: {
    enabled: boolean;
    low: number;
    mid: number;
    high: number;
  };
  compressor: {
    enabled: boolean;
    threshold: number;
    ratio: number;
    attack: number;
    release: number;
  };
  reverb: {
    enabled: boolean;
    decay: number;
    wet: number;
  };
  delay: {
    enabled: boolean;
    delayTime: number;
    feedback: number;
    wet: number;
  };
  distortion: {
    enabled: boolean;
    drive: number;
    wet: number;
  };
  chorus: {
    enabled: boolean;
    rate: number;
    depth: number;
    wet: number;
  };
  filter: {
    enabled: boolean;
    cutoff: number;
    resonance: number;
    type: 'lowpass' | 'highpass' | 'bandpass';
  };
  spatial: {
    enabled: boolean;
    azimuth: number;
    elevation: number;
    distance: number;
  };
}

export interface SectionEditRegion {
  id: string;
  region: { start: number; end: number };
  volume: number;
  pan: number;
  fx: DSPFxConfig;
  sculpt?: WaveSculptState;
}

export interface SynthTrackVersion {
  id: string;
  versionNumber: number;
  number: number;
  createdAt: string;
  sequencerVoices?: SequencerVoice[];
  pianoRollNotes?: PianoRollNote[];
  strudelCode?: string;
}

export type DeviceKind =
  | 'sculpt'
  | 'eq'
  | 'comp'
  | 'limiter'
  | 'reverb'
  | 'delay'
  | 'saturator'
  | 'pitch'
  | 'modulator'
  | 'drums'
  | 'sampler'
  | 'filter'
  | 'clipper'
  | 'wclap'
  | 'exciter';

export const ORBIT_PLUGIN_ID = 'space.rawchunks.space' as const;
export const SYNTH_PLUGIN_ID = 'space.rawchunks.synth' as const;
export const AMP_PLUGIN_ID = 'space.rawchunks.amp' as const;
export const DENOISE_PLUGIN_ID = 'space.rawchunks.denoise' as const;
export const SCULPTOR_PLUGIN_ID = 'space.rawchunks.sculptor' as const;
export const MTRANS_PLUGIN_ID = 'space.rawchunks.mtrans' as const;
export const VOCODER_PLUGIN_ID = 'space.rawchunks.vocoder' as const;
export const SPLIT_PLUGIN_ID = 'space.rawchunks.split' as const;
export const FORMANT_PLUGIN_ID = 'space.rawchunks.formant' as const;
export const REPAIR_PLUGIN_ID = 'space.rawchunks.repair' as const;
export const PLATE_PLUGIN_ID = 'space.rawchunks.plate' as const;
export const CONV_PLUGIN_ID = 'space.rawchunks.conv' as const;
export const GATE_PLUGIN_ID = 'space.rawchunks.gate' as const;
export const GRANULE_PLUGIN_ID = 'space.rawchunks.granule' as const;
export const MIDIFX_PLUGIN_ID = 'space.rawchunks.midifx' as const;
export const SHIFT_PLUGIN_ID = 'space.rawchunks.shift' as const;
export const GLITCH_PLUGIN_ID = 'space.rawchunks.glitch' as const;
export const MODAL_PLUGIN_ID = 'space.rawchunks.modal' as const;
export const SWARM_PLUGIN_ID = 'space.rawchunks.swarm' as const;

export function isInstrumentPlugin(pluginId?: string | null, category?: string | null): boolean {
  if (category === 'instrument') return true;
  if (pluginId === SYNTH_PLUGIN_ID || pluginId === SWARM_PLUGIN_ID) return true;
  return false;
}

const SYNTH_WAVE_CODE_MAP: Readonly<Record<string, number>> = {
  sine: 0,
  sin: 0,
  triangle: 1,
  tri: 1,
  saw: 2,
  sawtooth: 2,
  square: 3,
  sq: 3,
  pulse: 3,
  rhodes: 4,
  epiano: 4,
  supersaw: 5,
};

export function encodeSynthWave(wave?: string | number | null): number {
  if (typeof wave === 'number' && Number.isFinite(wave)) {
    const rounded = Math.round(wave);
    return rounded >= 0 && rounded <= 5 ? rounded : -1;
  }
  if (typeof wave !== 'string') return -1;
  const key = wave.trim().toLowerCase();
  return key in SYNTH_WAVE_CODE_MAP ? SYNTH_WAVE_CODE_MAP[key] : -1;
}

export type DeviceType = DeviceKind;

export interface Device {
  id: string;
  kind: DeviceKind;
  name: string;
  enabled: boolean;
  bypassed?: boolean;
  preset?: string;
  pluginId?: string;
  stateBase64?: string;
  source?: string;
  params: Record<string, number | string | boolean>;
}

export interface Bus {
  trimDb: number;
  hpfHz: number;
  width: number;
  polarity: boolean;
  mono: boolean;
  sendA: number;
  sendB: number;
  outBus: string;
  sidechainSource: string | null;
  dim: boolean;
  soloSafe?: boolean;
  vcaIndex?: number | null;
  sends?: SendSlot[];
}

export interface OrbitKeyframe {
  time: number;
  azimuth: number;
  elevation: number;
  distance: number;
}

export interface Spatial {
  enabled: boolean;
  azimuth: number;
  elevation: number;
  distance: number;
  roomSize: number;
  roomPreset: string;
  spread: number;
  mode: 'binaural' | 'hoa' | 'stereo' | 'object';
  binaural: boolean;
  hoaOrder?: 1 | 2 | 3;
  objectMode?: boolean;
  interp?: 'linear' | 'bezier';
  orbitHz?: number;
  orbitKeyframes: OrbitKeyframe[];
}

export interface AutomationPoint {
  id: string;
  time: number;
  value: number;
  curve?: number;
  curveMode?: 'quad' | 'step' | 'smoothstep';
}

export interface AutomationLane {
  id: string;
  trackId: string;
  param: string;
  deviceId?: string;
  paramKey?: string;
  mode: AutoMode;
  visible: boolean;
  trimOffset: number;
  trimDb?: number;
  points: AutomationPoint[];
}

export interface AuxReturnChannel {
  gainDb: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  soloSafe?: boolean;
  devices: Device[];
}

export interface AuxReturns {
  a: AuxReturnChannel;
  b: AuxReturnChannel;
}

export interface ModRoute {
  id: string;
  sourceTrackId: string;
  sourceId: string;
  targetTrackId: string;
  targetDeviceId: string;
  targetParam: string;
  depth: number;
  bipolar?: boolean;
}

export interface EqBand {
  id: string;
  label: string;
  type: 'lowshelf' | 'peaking' | 'highshelf' | 'highpass' | 'lowpass' | 'notch' | 'bandpass' | 'tilt';
  freq: number;
  gainDb: number;
  q: number;
  enabled: boolean;
  mode?: 'stereo' | 'mid' | 'side' | 'left' | 'right';
  dynamic?: number;
  dynThreshold?: number;
  dynSidechain?: boolean;
}

export type WorkbenchTab = 'master' | 'eq' | 'bus' | 'fx' | 'instruments' | 'stage' | 'history';
export type RightTab = 'create' | 'lyrics' | 'assistant';
export type TypingTarget = 'keys' | 'drums' | null;
export type SpectralMode = 'wave' | 'spec' | 'blend';
export type StageTool = 'select' | 'sculpt' | 'split' | 'warp' | 'slip';

export type WordFxPreset = 'delayThrow' | 'hallTail' | 'deess' | 'formant' | 'gainNudge';

export interface WordFxThrow {
  id: string;
  word: string;
  startSec: number;
  endSec: number;
  trackId: string;
  clipId?: string;
  preset: WordFxPreset;
  intensity?: number;
  tailBeats?: number;
  createdAt?: number;
}

export interface MaskingCollision {
  bandIndex: number;
  centerHz: number;
  targetTrackId: string;
  maskerTrackId: string;
  maskerTrackName?: string;
  targetDb: number;
  maskerDb: number;
  overlapDb: number;
  severity: number;
  suggestedCutDb: number;
  suggestedQ: number;
}

export interface MaskingOverlay {
  targetTrackId: string;
  maskerTrackIds: string[];
  collisions: MaskingCollision[];
  updatedAt: number;
}

/** Exact 32-band Glasberg & Moore (1990) ERB center frequencies (20 Hz..20 kHz) matching `engine.wasm`. */
export const ERB_CENTER_HZ: readonly number[] = (() => {
  const fMin = 20;
  const fMax = 20000;
  const erbMin = 21.4 * Math.log10(4.37e-3 * fMin + 1);
  const erbMax = 21.4 * Math.log10(4.37e-3 * fMax + 1);
  const out: number[] = [];
  for (let b = 0; b < 32; b++) {
    const eMid = erbMin + (erbMax - erbMin) * ((b + 0.5) / 32);
    out.push(Math.round((Math.pow(10, eMid / 21.4) - 1) / 4.37e-3));
  }
  return out;
})();

export interface ScoreSection {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
  color?: string;
}

export interface ScoreChord {
  chord: string;
  startSec: number;
  endSec: number;
  confidence?: number;
}

export interface ScoreBeat {
  timeSec: number;
  bar: number;
  beat: number;
  downbeat?: boolean;
}

export interface ScoreWord {
  text: string;
  startSec: number;
  endSec: number;
  confidence?: number;
}

export interface SongScore {
  songId: string;
  bpm: number;
  key: string;
  timeSignature: [number, number];
  durationSec: number;
  sections: ScoreSection[];
  chords: ScoreChord[];
  beats: ScoreBeat[];
  words: ScoreWord[];
}

export interface TrackTelemetry {
  left: number;
  right: number;
  peakDb: number;
  rmsDb: number;
  grDb: number;
}

export interface Telemetry {
  playheadSec: number;
  playing: boolean;
  sampleRate: number;
  leftPeak: number;
  rightPeak: number;
  leftRms: number;
  rightRms: number;
  gainReductionDb: number;
  lufsMomentary: number;
  lufsShortTerm: number;
  lufsIntegrated: number;
  lra: number;
  truePeakLeft: number;
  truePeakRight: number;
  truePeakMax: number;
  phase: number;
  correlation?: number;
  xyPairs?: Float32Array;
  scopeLeft?: Float32Array;
  scopeRight?: Float32Array;
  scopeOffset?: number;
  pdcSamples: number;
  pdcMs: number;
  cpuLoad: number;
  fftBins: Float32Array;
  trackMeters: Record<string, TrackTelemetry>;
  timestamp: number;
}

export interface Freeze {
  opfsKey?: string;
  clips: Array<Omit<DAWClip, 'buffer'>>;
  devices: Device[];
  fx?: DSPFxConfig;
  spatial?: Spatial;
  sculpt?: WaveSculptState;
}

export interface Revision {
  clips: Array<Omit<DAWClip, 'buffer'>>;
  devices: Device[];
  sculpt?: WaveSculptState;
  pianoRollNotes?: PianoRollNote[];
  sequencerVoices?: SequencerVoice[];
  strudelCode?: string;
}

export interface Revisions {
  active: 'Main' | 'Alt';
  main: Revision;
  alt?: Revision;
}

export interface DAWTrack {
  id: string;
  stemId?: string;
  name: string;
  layerName?: string;
  stemType?: string;
  type: TrackType;
  kind?: 'bus';
  frozen?: Freeze;
  revisions?: Revisions;
  color: string;
  volume: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  mixer?: { volume: number; pan: number; muted: boolean; solo: boolean };
  fx: DSPFxConfig;
  devices?: Device[];
  bus?: Bus;
  spatial?: Spatial;
  automationLanes?: AutomationLane[];
  modRoutes?: ModRoute[];
  armed?: boolean;
  recordArmed?: boolean;
  monitor?: TrackMonitorMode;
  inputChannel?: 'stereo' | 'left' | 'right';
  takeLanes?: TakeLane[];
  takeLanesExpanded?: boolean;
  autoMode?: AutoMode;
  instrumentKind?: InstrumentKind;
  midiNotes?: PianoRollNote[];
  drumPattern?: SequencerVoice[];
  samplerZones?: SamplerZone[];
  patternCode?: string;
  sculpt?: WaveSculptState;
  pitchBlobs?: PitchBlob[];
  clips: DAWClip[];
  sequencerVoices?: SequencerVoice[];
  pianoRollNotes?: PianoRollNote[];
  strudelCode?: string;
  versions?: SynthTrackVersion[];
  activeVersionId?: string;
  mounted?: boolean;
  isWip?: boolean;
  activeTakeId?: string;
  hasOriginalStem?: boolean;
  originalUrl?: string;
  activeVersionTakeId?: string | null;
}

export interface Take {
  id: string;
  song_id: string;
  stem_id?: string | null;
  take_number: number;
  model: string;
  task: string;
  prompt?: string | null;
  lyrics?: string | null;
  editing_start?: number | null;
  editing_end?: number | null;
  url: string;
  is_active: boolean;
  created_at: string;
  provenance?: {
    taskId?: string;
    target?: string;
    layerName?: string;
    region?: { start: number; end: number } | null;
    regions?: { start: number; end: number }[];
    audioOffset?: number;
    outputDuration?: number | null;
    sourceTakeId?: string | null;
    targetStemId?: string | null;
    mergedInto?: string;
    parameters?: Record<string, any>;
  };
}

export interface Commit {
  id: string;
  song_id: string;
  user_address: string;
  parent_commit_id?: string | null;
  message: string;
  created_at: string;
  timeline_snapshot?: {
    action?: string;
    activeTakeId?: string;
    provenance?: { target?: string; region?: { start: number; end: number } | null };
    [key: string]: unknown;
  };
}

export type DAWView =
  | 'timeline'
  | 'sequencer'
  | 'pianoroll'
  | 'strudel'
  | 'mixer'
  | 'ai-lab'
  | 'history'
  | 'sample';

export interface DAWOperation {
  id: string;
  task: string;
  status: 'submitting' | 'pending' | 'processing' | 'ready' | 'error';
  progress?: number;
  error?: string;
  stemId?: string;
  isolate?: boolean;
}

export interface ProjectSession {
  tracks: DAWTrack[];
  originals: { start: number; end: number }[];
  operations: DAWOperation[];
  bpm: number;
  controlRoom?: ControlRoomState;
  tempoMap?: TempoNode[];
  meterMap?: MeterNode[];
  vcaGroups?: VcaStrip[];
  auxBuses?: Record<number, string>;
  modMacros?: [number, number, number, number];
  modSources?: GlobalModSource[];
  globalModRoutes?: GlobalModRoute[];
  dimSolo?: boolean;
}

export interface HistorySnapshot {
  tracks: DAWTrack[];
  localTakes: Take[];
  bpm: number;
  originals: { start: number; end: number }[];
  selection: { start: number; end: number } | null;
  duration: number;
  sectionEdits: SectionEditRegion[];
  serverMasterTakeId?: string | null;
  matchTargetLufs?: number;
  abCompareOriginal?: boolean;
  modRoutes?: ModRoute[];
  automationLanes?: AutomationLane[];
  auxReturns?: AuxReturns;
  auxBuses?: Record<number, string>;
  tempoMap?: TempoNode[];
  meterMap?: MeterNode[];
  markers?: Marker[];
  vcaGroups?: VcaStrip[];
  modMacros?: [number, number, number, number];
  modSources?: GlobalModSource[];
  globalModRoutes?: GlobalModRoute[];
  midiMappings?: MidiMapping[];
  metronomeEnabled?: boolean;
  countInBars?: CountInBars;
  dimSolo?: boolean;
  monoMaster?: boolean;
  controlRoom?: ControlRoomState;
}

export interface ProjectInput {
  stems: Stem[];
  takes: Take[];
  commits: Commit[];
  session?: ProjectSession;
}

export type AutoPassMode = 'trim' | 'preview' | null;
export type DawStageTool = StageTool;

export interface DAWState {
  songId: string;
  songTitle: string;
  tracks: DAWTrack[];
  selectedTrackId: string;
  activeView: DAWView;
  sculptMode: 'granular' | 'curve';

  // Transport
  isPlaying: boolean;
  playhead: number;
  duration: number;
  bpm: number;
  bpmSource: 'unknown' | 'song' | 'user';
  keyScale?: string;
  stylePrompt?: string;
  lyrics?: string;
  lyricsAlignment?: ProvenanceAlignment | null;
  vocalLanguage: string;
  hasExistingLyrics: boolean;
  isTranscribingLyrics: boolean;
  isAligningLyrics: boolean;
  timeSignature: [number, number];
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  snapToGrid: boolean;
  gridSnap: string;

  // Editing selection & regional edits
  selection: { start: number; end: number } | null;
  sectionEdits: SectionEditRegion[];
  originalMasterUrl: string | null;
  originals: { start: number; end: number }[];
  operations: DAWOperation[];
  auditionId: string | null;

  // LEGO conditioning context
  legoContextTrackIds: string[];

  // Database models
  takes: Take[];
  commits: Commit[];

  // Client-side Undo / Redo & Segment Clipboard
  past: HistorySnapshot[];
  future: HistorySnapshot[];
  clipboard: ClipboardSegment | null;
  anchor: number | null;
  pushHistory: () => void;
  recordPassiveHistory: (previous: DAWState) => void;
  clearHistory: () => void;
  undo: () => boolean;
  redo: () => boolean;
  revertLastChange: () => boolean;
  revertAllChanges: () => Promise<void>;
  carveSelection: (trackId?: string) => boolean;
  copySelection: (trackId?: string) => boolean;
  cutSelection: (trackId?: string) => boolean;
  pasteClipboard: (targetTime?: number, trackId?: string, overlay?: boolean) => boolean;
  moveClip: (trackId: string, clipId: string, newStartTime: number) => void;

  // Concept 1 Workbench, Mastering, Spatial, Devices, Automation & Score State
  activeWorkbenchTab: WorkbenchTab;
  setActiveWorkbenchTab: (tab: WorkbenchTab) => void;
  activeRightTab: RightTab;
  setActiveRightTab: (tab: RightTab) => void;
  tempoMap: TempoNode[];
  setTempoMap: (nodes: TempoNode[]) => void;
  meterMap: MeterNode[];
  setMeterMap: (nodes: MeterNode[]) => void;
  setTimeSignature: (sig: [number, number]) => void;
  markers: Marker[];
  setMarkers: (markers: Marker[]) => void;
  addMarker: (marker: Omit<Marker, 'id'> & { id?: string }) => Marker;
  removeMarker: (id: string) => void;
  vcaGroups: VcaStrip[];
  setVcaGroups: (groups: VcaStrip[]) => void;
  setVcaGain: (vcaIdx: number, gain: number) => void;
  setVcaMute: (vcaIdx: number, muted: boolean) => void;
  setVcaSolo: (vcaIdx: number, solo: boolean) => void;
  modMacros: [number, number, number, number];
  setModMacro: (idx: number, value: number) => void;
  modSources: GlobalModSource[];
  setModSource: (src: GlobalModSource) => void;
  globalModRoutes: GlobalModRoute[];
  setGlobalModRoutes: (routes: GlobalModRoute[]) => void;
  addGlobalModRoute: (route: GlobalModRoute) => GlobalModRoute;
  clearGlobalModRoutes: (trackId?: string) => void;
  controlRoom: ControlRoomState;
  setControlRoom: (patch: Partial<ControlRoomState>) => void;
  resetControlRoom: () => void;
  auxBuses: Record<number, string>;
  setAuxBus: (auxIdx: number, trackId: string | null) => void;
  ensureDynamicAuxTrack: (auxIdx: number) => DAWTrack;
  matchTargetLufs: number;
  setMatchTargetLufs: (lufs: number) => void;
  abCompareOriginal: boolean;
  setAbCompareOriginal: (enabled: boolean) => void;
  toggleAbCompare: () => void;
  songScore: SongScore | null;
  setSongScore: (score: SongScore | null) => void;
  musicalTypingTarget: TypingTarget;
  setMusicalTypingTarget: (target: TypingTarget) => void;
  automationVisible: boolean;
  setAutomationVisible: (visible: boolean) => void;
  stageTool: DawStageTool;
  setStageTool: (tool: DawStageTool) => void;
  autoPassByTrack: Record<string, AutoPassMode>;
  setTrackAutoPassMode: (trackId: string, mode: AutoPassMode) => void;
  spectralMode: SpectralMode;
  setSpectralMode: (mode: SpectralMode) => void;
  spectralViewMode: SpectralMode;
  setSpectralViewMode: (mode: SpectralMode) => void;
  spectralTool: SpectralTool;
  setSpectralTool: (tool: SpectralTool) => void;
  spectralDeltaAudition: boolean;
  setSpectralDeltaAudition: (enabled: boolean) => void;
  spectralBrushSize: number;
  setSpectralBrushSize: (size: number) => void;
  spectralGainDb: number;
  setSpectralGainDb: (db: number) => void;
  metronomeEnabled: boolean;
  setMetronomeEnabled: (enabled: boolean) => void;
  toggleMetronome: () => void;
  countInBars: CountInBars;
  setCountInBars: (bars: CountInBars) => void;
  mixerRoutingOpen: boolean;
  setMixerRoutingOpen: (open: boolean) => void;
  dimSolo: boolean;
  setDimSolo: (enabled: boolean) => void;
  toggleDimSolo: () => void;
  monoMaster: boolean;
  setMonoMaster: (enabled: boolean) => void;
  midiConnectedDevices: MidiDeviceInfo[];
  setMidiConnectedDevices: (devices: MidiDeviceInfo[]) => void;
  midiLearnTarget: MidiLearnTarget | null;
  setMidiLearnTarget: (target: MidiLearnTarget | null) => void;
  midiMappings: MidiMapping[];
  setMidiMappings: (mappings: MidiMapping[]) => void;
  upsertMidiMapping: (mapping: MidiMapping) => void;
  removeMidiMapping: (cc: number, channel: number) => void;
  auxReturns: AuxReturns;
  setAuxReturns: (auxReturns: AuxReturns) => void;
  updateAuxReturn: (auxId: AuxReturnId, partial: Partial<Omit<AuxReturnChannel, 'devices'>>) => void;
  addAuxReturnDevice: (auxId: AuxReturnId, kind: DeviceKind, preset?: string) => Device;
  updateAuxReturnDevice: (
    auxId: AuxReturnId,
    deviceId: string,
    partial: Partial<Device> & { params?: Record<string, number | string | boolean> },
  ) => void;
  removeAuxReturnDevice: (auxId: AuxReturnId, deviceId: string) => void;
  reorderAuxReturnDevices: (auxId: AuxReturnId, fromIndex: number, toIndex: number) => void;
  modRoutes: ModRoute[];
  setModRoutes: (routes: ModRoute[]) => void;
  addModRoute: (route: Omit<ModRoute, 'id'> & { id?: string }) => ModRoute;
  removeModRoute: (routeId: string) => void;
  automationLanes: AutomationLane[];
  upsertAutomationLane: (lane: AutomationLane) => void;
  setAutomationPoint: (
    trackId: string,
    param: string,
    point: Omit<AutomationPoint, 'id'> & { id?: string },
  ) => void;
  setAutomationPointCurve: (trackId: string, param: string, pointId: string, curve: number) => void;
  removeAutomationPoint: (trackId: string, param: string, pointId: string) => void;
  setAutomationLaneMode: (trackId: string, param: string, mode: AutomationLane['mode']) => void;
  setAutomationTrim: (trackId: string, param: string, trimOffset: number) => void;
  trimAutomationLane: (trackId: string, param: string, trimDb: number) => void;
  captureAutomationSnapshot: (
    trackId: string,
    timeSec: number,
    entries?: Array<{ param: string; value: number; deviceId?: string; paramKey?: string; curve?: number }>,
  ) => void;
  setTrackDevices: (trackId: string, devices: Device[]) => void;
  addTrackDevice: (trackId: string, kind: DeviceKind, preset?: string) => Device;
  updateTrackDevice: (
    trackId: string,
    deviceId: string,
    partial: Partial<Device> & { params?: Record<string, number | string | boolean> },
  ) => void;
  removeTrackDevice: (trackId: string, deviceId: string) => void;
  reorderTrackDevices: (trackId: string, fromIndex: number, toIndex: number) => void;
  updateTrackBus: (trackId: string, partial: Partial<Bus>) => void;
  updateTrackSpatial: (trackId: string, partial: Partial<Spatial>) => void;
  clearAllSolos: () => void;
  toggleTrackArm: (trackId: string, armed?: boolean) => void;
  setTrackMonitor: (trackId: string, monitor: TrackMonitorMode) => void;
  toggleTakeLanes: (trackId: string, expanded?: boolean) => void;
  promoteTakeLaneCompRange: (
    trackId: string,
    laneId: string,
    range: CompRange,
    seed?: { lanes?: readonly TakeLane[]; sourceUrls?: Record<string, string> },
  ) => void;
  addInstrumentTrack: (kind: InstrumentKind, name?: string) => DAWTrack;
  freezeTrack: (trackId: string) => Promise<boolean>;
  unfreezeTrack: (trackId: string) => Promise<boolean>;
  setTrackAutoMode: (trackId: string, mode: AutoMode) => void;

  // Project & Transport actions
  initProject: (songId: string, songTitle: string, duration: number, masterUrl: string, project?: ProjectInput) => void;
  resetDaw: () => void;
  setPlaying: (isPlaying: boolean) => void;
  setPlayhead: (time: number, manual?: boolean) => void;
  setDuration: (duration: number) => void;
  setBpm: (bpm: number, source?: 'unknown' | 'song' | 'user') => void;
  setLoop: (loop: boolean) => void;
  setLoopRange: (start: number, end: number) => void;
  setSnapToGrid: (snap: boolean) => void;
  setGridSnap: (grid: string) => void;
  setSelection: (selection: { start: number; end: number } | null) => void;

  // Section edits & remote master actions
  updateSectionMixer: (partial: Partial<Pick<SectionEditRegion, 'volume' | 'pan'>>) => void;
  updateSectionFx: <K extends keyof DSPFxConfig>(fxKey: K, partial: Partial<DSPFxConfig[K]>) => void;
  updateSectionSculpt: (updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState)) => void;
  resetSectionEdit: (region?: { start: number; end: number }) => void;
  resetMasterEdits: () => void;
  mergeMasterEdits: () => Promise<void>;
  extractCurrentSection: (retry?: boolean) => Promise<Take | null>;
  revertToOriginalMaster: () => Promise<void>;

  // UI & lyrics actions
  setSelectedTrackId: (trackId: string) => void;
  setActiveView: (view: DAWView) => void;
  setSculptMode: (mode: 'granular' | 'curve') => void;
  setLyrics: (lyrics: string) => void;
  setVocalLanguage: (language: string) => void;
  setLyricsAlignment: (alignment: ProvenanceAlignment | null) => void;
  setLyricsStatus: (partial: Partial<Pick<DAWState, 'hasExistingLyrics' | 'isTranscribingLyrics' | 'isAligningLyrics'>>) => void;

  // Track actions
  setTracks: (tracks: DAWTrack[]) => void;
  syncStems: (stems: any[]) => void;
  watchStemRefreshTasks: (songId: string, tasks?: StemRefreshTask[], fallbackUserAddress?: string) => void;
  syncLayerTracks: (preferredTakeId?: string) => void;
  selectLaneVersion: (trackId: string, versionId: string | null) => Promise<void>;
  selectMasterVersion: (versionId: string | null) => Promise<void>;
  addTrack: (type: TrackType, name?: string, options?: { openModal?: boolean }) => DAWTrack;
  ensureGroupBusTrack: (busId: string) => DAWTrack;
  addSynthVersion: (trackId: string) => SynthTrackVersion | null;
  selectSynthVersion: (trackId: string, versionId: string) => void;
  deleteSynthVersion: (trackId: string, versionId: string) => void;
  toggleTrackMounted: (trackId: string, mounted?: boolean) => void;
  hydrateWipSnapshot: (wip: Record<string, any>) => void;
  buildWipSnapshot: () => Record<string, any>;
  discardWipEdits: () => Promise<void>;
  pendingModalTrackId: string | null;
  clearPendingModalTrackId: () => void;
  pendingModalTool: 'pianoroll' | 'sequencer' | 'strudel' | null;
  openSynthModal: (type: 'pianoroll' | 'sequencer' | 'strudel') => void;
  clearPendingModalTool: () => void;
  removeTrack: (trackId: string) => void;
  updateTrackMixer: (trackId: string, partial: Partial<Pick<DAWTrack, 'volume' | 'pan' | 'muted' | 'solo'>> | { volume?: number; pan?: number; muted?: boolean; solo?: boolean }) => void;
  updateTrackFx: <K extends keyof DSPFxConfig>(trackId: string, fxKeyOrConfig: K | DSPFxConfig, partial?: Partial<DSPFxConfig[K]>) => void;
  updateTrackSculpt: (trackId: string, updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState)) => void;
  updateClipSculpt: (trackId: string, clipId: string, updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState)) => void;
  resetTrackSculpt: (trackId: string, clipId?: string) => void;

  // Clip actions
  addClip: (trackId: string, clip: DAWClip) => void;
  updateClip: (trackId: string, clipId: string, partial: Partial<DAWClip>) => void;
  removeClip: (trackId: string, clipId: string) => void;
  updateClipFades: (
    trackId: string,
    clipId: string,
    fades: {
      fadeIn?: number;
      fadeOut?: number;
      fadeCurve?: FadeCurve;
      fadeInShape?: number;
      fadeInBend?: number;
      fadeOutShape?: number;
      fadeOutBend?: number;
    },
  ) => void;
  updateClipGainPan: (
    trackId: string,
    clipId: string,
    gainPan: { gainDb?: number; pan?: number } | number,
    pan?: number,
  ) => void;
  splitClipAt: (
    trackId: string,
    clipId: string | null,
    splitTimeSec: number,
  ) => { leftId: string; rightId: string } | null;
  slipClipContent: (trackId: string, clipId: string, deltaSec: number, maxSourceDuration?: number) => void;
  upsertClipWarpMarker: (
    trackId: string,
    clipId: string,
    marker: Omit<WarpMarker, 'id'> & { id?: string },
  ) => WarpMarker | null;
  setClipWarpMarkers: (
    trackId: string,
    clipId: string,
    markers: ReadonlyArray<Omit<WarpMarker, 'id'> & { id?: string }>,
  ) => WarpMarker[];
  setClipWarpMode: (trackId: string, clipId: string, warpMode: WarpMode) => void;
  removeClipWarpMarker: (trackId: string, clipId: string, markerId: string) => void;
  toggleTrackVersion: (trackId: string) => 'Main' | 'Alt' | null;
  setClipPitchBlobs: (trackId: string, clipId: string, blobs: readonly PitchBlob[]) => void;

  // Sequencer actions
  sequencerSteps: Record<string, number>;
  setSequencerStep: (trackId: string, step: number) => void;
  toggleSequencerStep: (trackId: string, voiceIdx: number, stepIdx: number) => void;
  setSequencerVoiceVolume: (trackId: string, voiceIdx: number, stepIdx: number, velocity: number) => void;
  clearSequencerSteps: (trackId: string) => void;
  randomizeSequencerSteps: (trackId: string, density?: number) => void;

  // Piano Roll actions
  addPianoRollNote: (trackId: string, note: Omit<PianoRollNote, 'id'>) => void;
  removePianoRollNote: (trackId: string, noteId: string) => void;
  clearPianoRollNotes: (trackId: string) => void;
  quantizePianoRoll: (trackId: string, gridDivision: number) => void;

  // Strudel actions
  updateStrudelCode: (trackId: string, code: string) => void;

  // LEGO context
  toggleLegoContext: (trackId: string) => void;

  // Takes & Commits
  setTakes: (takes: Take[]) => void;
  toggleTake: (takeId: string) => Promise<void>;
  moveTake: (takeId: string, shift: number) => Promise<void>;
  toggleOriginal: (region: { start: number; end: number }) => void;
  mergeTakes: (takeIds: string[], region?: { start: number; end: number }) => Promise<void>;
  upsertTake: (take: Take) => void;
  activateTake: (takeId: string, action?: 'base' | 'merge', fromHistory?: boolean) => Promise<void>;
  pendingTake: string | null;
  deleteTake: (takeId: string) => Promise<void>;
  setCommits: (commits: Commit[]) => void;
  restoreSession: (commits: Commit[], interactive?: boolean) => void;
}

export const VOLUME_BOUNDS = {
  min: 0,
  max: 2.0,
  sectionMax: 2.0,
  step: 0.01,
  default: 1.0,
} as const;

export const FILTER_BOUNDS = {
  min: 200,
  max: 20000,
  step: 100,
  default: 20000,
  activeThreshold: 19900,
} as const;

export const DEFAULT_FX: DSPFxConfig = {
  eq: { enabled: true, low: 0, mid: 0, high: 0 },
  compressor: { enabled: false, threshold: -20, ratio: 4, attack: 0.005, release: 0.2 },
  reverb: { enabled: false, decay: 2.5, wet: 0.3 },
  delay: { enabled: false, delayTime: 0.35, feedback: 0.4, wet: 0.25 },
  distortion: { enabled: false, drive: 0.4, wet: 0.3 },
  chorus: { enabled: false, rate: 1.5, depth: 0.7, wet: 0.3 },
  filter: { enabled: false, cutoff: 8000, resonance: 1.0, type: 'lowpass' },
  spatial: { enabled: false, azimuth: 0, elevation: 0, distance: 1 },
};

export const DEFAULT_BUS: Bus = {
  trimDb: 0,
  hpfHz: 0,
  width: 1,
  polarity: false,
  mono: false,
  sendA: 0,
  sendB: 0,
  outBus: 'master',
  sidechainSource: null,
  dim: false,
};

export const DEFAULT_SPATIAL: Spatial = {
  enabled: false,
  azimuth: 0,
  elevation: 0,
  distance: 1,
  roomSize: 0.35,
  roomPreset: 'studio',
  spread: 0.5,
  mode: 'binaural',
  binaural: true,
  orbitKeyframes: [],
};

export function createDefaultBus(): Bus {
  return { ...DEFAULT_BUS };
}

export function createDefaultSpatial(): Spatial {
  return { ...DEFAULT_SPATIAL, orbitKeyframes: [] };
}

export function createDefaultTempoMap(bpm = 128): TempoNode[] {
  const safe = Math.max(40, Math.min(240, Math.round(Number.isFinite(bpm) && bpm > 0 ? bpm : 128)));
  return [{ beat: 0, bpm: safe, curve: 0 }];
}

export function createDefaultMeterMap(sig: [number, number] = [4, 4]): MeterNode[] {
  return [{ bar: 0, num: sig[0] || 4, den: sig[1] || 4 }];
}

export function createDefaultVcaGroups(): VcaStrip[] {
  return [0, 1, 2, 3].map((index) => ({
    index,
    name: `VCA ${index + 1}`,
    gain: 1,
    muted: false,
    solo: false,
  }));
}

export function createDefaultModMacros(): [number, number, number, number] {
  return [0.5, 0.5, 0.5, 0.5];
}

export function createDefaultModSources(): GlobalModSource[] {
  return [
    { id: 4, kind: 'lfo', p0: 1.2, p1: 0, p2: 0, p3: 0 },
    { id: 5, kind: 'env', p0: 0, p1: 12, p2: 140, p3: 1 },
    { id: 6, kind: 'snh', p0: 1.2, p1: 0, p2: 0, p3: 0 },
  ];
}

export const DEFAULT_AUX_RETURN_CHANNEL: AuxReturnChannel = {
  gainDb: 0,
  pan: 0,
  mute: false,
  solo: false,
  devices: [],
};

export function createDefaultAuxReturns(): AuxReturns {
  return {
    a: { ...DEFAULT_AUX_RETURN_CHANNEL, devices: [] },
    b: { ...DEFAULT_AUX_RETURN_CHANNEL, devices: [] },
  };
}

export const DEFAULT_DEVICE_PARAMS: Record<DeviceKind, Record<string, number | string | boolean>> = {
  sculpt: { crest: 0, texture: 0, drive: 0, fadeIn: 0, fadeOut: 0 },
  eq: {
    hpfHz: 0,
    b1Type: 'lowshelf', b1Mode: 'stereo', b1Freq: 60, b1Gain: 0, b1Q: 0.7,
    b2Type: 'peaking', b2Mode: 'stereo', b2Freq: 160, b2Gain: 0, b2Q: 1.0,
    b3Type: 'peaking', b3Mode: 'stereo', b3Freq: 350, b3Gain: 0, b3Q: 1.1,
    b4Type: 'peaking', b4Mode: 'stereo', b4Freq: 900, b4Gain: 0, b4Q: 1.0,
    b5Type: 'peaking', b5Mode: 'stereo', b5Freq: 2200, b5Gain: 0, b5Q: 1.1,
    b6Type: 'peaking', b6Mode: 'stereo', b6Freq: 4800, b6Gain: 0, b6Q: 1.2,
    b7Type: 'peaking', b7Mode: 'stereo', b7Freq: 8500, b7Gain: 0, b7Q: 0.9,
    b8Type: 'highshelf', b8Mode: 'stereo', b8Freq: 12000, b8Gain: 0, b8Q: 0.7,
    linearPhase: false,
  },
  comp: {
    mode: 'vca', threshold: -18, ratio: 3.5, attackMs: 10, releaseMs: 120, knee: 6, makeupDb: 0, mix: 1,
  },
  limiter: {
    ceilingDb: -1.0,
    driveDb: 0,
    releaseMs: 120,
    lookaheadMs: 2.0,
    targetLufs: 0,
    ditherBits: 0,
    clipEnable: false,
    clipKnee: 0,
    liftDb: 0,
    deltaListen: false,
    osMode: '4x',
    ditherShape: 'tpdf',
  },
  reverb: {
    decay: 2.2,
    predelayMs: 18,
    damping: 0.35,
    size: 0.65,
    width: 1.0,
    modDepth: 0.5,
    wet: 0.28,
    shimmer: 0,
    irName: '',
    irData: '',
  },
  delay: {
    division: '1/8', timeMs: 350, sync: true, feedback: 0.38, pingPong: true, filterHz: 6500, wet: 0.24,
  },
  saturator: {
    mode: 'tape',
    drive: 0.25,
    tone: 0.5,
    bias: 0,
    bump: 0.5,
    flutter: 0.25,
    folds: 1,
    subBlend: 0,
    tiltDb: 0,
    outputDb: 0,
    wet: 1.0,
  },
  pitch: {
    semitones: 0,
    cents: 0,
    formant: 0,
    stretch: 1.0,
    scaleLock: false,
    rootNote: 0,
    scaleMask: 0x0fff,
    retuneSpeed: 0.5,
    formantPreserve: 0.85,
    humanize: 0.15,
  },
  modulator: {
    mode: 'chorus', rateHz: 1.5, depth: 0.5, shape: 'sine', sync: true, phase: 0,
  },
  drums: {
    kit: '909', punch: 0.6, tone: 0.5, swing: 0, drive: 0.15,
  },
  sampler: {
    attack: 0.002,
    decay: 0.1,
    sustain: 1.0,
    release: 0.12,
    cutoff: 20000,
    resonance: 0.707,
    gain: 1.0,
    playbackMode: 'repitch',
    grainMs: 60,
    density: 8,
    jitter: 0.15,
    detune: 5,
    spread: 0.35,
  },
  filter: {
    cutoff: 4200, resonance: 1.0, mode: 'lowpass', drive: 0, wet: 1.0,
  },
  clipper: {
    ceiling: -0.3,
    drive: 0,
    knee: 0.15,
    mode: 'knee',
    bias: 0,
    wet: 1.0,
    output: 0,
    delta: false,
    osMode: 'auto',
  },
  wclap: {
    mix: 1.0,
  },
  exciter: {
    cutoffHz: 7500,
    drive: 0.45,
    airMix: 0.35,
    sibilanceGuard: 0.7,
    shelfDb: 1.5,
    bias: 0.12,
    wet: 1.0,
  },
};

export const DEFAULT_SYNTH_PLUGIN_PARAMS: Readonly<Record<string, number>> = {
  '0': 0,
  '1': 0.65,
  '2': 0.35,
  '3': 8,
  '4': 0.25,
  '5': 0,
  '6': 0,
  '7': 4200,
  '8': 0.2,
  '9': 0.4,
  '10': 0.5,
  '11': 0.008,
  '12': 0.35,
  '13': 0.72,
  '14': 0.28,
  '15': 0.01,
  '16': 0.45,
  '17': 0.3,
  '18': 0.35,
  '19': 0.15,
  '20': 0.25,
  '21': -3,
  '22': 2.5,
  '23': 0,
  '24': 0,
  '25': 1,
  '26': 0,
  '27': 0,
  '28': -1,
  '29': 20000,
  '30': 20,
};

export const DEFAULT_ORBIT_PLUGIN_PARAMS: Readonly<Record<string, number>> = {
  '0': 0,
  '1': 0,
  '2': 1,
  '3': 0.25,
  '4': 0,
  '5': 0.2,
  '6': 1,
  '7': 1,
};

export const SYNTH_WAVE_PRESETS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  rhodes: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 4, '1': 0.35, '2': 0.45, '3': 6, '4': 0.12, '7': 4200, '8': 0.1, '9': 0.3,
    '11': 0.003, '12': 1.2, '13': 0.28, '14': 0.45, '19': 0.1, '20': 0.42, '21': -2,
  },
  tzfm: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 1, '1': 0.38, '2': 0.48, '3': 6, '4': 0.18, '7': 5400, '8': 0.18, '9': 0.4,
    '11': 0.005, '12': 0.65, '13': 0.52, '14': 0.38, '19': 0.14, '20': 0.3, '21': -3,
  },
  wavetable: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 2, '1': 0.45, '2': 0.5, '3': 10, '4': 0.2, '7': 5200, '8': 0.24, '9': 0.45,
    '11': 0.008, '12': 0.4, '13': 0.72, '14': 0.32, '19': 0.15, '20': 0.32, '21': -3,
  },
  sawtooth: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 0, '1': 0.68, '2': 0.35, '3': 8, '4': 0.25, '7': 4200, '8': 0.2, '9': 0.4,
    '19': 0.18, '20': 0.25, '21': -3,
  },
  supersaw: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 3, '1': 0.65, '2': 0.55, '3': 24, '4': 0.2, '7': 6800, '8': 0.15, '9': 0.35,
    '11': 0.08, '12': 0.6, '13': 0.8, '14': 0.65, '19': 0.15, '20': 0.55, '21': -3,
  },
  square: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 0, '1': 0.95, '2': 0.45, '3': 6, '4': 0.3, '7': 4800, '8': 0.3, '9': 0.42,
    '11': 0.006, '12': 0.3, '13': 0.68, '14': 0.24, '19': 0.25, '20': 0.2, '21': -3,
  },
  triangle: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 0, '1': 0.34, '2': 0.25, '3': 4, '4': 0.15, '7': 3200, '8': 0.12, '9': 0.3,
    '11': 0.006, '12': 0.32, '13': 0.65, '14': 0.28, '19': 0.08, '20': 0.2, '21': -3,
  },
  sine: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 0, '1': 0.02, '2': 0.15, '3': 0, '4': 0.55, '7': 1600, '8': 0.05, '9': 0.15,
    '11': 0.008, '12': 0.35, '13': 0.78, '14': 0.3, '19': 0.05, '20': 0.0, '21': -2,
  },
  acid: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 5, '1': 0.72, '2': 0.2, '3': 2, '4': 0.15, '6': 4, '7': 950, '8': 0.78, '9': 0.75,
    '11': 0.002, '12': 0.24, '13': 0.2, '14': 0.14, '15': 0.002, '16': 0.22, '17': 0.12, '18': 0.14,
    '19': 0.42, '20': 0.05, '21': -2, '26': 0.06, '27': 2, '35': 0.65,
  },
  delta: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 6, '1': 0.52, '2': 0.48, '3': 12, '4': 0.3, '6': 1, '7': 4600, '8': 0.28, '9': 0.45,
    '11': 0.006, '12': 0.45, '13': 0.68, '14': 0.35, '19': 0.22, '20': 0.32, '21': -3, '39': 0.25, '41': 0.35,
  },
  foldfm: {
    ...DEFAULT_SYNTH_PLUGIN_PARAMS,
    '0': 7, '1': 0.6, '2': 0.55, '3': 10, '4': 0.25, '6': 5, '7': 5200, '8': 0.32, '9': 0.55,
    '11': 0.004, '12': 0.38, '13': 0.58, '14': 0.28, '19': 0.35, '20': 0.22, '21': -3, '32': 4, '33': 0.45, '37': 0.35,
  },
};

export function resolveSynthWaveParams(waveOrPatch?: string): Record<string, number> {
  const key = (waveOrPatch ?? '').trim().toLowerCase();
  if (key in SYNTH_WAVE_PRESETS) {
    return { ...SYNTH_WAVE_PRESETS[key] };
  }
  return { ...DEFAULT_SYNTH_PLUGIN_PARAMS };
}

export function spatialToOrbitParams(spatial: Spatial): Record<string, number> {
  const clamp = (v: number, lo: number, hi: number) =>
    Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : lo));
  return {
    '0': clamp(spatial.azimuth, -180, 180),
    '1': clamp(spatial.elevation, -90, 90),
    '2': clamp(spatial.distance, 0.2, 20),
    '3': clamp(spatial.spread, 0, 1),
    '4': clamp(spatial.orbitHz ?? 0, 0, 4),
    '5': clamp(spatial.roomSize, 0, 1),
    '6': spatial.mode === 'hoa' ? 0 : 1,
    '7': spatial.mode === 'stereo' ? 0 : 1,
  };
}

export function isSynthPluginDevice(dev?: Pick<Device, 'kind' | 'pluginId'> | null): boolean {
  return Boolean(dev && dev.kind === 'wclap' && dev.pluginId === SYNTH_PLUGIN_ID);
}

export function isOrbitPluginDevice(dev?: Pick<Device, 'kind' | 'pluginId'> | null): boolean {
  return Boolean(dev && dev.kind === 'wclap' && dev.pluginId === ORBIT_PLUGIN_ID);
}

const DEFAULT_DEVICE_NAMES: Record<DeviceKind, string> = {
  sculpt: 'Wave Sculpt',
  eq: '8-Band EQ',
  comp: 'Dynamics Comp',
  limiter: 'True-Peak Limiter',
  reverb: 'Hall Reverb',
  delay: 'Tempo Delay',
  saturator: 'Tape Saturator',
  pitch: 'Pitch & Time',
  modulator: 'Modulator',
  drums: 'Drum Synth',
  sampler: 'Multi-Zone Sampler',
  filter: 'Multimode Filter',
  clipper: 'Clipper',
  wclap: 'Audio Plugin',
  exciter: 'Harmonic Exciter',
};

let deviceSeq = 0;

export function createDefaultDevice(kind: DeviceKind, preset?: string): Device {
  deviceSeq += 1;
  const id = `dev-${kind}-${Date.now().toString(36)}-${deviceSeq}`;
  return {
    id,
    kind,
    name: DEFAULT_DEVICE_NAMES[kind],
    enabled: true,
    bypassed: false,
    ...(preset ? { preset } : {}),
    params: { ...DEFAULT_DEVICE_PARAMS[kind] },
  };
}

export function createSynthDevice(patchId = 'rhodes'): Device {
  deviceSeq += 1;
  const id = `dev-synth-${Date.now().toString(36)}-${deviceSeq}`;
  return {
    id,
    kind: 'wclap',
    pluginId: SYNTH_PLUGIN_ID,
    name: 'Synth',
    enabled: true,
    bypassed: false,
    params: {
      ...resolveSynthWaveParams(patchId),
      patchId,
    },
  };
}

export function createOrbitDevice(spatial?: Partial<Spatial>): Device {
  deviceSeq += 1;
  const id = `dev-orbit-${Date.now().toString(36)}-${deviceSeq}`;
  const merged: Spatial = {
    ...DEFAULT_SPATIAL,
    ...spatial,
    orbitKeyframes: spatial?.orbitKeyframes ?? [],
  };
  return {
    id,
    kind: 'wclap',
    pluginId: ORBIT_PLUGIN_ID,
    name: 'Orbit',
    enabled: true,
    bypassed: false,
    params: spatialToOrbitParams(merged),
  };
}

export function isTrackBusModified(track?: DAWTrack | null): boolean {
  const b = track?.bus;
  if (!b) return false;
  return (
    Math.abs(b.trimDb) > 0.05 ||
    b.hpfHz > 1 ||
    Math.abs(b.width - 1) > 0.01 ||
    b.polarity ||
    b.mono ||
    b.sendA > 0.005 ||
    b.sendB > 0.005 ||
    b.dim
  );
}

export function isTrackDevicesModified(track?: DAWTrack | null): boolean {
  return Boolean(track?.devices?.some((d) => d.enabled && !d.bypassed));
}

export function snapTime(time: number, bpm: number, grid: string, triplet?: boolean): number {
  const secondsPerBeat = 60 / (bpm || 120);
  let stepSec = secondsPerBeat / 4;
  if (grid === '1/4') stepSec = secondsPerBeat;
  else if (grid === '1/8') stepSec = secondsPerBeat / 2;
  else if (grid === '1/16') stepSec = secondsPerBeat / 4;
  else if (grid === '1/32') stepSec = secondsPerBeat / 8;
  if (triplet) stepSec = (stepSec * 2) / 3;
  return Math.round(time / stepSec) * stepSec;
}

export function mergeIntervals(
  intervals: { start: number; end: number }[],
): { start: number; end: number }[] {
  const valid = intervals
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start + 0.005)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.max(0, r.end) }))
    .sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const r of valid) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 0.02) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

export function subtractInterval(
  intervals: { start: number; end: number }[],
  cut: { start: number; end: number },
): { start: number; end: number }[] {
  if (!(cut.end > cut.start + 0.005)) return mergeIntervals(intervals);
  return mergeIntervals(
    intervals.flatMap((item) => {
      if (item.end <= cut.start + 0.005 || item.start >= cut.end - 0.005) return [item];
      const out: { start: number; end: number }[] = [];
      if (item.start < cut.start - 0.005) out.push({ start: item.start, end: cut.start });
      if (item.end > cut.end + 0.005) out.push({ start: cut.end, end: item.end });
      return out;
    }),
  );
}

export function isRangeCoveredByIntervals(
  intervals: { start: number; end: number }[],
  start: number,
  end: number,
  eps = 0.05,
): boolean {
  if (!(end > start + 0.01) || intervals.length === 0) return false;
  const merged = mergeIntervals(intervals);
  return merged.some((r) => r.start <= start + eps && r.end >= end - eps);
}

export function isSectionEditMixerModified(sectionEdit?: SectionEditRegion | null): boolean {
  if (!sectionEdit) return false;
  return (
    Math.abs((sectionEdit.volume ?? 1.0) - 1.0) > 0.015 ||
    Math.abs(sectionEdit.pan ?? 0) > 0.015
  );
}

export function isSectionEditFxModified(sectionEdit?: SectionEditRegion | null): boolean {
  if (!sectionEdit) return false;
  const fx = sectionEdit.fx;
  const eqModified = Boolean(
    fx?.eq?.enabled &&
      (Math.abs(fx.eq.low) > 0.05 || Math.abs(fx.eq.mid) > 0.05 || Math.abs(fx.eq.high) > 0.05),
  );
  const dspModified = Boolean(
    eqModified ||
      fx?.compressor?.enabled ||
      fx?.reverb?.enabled ||
      fx?.delay?.enabled ||
      fx?.distortion?.enabled ||
      fx?.chorus?.enabled ||
      fx?.filter?.enabled ||
      fx?.spatial?.enabled,
  );
  const sculptModified = Boolean(sectionEdit.sculpt && !isIdentityWaveSculpt(sectionEdit.sculpt));
  return dspModified || sculptModified;
}

export function isSectionEditModified(sectionEdit?: SectionEditRegion | null): boolean {
  return isSectionEditMixerModified(sectionEdit) || isSectionEditFxModified(sectionEdit);
}

export function findSectionEditForRegion(
  sectionEdits: SectionEditRegion[],
  region?: { start: number; end: number } | null,
): SectionEditRegion | null {
  if (!region || region.end <= region.start + 0.01 || sectionEdits.length === 0) return null;
  const exact = sectionEdits.find(
    (e) =>
      Math.abs(e.region.start - region.start) <= 0.05 &&
      Math.abs(e.region.end - region.end) <= 0.05,
  );
  if (exact) return exact;
  const enclosing = sectionEdits.find(
    (e) => e.region.start <= region.start + 0.05 && e.region.end >= region.end - 0.05,
  );
  return enclosing ?? null;
}

export function isMasterClipsModified(master: DAWTrack | undefined, duration: number): boolean {
  if (!master) return false;
  if (master.clips.length !== 1) return true;
  const c = master.clips[0];
  if (c.startTime > 0.02 || (c.offset ?? 0) > 0.02) return true;
  if (duration > 0 && Math.abs(c.duration - duration) > 0.15) return true;
  return false;
}

export function isTrackMixerModified(track?: DAWTrack | null): boolean {
  if (!track) return false;
  const defaultVol = VOLUME_BOUNDS.default;
  const vol = track.mixer?.volume ?? track.volume ?? defaultVol;
  const pan = track.mixer?.pan ?? track.pan ?? 0;
  const muted = Boolean(track.mixer?.muted ?? track.muted);
  const solo = Boolean(track.mixer?.solo ?? track.solo);
  return (
    Math.abs(vol - defaultVol) > 0.015 ||
    Math.abs(pan) > 0.015 ||
    (muted && track.mounted !== false) ||
    solo
  );
}

export function isTrackFxModified(track?: DAWTrack | null): boolean {
  if (!track || !track.fx) return false;
  const fx = track.fx;
  const eqModified =
    fx.eq.enabled &&
    (Math.abs(fx.eq.low) > 0.05 || Math.abs(fx.eq.mid) > 0.05 || Math.abs(fx.eq.high) > 0.05);
  return Boolean(
    eqModified ||
      fx.compressor?.enabled ||
      fx.reverb?.enabled ||
      fx.delay?.enabled ||
      fx.distortion?.enabled ||
      fx.chorus?.enabled ||
      fx.filter?.enabled ||
      fx.spatial?.enabled,
  );
}

export function synthVersionHasContent(v?: Partial<SynthTrackVersion> | null): boolean {
  if (!v) return false;
  if (Array.isArray(v.pianoRollNotes) && v.pianoRollNotes.length > 0) return true;
  if (
    Array.isArray(v.sequencerVoices) &&
    v.sequencerVoices.some((voice) => Array.isArray(voice?.steps) && voice.steps.some(Boolean))
  ) {
    return true;
  }
  if (typeof v.strudelCode === 'string' && v.strudelCode.trim().length > 0) return true;
  return false;
}

export function isDrumStem(track?: Pick<DAWTrack, 'type' | 'layerName' | 'stemType' | 'name'> | null): boolean {
  if (!track || track.type !== 'stem') return false;
  return (track.layerName || track.stemType || track.name || '').toLowerCase().includes('drum');
}

export function isMasterLocallyModified(
  state: Pick<DAWState, 'tracks' | 'sectionEdits' | 'duration'> & {
    automationLanes?: readonly AutomationLane[];
  },
): boolean {
  const master = state.tracks.find((t) => t.id === 'master');
  if (state.sectionEdits.some((e) => isSectionEditModified(e))) return true;
  if (
    state.automationLanes?.some(
      (lane) => lane.trackId === 'master' && Array.isArray(lane.points) && lane.points.length > 0,
    )
  ) {
    return true;
  }
  if (!master) return false;
  const sculpted =
    !isIdentityWaveSculpt(master.sculpt) ||
    master.clips.some((c) => !isIdentityWaveSculpt(c.sculpt));
  if (sculpted) return true;
  if (isMasterClipsModified(master, state.duration)) return true;
  if (isTrackFxModified(master)) return true;
  if (isTrackDevicesModified(master)) return true;
  if (isTrackBusModified(master)) return true;
  if (master.spatial?.enabled) return true;
  if (isTrackMixerModified(master)) return true;
  return false;
}

export function isTrackSynthModified(track?: DAWTrack | null): boolean {
  if (!track) return false;
  if (track.instrumentKind === 'sampler' && (track.samplerZones?.length ?? 0) > 0) {
    return true;
  }
  if (track.type === 'pianoroll' || track.instrumentKind === 'keys') {
    return (
      (track.pianoRollNotes?.length ?? 0) > 0 ||
      (track.midiNotes?.length ?? 0) > 0 ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  if (
    track.type === 'sequencer' ||
    track.instrumentKind === 'drums' ||
    (track.type === 'stem' && Boolean(track.versions?.length))
  ) {
    return (
      Boolean(track.sequencerVoices?.some((v) => v.steps.some(Boolean))) ||
      Boolean(track.drumPattern?.some((v) => v.steps.some(Boolean))) ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  if (track.type === 'strudel' || track.instrumentKind === 'pattern') {
    return (
      Boolean(track.strudelCode && track.strudelCode.trim().length > 0) ||
      Boolean(track.patternCode && track.patternCode.trim().length > 0) ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  return false;
}

export interface ProvenanceAlignmentWord {
  text: string;
  start: number;
  end: number;
  loss?: number;
}

export interface ProvenanceAlignmentLine {
  index: number;
  text: string;
  isTag?: boolean;
  start: number | null;
  end: number | null;
  words: ProvenanceAlignmentWord[];
}

export interface ProvenanceAlignment {
  source: 'transcribed' | 'aligned';
  updatedAt: string;
  lines: ProvenanceAlignmentLine[];
  words: ProvenanceAlignmentWord[];
}

export interface Provenance {
  baseTake: Take | undefined;
  bpm?: number;
  keyScale?: string;
  stylePrompt?: string;
  lyrics?: string;
  lyricsAlignment: ProvenanceAlignment | null;
}

export function extractProvenance(takes: readonly Take[]): Provenance {
  const baseTake =
    takes.find((take) => take.task === 'text2music') ?? takes.find((take) => take.is_active);
  const baseParams = baseTake?.provenance?.parameters;
  const rawBpm = baseParams?.submitted?.bpm ?? baseParams?.resolved?.bpm;
  const bpm = rawBpm != null && Number.isFinite(Number(rawBpm)) ? Number(rawBpm) : undefined;
  const rawKeyScale =
    baseParams?.submitted?.keyScale ??
    baseParams?.submitted?.keyscale ??
    baseParams?.resolved?.keyscale;
  const keyScale = rawKeyScale ? String(rawKeyScale) : undefined;
  const rawStylePrompt =
    baseTake?.prompt ??
    baseParams?.submitted?.prompt ??
    baseParams?.submitted?.tags ??
    baseParams?.resolved?.caption;
  const stylePrompt = rawStylePrompt ? String(rawStylePrompt) : undefined;
  const rawLyrics =
    takes.find((t) => t.is_active && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
    takes.find((t) => t.task === 'text2music' && t.lyrics && t.lyrics !== '[Instrumental]')
      ?.lyrics ??
    takes
      .map((t) => (t.provenance?.parameters as Record<string, unknown> | undefined)?.transcribedLyrics)
      .find(
        (l): l is string =>
          typeof l === 'string' && l.trim().length > 0 && l.trim() !== '[Instrumental]',
      );
  const lyrics = rawLyrics ? String(rawLyrics) : undefined;
  const rawAlignment =
    takes
      .map(
        (t) =>
          (t.provenance?.parameters as Record<string, unknown> | undefined)?.lyricsAlignment as
            | (Omit<ProvenanceAlignment, 'source'> & { source?: string })
            | undefined,
      )
      .find(
        (a): a is Omit<ProvenanceAlignment, 'source'> & { source?: string } =>
          Boolean(a && Array.isArray(a.lines) && a.lines.some((l) => typeof l?.start === 'number')),
      ) ?? null;
  const lyricsAlignment: ProvenanceAlignment | null = rawAlignment
    ? {
        ...rawAlignment,
        source: rawAlignment.source === 'aligned' ? 'aligned' : 'transcribed',
      }
    : null;

  return {
    baseTake,
    bpm,
    keyScale,
    stylePrompt,
    lyrics,
    lyricsAlignment,
  };
}
