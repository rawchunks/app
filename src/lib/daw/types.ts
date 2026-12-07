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

export type TrackType = 'stem' | 'sample' | 'sequencer' | 'pianoroll' | 'strudel';

export interface DAWClip {
  id: string;
  name: string;
  url: string;
  startTime: number;
  duration: number;
  origin?: number;
  offset: number;
  peaks?: number[];
  buffer?: AudioBuffer;
  fadeIn?: number;
  fadeOut?: number;
  sculpt?: WaveSculptState;
}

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
}

export interface PianoRollNote {
  id: string;
  pitch: string;
  midi: number;
  startTime: number;
  duration: number;
  velocity: number;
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
  | 'spatial'
  | 'synth'
  | 'drums'
  | 'sampler'
  | 'filter'
  | 'wclap'
  | 'custom';

export interface Device {
  id: string;
  kind: DeviceKind;
  name: string;
  enabled: boolean;
  bypassed?: boolean;
  preset?: string;
  pluginId?: string;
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
  mode: 'binaural' | 'hoa' | 'stereo';
  binaural: boolean;
  orbitKeyframes: OrbitKeyframe[];
}

export interface AutomationPoint {
  id: string;
  time: number;
  value: number;
  curve?: number;
}

export interface AutomationLane {
  id: string;
  trackId: string;
  param: string;
  mode: 'read' | 'write' | 'touch' | 'latch';
  visible: boolean;
  trimOffset: number;
  points: AutomationPoint[];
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
  type: 'lowshelf' | 'peaking' | 'highshelf' | 'highpass' | 'lowpass';
  freq: number;
  gainDb: number;
  q: number;
  enabled: boolean;
  dynamic?: number;
}

export interface MasterEq {
  enabled: boolean;
  linearPhase: boolean;
  bypassed: boolean;
  bands: EqBand[];
  ceilDb: number;
  driveDb: number;
  widthPct: number;
}

export type WorkbenchTab = 'master' | 'fx' | 'instruments' | 'stage';
export type RightTab = 'create' | 'lyrics' | 'assistant';
export type TypingTarget = 'keys' | 'drums' | null;
export type SpectralMode = 'wave' | 'spec' | 'blend';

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
  pdcSamples: number;
  pdcMs: number;
  cpuLoad: number;
  fftBins: Float32Array;
  trackMeters: Record<string, TrackTelemetry>;
  timestamp: number;
}

export interface DAWTrack {
  id: string;
  stemId?: string;
  name: string;
  layerName?: string;
  stemType?: string;
  type: TrackType;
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
  recordArmed?: boolean;
  sculpt?: WaveSculptState;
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
  masterEq?: MasterEq;
  matchTargetLufs?: number;
  abCompareOriginal?: boolean;
  modRoutes?: ModRoute[];
  automationLanes?: AutomationLane[];
}

export interface ProjectInput {
  stems: Stem[];
  takes: Take[];
  commits: Commit[];
  session?: ProjectSession;
}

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
  masterEq: MasterEq;
  updateMasterEq: (partial: Partial<MasterEq>) => void;
  updateMasterEqBand: (bandId: string, partial: Partial<EqBand>) => void;
  resetMasterEq: () => void;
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
  spectralMode: SpectralMode;
  setSpectralMode: (mode: SpectralMode) => void;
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
  removeAutomationPoint: (trackId: string, param: string, pointId: string) => void;
  setAutomationLaneMode: (trackId: string, param: string, mode: AutomationLane['mode']) => void;
  setAutomationTrim: (trackId: string, param: string, trimOffset: number) => void;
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
  max: 1.3,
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

export const DEFAULT_MASTER_EQ: MasterEq = {
  enabled: true,
  linearPhase: true,
  bypassed: false,
  ceilDb: -1.0,
  driveDb: 0,
  widthPct: 100,
  bands: [
    { id: 'sub', label: 'SUB', type: 'lowshelf', freq: 60, gainDb: 0, q: 0.7, enabled: true },
    { id: 'low', label: 'LOW', type: 'peaking', freq: 200, gainDb: 0, q: 1.0, enabled: true },
    { id: 'pres', label: 'PRES', type: 'peaking', freq: 2500, gainDb: 0, q: 1.1, enabled: true },
    { id: 'air', label: 'AIR', type: 'highshelf', freq: 10000, gainDb: 0, q: 0.7, enabled: true },
  ],
};

export function createDefaultBus(): Bus {
  return { ...DEFAULT_BUS };
}

export function createDefaultSpatial(): Spatial {
  return { ...DEFAULT_SPATIAL, orbitKeyframes: [] };
}

export function createDefaultMasterEq(): MasterEq {
  return {
    ...DEFAULT_MASTER_EQ,
    bands: DEFAULT_MASTER_EQ.bands.map((b) => ({ ...b })),
  };
}

let deviceSeq = 0;

export function createDefaultDevice(kind: DeviceKind, preset?: string): Device {
  deviceSeq += 1;
  const id = `dev-${kind}-${Date.now().toString(36)}-${deviceSeq}`;
  const defaults: Record<DeviceKind, { name: string; params: Record<string, number | string | boolean> }> = {
    sculpt: { name: 'Wave Sculpt', params: { crest: 0, texture: 0, drive: 0, fadeIn: 0, fadeOut: 0 } },
    eq: {
      name: '8-Band EQ',
      params: {
        hpfHz: 30,
        b1Freq: 60, b1Gain: 0, b1Q: 0.7,
        b2Freq: 160, b2Gain: 0, b2Q: 1.0,
        b3Freq: 350, b3Gain: 0, b3Q: 1.1,
        b4Freq: 900, b4Gain: 0, b4Q: 1.0,
        b5Freq: 2200, b5Gain: 0, b5Q: 1.1,
        b6Freq: 4800, b6Gain: 0, b6Q: 1.2,
        b7Freq: 8500, b7Gain: 0, b7Q: 0.9,
        b8Freq: 12000, b8Gain: 0, b8Q: 0.7,
        linearPhase: false,
      },
    },
    comp: {
      name: 'Dynamics Comp',
      params: { mode: 'vca', threshold: -18, ratio: 3.5, attackMs: 10, releaseMs: 120, knee: 6, makeupDb: 0, mix: 1 },
    },
    limiter: {
      name: 'True-Peak Limiter',
      params: { ceilingDb: -1.0, driveDb: 0, releaseMs: 80, oversample: 4, lufsTarget: -14 },
    },
    reverb: {
      name: 'FDN Reverb',
      params: { decay: 2.2, predelayMs: 18, damping: 0.35, size: 0.65, width: 1.0, wet: 0.28, shimmer: 0 },
    },
    delay: {
      name: 'Tempo Delay',
      params: { division: '1/8', timeMs: 350, sync: true, feedback: 0.38, pingPong: true, filterHz: 6500, wet: 0.24 },
    },
    saturator: {
      name: 'Tape Saturator',
      params: { mode: 'tape', drive: 0.25, tone: 0.5, bias: 0, outputDb: 0, wet: 1.0 },
    },
    pitch: {
      name: 'Pitch & Time',
      params: { semitones: 0, cents: 0, formant: 0, stretch: 1.0, scaleLock: false },
    },
    modulator: {
      name: 'Modulator',
      params: { mode: 'lfo', rateHz: 1.5, depth: 0.5, shape: 'sine', sync: true, phase: 0 },
    },
    spatial: {
      name: '3D Spatial',
      params: { azimuth: 0, elevation: 0, distance: 1.0, roomSize: 0.35, spread: 0.5, binaural: true },
    },
    synth: {
      name: 'Poly Synth',
      params: { waveform: 'sawtooth', cutoff: 4200, resonance: 1.2, attack: 0.015, decay: 0.2, sustain: 0.6, release: 0.35, unison: 2, detune: 8 },
    },
    drums: {
      name: 'Drum Synth',
      params: { kit: '909', punch: 0.6, tone: 0.5, swing: 0, drive: 0.15 },
    },
    sampler: {
      name: 'Multi-Zone Sampler',
      params: { mode: 'multizone', pitch: 0, attack: 0.005, release: 0.25, warp: false, grainSizeMs: 60 },
    },
    filter: {
      name: 'Multimode Filter',
      params: { cutoff: 4200, resonance: 1.0, mode: 'lowpass', drive: 0, wet: 1.0 },
    },
    wclap: {
      name: 'WebCLAP Plugin',
      params: { mix: 1.0 },
    },
    custom: {
      name: 'Custom DSP',
      params: { mix: 1.0, p0: 0.5, p1: 0.5, p2: 0.5, p3: 0.5 },
    },
  };
  const spec = defaults[kind];
  return {
    id,
    kind,
    name: spec.name,
    enabled: true,
    bypassed: false,
    ...(preset ? { preset } : {}),
    params: { ...spec.params },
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
  state: Pick<DAWState, 'tracks' | 'sectionEdits' | 'duration'>,
): boolean {
  const master = state.tracks.find((t) => t.id === 'master');
  if (state.sectionEdits.some((e) => isSectionEditModified(e))) return true;
  if (!master) return false;
  const sculpted =
    !isIdentityWaveSculpt(master.sculpt) ||
    master.clips.some((c) => !isIdentityWaveSculpt(c.sculpt));
  if (sculpted) return true;
  if (isMasterClipsModified(master, state.duration)) return true;
  if (isTrackFxModified(master)) return true;
  if (isTrackDevicesModified(master)) return true;
  if (isTrackBusModified(master)) return true;
  if (isTrackMixerModified(master)) return true;
  return false;
}

export function isTrackSynthModified(track?: DAWTrack | null): boolean {
  if (!track) return false;
  if (track.type === 'pianoroll') {
    return (
      (track.pianoRollNotes?.length ?? 0) > 0 ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  if (track.type === 'sequencer' || (track.type === 'stem' && Boolean(track.versions?.length))) {
    return (
      Boolean(track.sequencerVoices?.some((v) => v.steps.some(Boolean))) ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  if (track.type === 'strudel') {
    return (
      Boolean(track.strudelCode && track.strudelCode.trim().length > 0) ||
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
  source: 'scribe' | 'aligned';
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
  const lyricsAlignment =
    takes
      .map(
        (t) =>
          (t.provenance?.parameters as Record<string, unknown> | undefined)?.lyricsAlignment as
            | ProvenanceAlignment
            | undefined,
      )
      .find(
        (a): a is ProvenanceAlignment =>
          Boolean(a && Array.isArray(a.lines) && a.lines.some((l) => typeof l?.start === 'number')),
      ) ?? null;

  return {
    baseTake,
    bpm,
    keyScale,
    stylePrompt,
    lyrics,
    lyricsAlignment,
  };
}
