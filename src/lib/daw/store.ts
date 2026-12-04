import { api, watch } from '../api';
import { openGate } from '../gate';
import { toast } from 'sonner';
import { create } from 'zustand';
import { dawEngine } from './engine';
import { bus } from '../bus';
import { isBase, preview, interval, source, clips, sourceInterval, retained, masterArrangement, pending, isLayerTake, layerTrackName, isFullSongRemixTake, isMasterTargetTake } from './takes';
import type { Project } from '../cache';
import { DRUM_STEPS } from './notes';
import {
  type WaveSculptState,
  createDefaultWaveSculpt,
  extractBipolarPeaksFromUrl,
  extractPeaksFromUrl,
  isIdentityWaveSculpt,
  readPeaks,
  seedResolvedPeaks,
} from './peaks';
import {
  buildPastedLayerClips,
  carveClips,
  copyClipsInRange,
  stripClipBuffer,
  type ClipboardSegment,
} from './clips';
import type { AlignedLine, AlignedWord, LyricsAlignment } from '../lyrics';

export type { AlignedLine, AlignedWord, LyricsAlignment, ClipboardSegment };

export interface StemRefreshTask {
  taskId: string;
  task?: string;
  stemType?: string;
  status?: string;
  userAddress?: string;
  stems?: any[];
}

export interface SectionEditRegion {
  id: string;
  region: { start: number; end: number };
  volume: number;       // linear 0.0 to 2.0 (1.0 = unity)
  pan: number;          // -1.0 to 1.0
  fx: DSPFxConfig;
  sculpt?: WaveSculptState;
}

export interface HistorySnapshot {
  tracks: DAWTrack[];
  localTakes: Take[];
  bpm: number;
  originals: { start: number; end: number }[];
  selection: { start: number; end: number } | null;
  duration: number;
  sectionEdits: SectionEditRegion[];
  sectionGain: number;
  sectionLow: number;
  sectionMid: number;
  sectionHigh: number;
  serverMasterTakeId?: string | null;
}

export function mergeIntervals(intervals: { start: number; end: number }[]): { start: number; end: number }[] {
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

function getActiveMasterTakeId(state: Pick<DAWState, 'tracks' | 'takes'>): string | null {
  const activeBase = state.takes.find((t) => isMasterTargetTake(t) && t.is_active);
  if (activeBase) return activeBase.id;
  const masterTrack = state.tracks.find((t) => t.id === 'master');
  return masterTrack?.activeTakeId ?? null;
}

const MAX_HISTORY = 30;
const PASTE_LAYER_COLORS = ['#ff00a0', '#00ccff', '#ffaa00', '#c084fc', '#00ff41'] as const;
let pasteLayerSeq = 0;
let sectionEditSeq = 0;
let historyApplying = false;
let historySkipNextPassive = false;
let lastPassivePushAt = 0;

function cloneTracksSafe(tracks: DAWTrack[]): DAWTrack[] {
  return tracks.map((t) => {
    const cleanClips = (t.clips ?? []).map(stripClipBuffer);
    return structuredClone({ ...t, clips: cleanClips });
  });
}

function captureHistorySnapshot(state: DAWState): HistorySnapshot {
  return {
    tracks: cloneTracksSafe(state.tracks),
    localTakes: structuredClone(state.takes.filter((t) => t.id.startsWith('paste-'))),
    bpm: state.bpm,
    originals: mergeIntervals(state.originals),
    selection: state.selection ? { ...state.selection } : null,
    duration: state.duration,
    sectionEdits: structuredClone(state.sectionEdits),
    sectionGain: state.sectionGain,
    sectionLow: state.sectionLow,
    sectionMid: state.sectionMid,
    sectionHigh: state.sectionHigh,
    serverMasterTakeId: getActiveMasterTakeId(state),
  };
}

function syncLocalSnapshotAfterServerSwitch(
  snap: HistorySnapshot,
  getState: () => DAWState,
  setState: (partial: Partial<DAWState>) => void,
) {
  const cur = getState();
  const hadLocalPaste = cur.tracks.some((t) => t.id.startsWith('paste-')) || cur.takes.some((t) => t.id.startsWith('paste-'));
  const hasLocalPasteRestore = (snap.localTakes?.length ?? 0) > 0;
  const hasSectionEditsRestore = (snap.sectionEdits?.length ?? 0) > 0 || cur.sectionEdits.length > 0;
  if (!hadLocalPaste && !hasLocalPasteRestore && !hasSectionEditsRestore) return;
  historyApplying = true;
  try {
    const localTakes = structuredClone(snap.localTakes ?? []);
    const localIds = new Set(localTakes.map((t) => t.id));
    const restoredLocalTracks = cloneTracksSafe(snap.tracks).filter((t) => localIds.has(t.id));
    for (const stale of cur.tracks) {
      if (stale.id.startsWith('paste-') && !localIds.has(stale.id)) {
        dawEngine.disposeTrack(stale.id);
      }
    }
    const restoredSectionEdits = structuredClone(snap.sectionEdits ?? []);
    const localOriginals = hasLocalPasteRestore
      ? mergeIntervals(snap.originals).filter((r) =>
          restoredLocalTracks.some((t) =>
            !(t.mixer?.muted ?? t.muted) &&
            t.clips.some((c) => c.startTime < r.end && c.startTime + c.duration > r.start),
          ),
        )
      : [];
    const nextTracks = [
      ...cur.tracks.filter((t) => !t.id.startsWith('paste-')),
      ...restoredLocalTracks,
    ];
    setState({
      takes: [...cur.takes.filter((t) => !t.id.startsWith('paste-')), ...localTakes],
      tracks: nextTracks,
      originals: localOriginals,
      sectionEdits: restoredSectionEdits,
    });
    for (const lt of restoredLocalTracks) {
      dawEngine.syncTrackClips(lt);
      dawEngine.updateTrackMixer(lt.id, lt.mixer as any);
    }
    dawEngine.syncOriginals();
    dawEngine.syncSectionEdits(restoredSectionEdits);
    if (restoredSectionEdits.some((e) => Boolean(e.sculpt)) || cur.sectionEdits.some((e) => Boolean(e.sculpt))) {
      dawEngine.applyTrackSculpt('master');
    }
  } finally {
    historyApplying = false;
  }
}

export type TrackType = 'stem' | 'sample' | 'sequencer' | 'pianoroll' | 'strudel';

export interface DAWClip {
  id: string;
  name: string;
  url: string;
  startTime: number;    // Timeline start in seconds
  duration: number;     // Clip duration in seconds
  origin?: number;
  offset: number;       // Offset into source audio
  peaks?: number[];
  buffer?: AudioBuffer;
  fadeIn?: number;      // Fade in time in seconds
  fadeOut?: number;     // Fade out time in seconds
  sculpt?: WaveSculptState;
}

export function snapTime(time: number, bpm: number, grid: string, triplet?: boolean): number {
  const secondsPerBeat = 60 / (bpm || 120);
  let stepSec = secondsPerBeat / 4; // default 1/16
  if (grid === '1/4') stepSec = secondsPerBeat;
  else if (grid === '1/8') stepSec = secondsPerBeat / 2;
  else if (grid === '1/16') stepSec = secondsPerBeat / 4;
  else if (grid === '1/32') stepSec = secondsPerBeat / 8;
  if (triplet) stepSec = (stepSec * 2) / 3;
  return Math.round(time / stepSec) * stepSec;
}

export interface SequencerVoice {
  name: string;
  steps: boolean[];     // 16 steps
  velocity: number[];   // 16 velocities (0.0 - 1.0)
  muted: boolean;
}

export interface PianoRollNote {
  id: string;
  pitch: string;        // e.g. "C4", "F#3"
  midi: number;         // 60 = C4
  startTime: number;    // Sixteenth-note steps
  duration: number;     // Sixteenth-note steps
  velocity: number;     // 0.0 - 1.0
}

export interface DSPFxConfig {
  eq: {
    enabled: boolean;
    low: number;        // -12 to +12 dB
    mid: number;        // -12 to +12 dB
    high: number;       // -12 to +12 dB
  };
  compressor: {
    enabled: boolean;
    threshold: number;  // -60 to 0 dB
    ratio: number;      // 1 to 20
    attack: number;     // 0.001 to 1s
    release: number;    // 0.01 to 1s
  };
  reverb: {
    enabled: boolean;
    decay: number;      // 0.1 to 10s
    wet: number;        // 0 to 1
  };
  delay: {
    enabled: boolean;
    delayTime: number;  // 0.05 to 1s
    feedback: number;   // 0 to 0.95
    wet: number;        // 0 to 1
  };
  distortion: {
    enabled: boolean;
    drive: number;      // 0 to 1
    wet: number;        // 0 to 1
  };
  chorus: {
    enabled: boolean;
    rate: number;       // 0.1 to 10 Hz
    depth: number;      // 0 to 1
    wet: number;        // 0 to 1
  };
  filter: {
    enabled: boolean;
    cutoff: number;     // 20 to 20000 Hz
    resonance: number;  // 0.1 to 20
    type: 'lowpass' | 'highpass' | 'bandpass';
  };
  spatial: {
    enabled: boolean;
    azimuth: number;    // -180 to 180 deg
    elevation: number;  // -90 to 90 deg
    distance: number;   // 0.1 to 10 m
  };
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

export interface DAWTrack {
  id: string;
  stemId?: string;
  name: string;
  layerName?: string;
  stemType?: string;
  type: TrackType;
  color: string;
  volume: number;       // 0.0 to 1.2
  pan: number;          // -1.0 to 1.0
  muted: boolean;
  solo: boolean;
  mixer?: { volume: number; pan: number; muted: boolean; solo: boolean };
  fx: DSPFxConfig;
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
  provenance?: { taskId?: string; target?: string; layerName?: string; region?: { start: number; end: number } | null; regions?: { start: number; end: number }[]; audioOffset?: number; outputDuration?: number | null; sourceTakeId?: string | null; targetStemId?: string | null; mergedInto?: string; parameters?: Record<string, any> };
}

export interface Commit {
  id: string;
  song_id: string;
  user_address: string;
  parent_commit_id?: string | null;
  message: string;
  created_at: string;
  timeline_snapshot?: { action?: string; activeTakeId?: string; provenance?: { target?: string; region?: { start: number; end: number } | null };[key: string]: unknown };
}

export type DAWView = 'timeline' | 'sequencer' | 'pianoroll' | 'strudel' | 'mixer' | 'ai-lab' | 'history' | 'sample';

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
  lyricsAlignment?: LyricsAlignment | null;
  timeSignature: [number, number];
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  snapToGrid: boolean;
  gridSnap: string;

  // Editing selection (range pincher)
  selection: { start: number; end: number } | null;
  sectionEdits: SectionEditRegion[];
  sectionGain: number;
  sectionLow: number;
  sectionMid: number;
  sectionHigh: number;
  originalMasterUrl: string | null;
  originals: { start: number; end: number }[];
  operations: { id: string; task: string; status: 'submitting' | 'pending' | 'processing' | 'ready' | 'error'; progress?: number; error?: string; stemId?: string; isolate?: boolean }[];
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
  carveSelection: (trackId?: string) => boolean;
  copySelection: (trackId?: string) => boolean;
  cutSelection: (trackId?: string) => boolean;
  pasteClipboard: (targetTime?: number, trackId?: string, overlay?: boolean) => boolean;
  moveClip: (trackId: string, clipId: string, newStartTime: number) => void;

  // Actions
  initProject: (songId: string, songTitle: string, duration: number, masterUrl: string, project?: Pick<Project, 'stems' | 'takes' | 'commits' | 'session'>) => void;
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
  updateSectionMixer: (partial: Partial<Pick<SectionEditRegion, 'volume' | 'pan'>>) => void;
  updateSectionFx: <K extends keyof DSPFxConfig>(fxKey: K, partial: Partial<DSPFxConfig[K]>) => void;
  updateSectionSculpt: (updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState)) => void;
  resetSectionEdit: (region?: { start: number; end: number }) => void;
  resetMasterEdits: () => void;
  mergeMasterEdits: () => Promise<void>;
  setSectionGain: (gain: number) => void;
  setSectionTone: (low: number, mid: number, high: number) => void;
  extractCurrentSection: (retry?: boolean) => Promise<Take | null>;
  revertToOriginalMaster: () => Promise<void>;
  setSelectedTrackId: (trackId: string) => void;
  setActiveView: (view: DAWView) => void;
  setSculptMode: (mode: 'granular' | 'curve') => void;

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

const STEM_COLORS: Record<string, string> = {
  vocals: '#00ffff',
  vocal: '#00ffff',
  backing_vocals: '#38bdf8',
  'backing vocals': '#38bdf8',
  drums: '#ff0055',
  drum: '#ff0055',
  percussion: '#fb7185',
  bass: '#ffaa00',
  instrumental: '#00ff66',
  synth: '#9933ff',
  lead: '#ec4899',
  guitar: '#f59e0b',
  keyboard: '#a855f7',
  strings: '#10b981',
  brass: '#eab308',
  woodwinds: '#14b8a6',
  fx: '#ec4899',
  other: '#38bdf8',
};

function getStemTrackColor(name: string): string {
  const lower = (name || 'stem').toLowerCase().trim();
  return STEM_COLORS[lower] || STEM_COLORS[lower.replace(/\s+/g, '_')] || '#00ffff';
}

function formatLayerDisplayName(layerName: string): string {
  return layerName
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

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

export function createDefaultSectionEdit(
  region: { start: number; end: number },
  id?: string,
): SectionEditRegion {
  sectionEditSeq += 1;
  return {
    id: id ?? `sec-${Date.now().toString(36)}-${sectionEditSeq}`,
    region: {
      start: Number(Math.max(0, region.start).toFixed(3)),
      end: Number(Math.max(region.start, region.end).toFixed(3)),
    },
    volume: 1.0,
    pan: 0,
    fx: JSON.parse(JSON.stringify(DEFAULT_FX)),
  };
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
    (Math.abs(fx.eq.low) > 0.05 || Math.abs(fx.eq.mid) > 0.05 || Math.abs(fx.eq.high) > 0.05)
  );
  const dspModified = Boolean(
    eqModified ||
    fx?.compressor?.enabled ||
    fx?.reverb?.enabled ||
    fx?.delay?.enabled ||
    fx?.distortion?.enabled ||
    fx?.chorus?.enabled ||
    fx?.filter?.enabled ||
    fx?.spatial?.enabled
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

export function trimSectionEditsForRange(
  sectionEdits: SectionEditRegion[],
  cutStart: number,
  cutEnd: number,
  duration: number,
): SectionEditRegion[] {
  if (cutEnd <= cutStart + 0.01 || sectionEdits.length === 0) return sectionEdits;
  const dur = duration > 0 ? duration : 60;
  const result: SectionEditRegion[] = [];
  for (const edit of sectionEdits) {
    const { start, end } = edit.region;
    if (end <= cutStart + 0.01 || start >= cutEnd - 0.01) {
      result.push(edit);
      continue;
    }
    if (start < cutStart - 0.05) {
      const leftRegion = { start, end: Number(cutStart.toFixed(3)) };
      const leftSculpt = edit.sculpt
        ? {
            ...structuredClone(edit.sculpt),
            region: [
              Math.max(0, Math.min(1, leftRegion.start / dur)),
              Math.max(0, Math.min(1, leftRegion.end / dur)),
            ] as [number, number],
          }
        : undefined;
      result.push({
        ...structuredClone(edit),
        region: leftRegion,
        ...(leftSculpt ? { sculpt: leftSculpt } : {}),
      });
    }
    if (end > cutEnd + 0.05) {
      sectionEditSeq += 1;
      const rightRegion = { start: Number(cutEnd.toFixed(3)), end };
      const rightSculpt = edit.sculpt
        ? {
            ...structuredClone(edit.sculpt),
            region: [
              Math.max(0, Math.min(1, rightRegion.start / dur)),
              Math.max(0, Math.min(1, rightRegion.end / dur)),
            ] as [number, number],
          }
        : undefined;
      result.push({
        ...structuredClone(edit),
        id: `sec-${Date.now().toString(36)}-${sectionEditSeq}`,
        region: rightRegion,
        ...(rightSculpt ? { sculpt: rightSculpt } : {}),
      });
    }
  }
  return result.sort((a, b) => a.region.start - b.region.start);
}

function upsertSectionEdit(
  sectionEdits: SectionEditRegion[],
  selection: { start: number; end: number },
  duration: number,
  updater: (base: SectionEditRegion) => SectionEditRegion,
): SectionEditRegion[] {
  const start = Number(Math.max(0, selection.start).toFixed(3));
  const end = Number(Math.max(start, selection.end).toFixed(3));
  if (end <= start + 0.01) return sectionEdits;
  const dur = duration > 0 ? duration : 60;

  const exactIdx = sectionEdits.findIndex(
    (e) => Math.abs(e.region.start - start) <= 0.05 && Math.abs(e.region.end - end) <= 0.05,
  );
  if (exactIdx >= 0) {
    const existing = structuredClone(sectionEdits[exactIdx]);
    const updated = updater({
      ...existing,
      region: { start, end },
    });
    const next = [...sectionEdits];
    if (isSectionEditModified(updated)) {
      next[exactIdx] = updated;
    } else {
      next.splice(exactIdx, 1);
    }
    return next.sort((a, b) => a.region.start - b.region.start);
  }

  const enclosing = sectionEdits.find(
    (e) => e.region.start <= start + 0.05 && e.region.end >= end - 0.05,
  );
  const seedBase: SectionEditRegion = enclosing
    ? (() => {
        const cloned = structuredClone(enclosing);
        sectionEditSeq += 1;
        return {
          ...cloned,
          id: `sec-${Date.now().toString(36)}-${sectionEditSeq}`,
          region: { start, end },
          ...(cloned.sculpt
            ? {
                sculpt: {
                  ...cloned.sculpt,
                  region: [
                    Math.max(0, Math.min(1, start / dur)),
                    Math.max(0, Math.min(1, end / dur)),
                  ] as [number, number],
                },
              }
            : {}),
        };
      })()
    : createDefaultSectionEdit({ start, end });

  const updated = updater(seedBase);
  const trimmed = trimSectionEditsForRange(sectionEdits, start, end, dur);
  if (isSectionEditModified(updated)) {
    trimmed.push(updated);
  }
  return trimmed.sort((a, b) => a.region.start - b.region.start);
}

export function isMasterClipsModified(master: DAWTrack | undefined, duration: number): boolean {
  if (!master) return false;
  if (master.clips.length !== 1) return true;
  const c = master.clips[0];
  if (c.startTime > 0.02 || (c.offset ?? 0) > 0.02) return true;
  if (duration > 0 && Math.abs(c.duration - duration) > 0.15) return true;
  return false;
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
  if (isTrackMixerModified(master)) return true;
  return false;
}

export function isTrackMixerModified(track?: DAWTrack | null): boolean {
  if (!track) return false;
  const defaultVol = 1.0;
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
    fx.spatial?.enabled
  );
}

function synthVersionHasContent(v?: Partial<SynthTrackVersion> | null): boolean {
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

export function isTrackSynthModified(track?: DAWTrack | null): boolean {
  if (!track) return false;
  if (track.type === 'pianoroll') {
    return (track.pianoRollNotes?.length ?? 0) > 0 || Boolean(track.versions?.some(synthVersionHasContent));
  }
  if (track.type === 'sequencer' || (track.type === 'stem' && Boolean(track.versions?.length))) {
    return (
      Boolean(track.sequencerVoices?.some((v) => v.steps.some(Boolean))) ||
      Boolean(track.versions?.some(synthVersionHasContent))
    );
  }
  if (track.type === 'strudel') {
    return Boolean(track.strudelCode && track.strudelCode.trim().length > 0) || Boolean(track.versions?.some(synthVersionHasContent));
  }
  return false;
}

export const DEFAULT_SEQUENCER_VOICES: SequencerVoice[] = [
  { name: 'KICK', steps: new Array(DRUM_STEPS).fill(false), velocity: new Array(DRUM_STEPS).fill(0.9), muted: false },
  { name: 'SNARE', steps: new Array(DRUM_STEPS).fill(false), velocity: new Array(DRUM_STEPS).fill(0.8), muted: false },
  { name: 'CLAP', steps: new Array(DRUM_STEPS).fill(false), velocity: new Array(DRUM_STEPS).fill(0.85), muted: false },
  { name: 'HI-HAT', steps: new Array(DRUM_STEPS).fill(false), velocity: new Array(DRUM_STEPS).fill(0.7), muted: false },
  { name: 'PERC', steps: new Array(DRUM_STEPS).fill(false), velocity: new Array(DRUM_STEPS).fill(0.75), muted: false },
];

function syncActiveSynthVersion(track: DAWTrack): DAWTrack {
  if (!track.versions || track.versions.length === 0) return track;
  const activeId = track.activeVersionId || track.versions[track.versions.length - 1].id;
  return {
    ...track,
    activeVersionId: activeId,
    versions: track.versions.map((v) =>
      v.id === activeId
        ? {
          ...v,
          sequencerVoices: track.sequencerVoices ? JSON.parse(JSON.stringify(track.sequencerVoices)) : v.sequencerVoices,
          pianoRollNotes: track.pianoRollNotes ? JSON.parse(JSON.stringify(track.pianoRollNotes)) : v.pianoRollNotes,
          strudelCode: track.strudelCode ?? v.strudelCode,
        }
        : v
    ),
  };
}

function consolidateCanonicalTracks(tracks: DAWTrack[], resetSynthMount = false): DAWTrack[] {
  const result: DAWTrack[] = [];
  const drumStemIdx = tracks.findIndex(
    (t) =>
      t.type === 'stem' &&
      (t.layerName || t.stemType || t.name).toLowerCase().includes('drum')
  );
  const seqTracks = tracks.filter((t) => t.type === 'sequencer');

  const mergeVersionLists = (
    a: SynthTrackVersion[] | undefined,
    b: SynthTrackVersion[] | undefined
  ): SynthTrackVersion[] => {
    const map = new Map<string, SynthTrackVersion>();
    for (const v of a ?? []) map.set(v.id, v);
    for (const v of b ?? []) {
      if (!map.has(v.id)) map.set(v.id, v);
    }
    return Array.from(map.values()).map((v, idx) => ({
      ...v,
      versionNumber: idx + 1,
      number: idx + 1,
    }));
  };

  let mergedSeqVersions: SynthTrackVersion[] = [];
  let mergedSeqVoices: SequencerVoice[] | undefined;
  let mergedSeqActiveVerId: string | undefined;

  if (drumStemIdx >= 0 && seqTracks.length > 0) {
    for (const st of seqTracks) {
      const stVers =
        st.versions && st.versions.length > 0
          ? st.versions
          : st.sequencerVoices
            ? [
              {
                id: `ver-sequencer-1`,
                versionNumber: 1,
                number: 1,
                createdAt: new Date().toISOString(),
                sequencerVoices: st.sequencerVoices,
              },
            ]
            : [];
      mergedSeqVersions = mergeVersionLists(mergedSeqVersions, stVers);
      if (st.sequencerVoices) mergedSeqVoices = st.sequencerVoices;
      if (st.activeVersionId) mergedSeqActiveVerId = st.activeVersionId;
      dawEngine.disposeTrack(st.id);
    }
  }

  const seenSynthType = new Map<string, number>();
  const seenStemCategory = new Map<string, number>();
  const canonicalStemCategories = new Set(['vocals', 'drums', 'bass', 'other', 'instrumental']);

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (drumStemIdx >= 0 && t.type === 'sequencer') {
      continue;
    }
    if (i === drumStemIdx && seqTracks.length > 0) {
      const combinedVersions = mergeVersionLists(t.versions, mergedSeqVersions);
      const keepOnOrg = resetSynthMount || !t.activeVersionId;
      seenStemCategory.set('drums', result.length);
      result.push({
        ...t,
        versions: combinedVersions.length > 0 ? combinedVersions : t.versions,
        sequencerVoices: t.sequencerVoices ?? mergedSeqVoices,
        activeVersionId: keepOnOrg ? undefined : (t.activeVersionId ?? mergedSeqActiveVerId),
        activeVersionTakeId: keepOnOrg
          ? (t.activeVersionTakeId && !t.activeVersionTakeId.startsWith('ver-') ? t.activeVersionTakeId : (combinedVersions.length > 0 ? 'ORG' : null))
          : (t.activeVersionTakeId ?? mergedSeqActiveVerId ?? null),
      });
      continue;
    }

    if (
      t.id !== 'master' &&
      t.id !== t.activeTakeId &&
      (t.type === 'stem' || t.type === 'sample')
    ) {
      const cat = (t.stemType || t.layerName || t.name || '').toLowerCase().trim();
      const normCat = cat.includes('drum') ? 'drums' : cat;
      if (canonicalStemCategories.has(normCat)) {
        const prevStemIdx = seenStemCategory.get(normCat);
        if (prevStemIdx !== undefined) {
          const prev = result[prevStemIdx];
          if (t.versions?.length) {
            const combined = mergeVersionLists(prev.versions, t.versions);
            result[prevStemIdx] = {
              ...prev,
              versions: combined,
              sequencerVoices: prev.sequencerVoices ?? t.sequencerVoices,
            };
          }
          if (prev.id !== t.id) dawEngine.disposeTrack(t.id);
          continue;
        }
        seenStemCategory.set(normCat, result.length);
      }
    }

    if (t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel') {
      const baseVersions: SynthTrackVersion[] =
        t.versions && t.versions.length > 0
          ? t.versions
          : [
            {
              id: `ver-${t.type}-1`,
              versionNumber: 1,
              number: 1,
              createdAt: new Date().toISOString(),
              sequencerVoices: t.sequencerVoices,
              pianoRollNotes: t.pianoRollNotes,
              strudelCode: t.strudelCode,
            },
          ];

      const prevIdx = seenSynthType.get(t.type);
      if (prevIdx !== undefined) {
        const prev = result[prevIdx];
        const combined = mergeVersionLists(prev.versions, baseVersions);
        if (prev.id !== t.id) dawEngine.disposeTrack(t.id);
        result[prevIdx] = {
          ...prev,
          versions: combined,
          activeVersionId: prev.activeVersionId || combined[combined.length - 1]?.id,
        };
        continue;
      }

      const normalized: DAWTrack = {
        ...t,
        id: t.id.startsWith('synth-') ? t.id : `synth-${t.type}`,
        name: t.type === 'pianoroll' ? 'Keys' : t.type === 'sequencer' ? 'Drums' : 'Code',
        versions: baseVersions,
        activeVersionId: t.activeVersionId || baseVersions[baseVersions.length - 1].id,
        ...(resetSynthMount
          ? {
            mounted: false,
            isWip: true,
            muted: true,
            solo: false,
            mixer: {
              volume: t.mixer?.volume ?? t.volume ?? 1.0,
              pan: t.mixer?.pan ?? t.pan ?? 0,
              muted: true,
              solo: false,
            },
          }
          : {}),
      };
      seenSynthType.set(t.type, result.length);
      result.push(normalized);
      continue;
    }

    result.push(t);
  }

  return result;
}

const stemRefreshControllers = new Map<string, AbortController>();

function abortStemRefreshWatchers() {
  for (const controller of stemRefreshControllers.values()) {
    controller.abort();
  }
  stemRefreshControllers.clear();
}

export const useDawStore = create<DAWState>((set, get) => ({
  songId: '',
  songTitle: '',
  tracks: [],
  selectedTrackId: 'master',
  activeView: 'timeline',
  sculptMode: 'granular',
  setSculptMode: (sculptMode) => set({ sculptMode }),

  isPlaying: false,
  playhead: 0,
  duration: 60,
  bpm: 128,
  bpmSource: 'unknown',
  timeSignature: [4, 4],
  loop: false,
  loopStart: 0,
  loopEnd: 30,
  snapToGrid: true,
  gridSnap: '1/16',
  setSnapToGrid: (snapToGrid) => set({ snapToGrid }),
  setGridSnap: (gridSnap) => set({ gridSnap }),

  selection: null,
  sectionEdits: [],
  sectionGain: 0,
  sectionLow: 0,
  sectionMid: 0,
  sectionHigh: 0,
  originalMasterUrl: null,
  originals: [],
  operations: [],
  auditionId: null,
  legoContextTrackIds: [],
  takes: [],
  commits: [],
  past: [],
  future: [],
  clipboard: null,
  anchor: null,
  sequencerSteps: {} as Record<string, number>,

  pushHistory: () => {
    const snap = captureHistorySnapshot(get());
    historySkipNextPassive = true;
    set((state) => ({
      past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
      future: [],
    }));
  },

  recordPassiveHistory: (previous) => {
    if (historyApplying) return;
    if (historySkipNextPassive) {
      historySkipNextPassive = false;
      return;
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const state = get();
    if (now - lastPassivePushAt > 400 || state.past.length === 0) {
      const snap = captureHistorySnapshot(previous);
      set({
        past: [...state.past.slice(-(MAX_HISTORY - 1)), snap],
        future: [],
      });
    } else if (state.future.length > 0) {
      set({ future: [] });
    }
    lastPassivePushAt = now;
  },

  clearHistory: () => {
    historySkipNextPassive = false;
    lastPassivePushAt = 0;
    set({ past: [], future: [] });
  },

  undo: () => {
    const state = get();
    if (state.past.length === 0) return false;
    const prevSnap = state.past[state.past.length - 1];
    const currentSnap = captureHistorySnapshot(state);
    const currentMasterTakeId = getActiveMasterTakeId(state);
    const targetMasterTakeId = prevSnap.serverMasterTakeId ?? null;
    const isServerMasterSwitch = Boolean(
      targetMasterTakeId &&
      currentMasterTakeId &&
      targetMasterTakeId !== currentMasterTakeId &&
      state.takes.some((t) => t.id === targetMasterTakeId),
    );

    if (isServerMasterSwitch && targetMasterTakeId) {
      historyApplying = true;
      try {
        set({
          past: state.past.slice(0, -1),
          future: [...state.future.slice(-(MAX_HISTORY - 1)), currentSnap],
        });
      } finally {
        historyApplying = false;
      }
      void get().activateTake(targetMasterTakeId, 'base', true).then(() => {
        syncLocalSnapshotAfterServerSwitch(prevSnap, get, set);
      });
      return true;
    }

    historyApplying = true;
    try {
      const serverTakes = state.takes.filter((t) => !t.id.startsWith('paste-'));
      const restoredTakes = [...serverTakes, ...structuredClone(prevSnap.localTakes ?? [])];
      const validTakeIds = new Set(restoredTakes.map((t) => t.id));
      const restoredTracks = cloneTracksSafe(prevSnap.tracks).filter(
        (t) => t.id === 'master' || t.id !== t.activeTakeId || validTakeIds.has(t.id),
      );
      const restoredSectionEdits = structuredClone(prevSnap.sectionEdits ?? []);
      const restoredOriginals = mergeIntervals(prevSnap.originals);
      set({
        tracks: restoredTracks,
        takes: restoredTakes,
        bpm: prevSnap.bpm,
        originals: restoredOriginals,
        selection: prevSnap.selection ? { ...prevSnap.selection } : null,
        duration: prevSnap.duration,
        sectionEdits: restoredSectionEdits,
        sectionGain: prevSnap.sectionGain,
        sectionLow: prevSnap.sectionLow,
        sectionMid: prevSnap.sectionMid,
        sectionHigh: prevSnap.sectionHigh,
        past: state.past.slice(0, -1),
        future: [...state.future.slice(-(MAX_HISTORY - 1)), currentSnap],
        anchor: null,
      });
      dawEngine.syncAllTracks(restoredTracks, prevSnap.bpm);
      dawEngine.syncOriginals();
      dawEngine.syncSectionEdits(restoredSectionEdits);
      dawEngine.applyTrackSculpt('master');
    } finally {
      historyApplying = false;
    }
    return true;
  },

  redo: () => {
    const state = get();
    if (state.future.length === 0) return false;
    const nextSnap = state.future[state.future.length - 1];
    const currentSnap = captureHistorySnapshot(state);
    const currentMasterTakeId = getActiveMasterTakeId(state);
    const targetMasterTakeId = nextSnap.serverMasterTakeId ?? null;
    const isServerMasterSwitch = Boolean(
      targetMasterTakeId &&
      currentMasterTakeId &&
      targetMasterTakeId !== currentMasterTakeId &&
      state.takes.some((t) => t.id === targetMasterTakeId),
    );

    if (isServerMasterSwitch && targetMasterTakeId) {
      historyApplying = true;
      try {
        set({
          past: [...state.past.slice(-(MAX_HISTORY - 1)), currentSnap],
          future: state.future.slice(0, -1),
        });
      } finally {
        historyApplying = false;
      }
      void get().activateTake(targetMasterTakeId, 'base', true).then(() => {
        syncLocalSnapshotAfterServerSwitch(nextSnap, get, set);
      });
      return true;
    }

    historyApplying = true;
    try {
      const serverTakes = state.takes.filter((t) => !t.id.startsWith('paste-'));
      const restoredTakes = [...serverTakes, ...structuredClone(nextSnap.localTakes ?? [])];
      const validTakeIds = new Set(restoredTakes.map((t) => t.id));
      const restoredTracks = cloneTracksSafe(nextSnap.tracks).filter(
        (t) => t.id === 'master' || t.id !== t.activeTakeId || validTakeIds.has(t.id),
      );
      const restoredSectionEdits = structuredClone(nextSnap.sectionEdits ?? []);
      const restoredOriginals = mergeIntervals(nextSnap.originals);
      set({
        tracks: restoredTracks,
        takes: restoredTakes,
        bpm: nextSnap.bpm,
        originals: restoredOriginals,
        selection: nextSnap.selection ? { ...nextSnap.selection } : null,
        duration: nextSnap.duration,
        sectionEdits: restoredSectionEdits,
        sectionGain: nextSnap.sectionGain,
        sectionLow: nextSnap.sectionLow,
        sectionMid: nextSnap.sectionMid,
        sectionHigh: nextSnap.sectionHigh,
        past: [...state.past.slice(-(MAX_HISTORY - 1)), currentSnap],
        future: state.future.slice(0, -1),
        anchor: null,
      });
      dawEngine.syncAllTracks(restoredTracks, nextSnap.bpm);
      dawEngine.syncOriginals();
      dawEngine.syncSectionEdits(restoredSectionEdits);
      dawEngine.applyTrackSculpt('master');
    } finally {
      historyApplying = false;
    }
    return true;
  },

  carveSelection: (trackId) => {
    const state = get();
    const sel = state.selection;
    if (!sel || sel.end <= sel.start + 0.01) return false;
    const targetId = trackId || state.selectedTrackId || 'master';
    const targetTrack = state.tracks.find((t) => t.id === targetId);
    if (!targetTrack || targetTrack.clips.length === 0) return false;

    const carved = carveClips(targetTrack.clips, sel.start, sel.end);
    const nextSectionEdits =
      targetId === 'master'
        ? trimSectionEditsForRange(state.sectionEdits, sel.start, sel.end, state.duration)
        : state.sectionEdits;
    state.pushHistory();
    set((s) => ({
      tracks: s.tracks.map((t) => (t.id === targetId ? { ...t, clips: carved } : t)),
      selection: null,
      sectionEdits: nextSectionEdits,
      playhead: sel.start,
      anchor: null,
    }));
    if (targetId === 'master') {
      dawEngine.syncSectionEdits(nextSectionEdits);
    }
    const updated = get().tracks.find((t) => t.id === targetId);
    if (updated) {
      dawEngine.syncTrackClips(updated);
      dawEngine.updateTrackMixer(updated.id);
    }
    dawEngine.seek(sel.start);
    return true;
  },

  copySelection: (trackId) => {
    const state = get();
    const sel = state.selection;
    if (!sel || sel.end <= sel.start + 0.01) return false;
    const targetId = trackId || state.selectedTrackId || 'master';
    const targetTrack = state.tracks.find((t) => t.id === targetId);
    if (!targetTrack || targetTrack.clips.length === 0) return false;

    const copied = copyClipsInRange(targetId, targetTrack.clips, sel.start, sel.end);
    if (!copied) return false;
    set({ clipboard: copied, anchor: null });
    return true;
  },

  cutSelection: (trackId) => {
    const state = get();
    const sel = state.selection;
    if (!sel || sel.end <= sel.start + 0.01) return false;
    const targetId = trackId || state.selectedTrackId || 'master';
    const targetTrack = state.tracks.find((t) => t.id === targetId);
    if (!targetTrack || targetTrack.clips.length === 0) return false;

    const copied = copyClipsInRange(targetId, targetTrack.clips, sel.start, sel.end);
    const carved = carveClips(targetTrack.clips, sel.start, sel.end);
    const nextSectionEdits =
      targetId === 'master'
        ? trimSectionEditsForRange(state.sectionEdits, sel.start, sel.end, state.duration)
        : state.sectionEdits;
    state.pushHistory();
    set((s) => ({
      clipboard: copied ?? s.clipboard,
      tracks: s.tracks.map((t) => (t.id === targetId ? { ...t, clips: carved } : t)),
      selection: null,
      sectionEdits: nextSectionEdits,
      playhead: sel.start,
      anchor: null,
    }));
    if (targetId === 'master') {
      dawEngine.syncSectionEdits(nextSectionEdits);
    }
    const updated = get().tracks.find((t) => t.id === targetId);
    if (updated) {
      dawEngine.syncTrackClips(updated);
      dawEngine.updateTrackMixer(updated.id);
    }
    dawEngine.seek(sel.start);
    return true;
  },

  pasteClipboard: (targetTime, _trackId, _overlay = true) => {
    const state = get();
    const clipData = state.clipboard;
    if (!clipData || clipData.clips.length === 0) return false;

    const pasteAt = Math.max(
      0,
      targetTime !== undefined
        ? targetTime
        : state.anchor !== null
          ? state.anchor
          : state.selection
            ? state.selection.start
            : state.playhead,
    );
    const pastedClips = buildPastedLayerClips(clipData, pasteAt);
    const pasteEnd = Number((pasteAt + clipData.duration).toFixed(4));
    const firstClip = pastedClips[0];
    if (!firstClip) return false;

    const existingPasteCount = state.takes.filter((t) => t.id.startsWith('paste-')).length;
    pasteLayerSeq += 1;
    const nextTakeNumber =
      Math.max(0, ...state.takes.map((t) => Number(t.take_number) || 0)) + 1;
    const layerId = `paste-${Date.now().toString(36)}-${pasteLayerSeq}`;
    const layerColor = PASTE_LAYER_COLORS[existingPasteCount % PASTE_LAYER_COLORS.length];

    // Native Take + mounted overlay track: reuses 100% of Extracted AI layer selectors, dents, Play/ORG/TK#/Merge/Delete HUD & Matrix!
    const newTake: Take = {
      id: layerId,
      song_id: state.songId,
      take_number: nextTakeNumber,
      model: 'sample',
      task: 'sample' as Take['task'],
      url: firstClip.url,
      is_active: false,
      created_at: new Date().toISOString(),
      editing_start: pasteAt,
      editing_end: pasteEnd,
      provenance: {
        target: 'master',
        region: { start: pasteAt, end: pasteEnd },
        audioOffset: firstClip.offset,
      },
    };

    const newTrack: DAWTrack = {
      id: layerId,
      activeTakeId: layerId,
      name: `Take #${nextTakeNumber}`,
      type: 'sample',
      color: layerColor,
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mounted: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      clips: pastedClips,
      fx: JSON.parse(JSON.stringify(DEFAULT_FX)),
    };

    state.pushHistory();
    set((s) => ({
      takes: [...s.takes, newTake],
      tracks: [...s.tracks, newTrack],
      selection: { start: Number(pasteAt.toFixed(3)), end: Number(pasteEnd.toFixed(3)) },
      playhead: pasteAt,
      anchor: null,
    }));
    dawEngine.syncTrackClips(newTrack);
    dawEngine.updateTrackMixer(newTrack.id, newTrack.mixer as any);
    dawEngine.seek(pasteAt);
    return true;
  },

  moveClip: (trackId, clipId, newStartTime) => {
    const state = get();
    const targetTrack = state.tracks.find((t) => t.id === trackId);
    const targetClip = targetTrack?.clips.find((c) => c.id === clipId);
    if (!targetTrack || !targetClip || !Number.isFinite(newStartTime)) return;
    const nextStart = Math.max(0, Number(newStartTime.toFixed(4)));
    if (Math.abs(nextStart - targetClip.startTime) < 0.005) return;

    state.pushHistory();
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              clips: t.clips
                .map((c) => (c.id === clipId ? { ...c, startTime: nextStart } : c))
                .sort((a, b) => a.startTime - b.startTime),
            }
          : t,
      ),
    }));
    dawEngine.updateClipTransport(trackId, clipId, nextStart, targetClip.offset, targetClip.duration);
    if (trackId === 'master') {
      dawEngine.syncOriginals();
    }
  },

  setSequencerStep: (trackId, step) =>
    set((state) => ({
      sequencerSteps: { ...state.sequencerSteps, [trackId]: step },
    })),

  initProject: (songId, songTitle, duration, masterUrl, project) => {
    abortStemRefreshWatchers();
    const dur = duration > 0 ? duration : 60;
    const masterTrack: DAWTrack = {
      id: 'master',
      name: songTitle ? `${songTitle} (Master)` : 'Master Mix',
      type: 'stem',
      color: '#00ffff',
      volume: 1.0,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
      fx: { ...DEFAULT_FX },
      hasOriginalStem: true,
      originalUrl: masterUrl || undefined,
      activeVersionTakeId: null,
      clips: masterUrl
        ? [
          {
            id: 'clip-master',
            name: songTitle || 'Full Track',
            url: masterUrl,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ]
        : [],
    };

    const takesList = project?.takes ?? [];
    const baseTake = takesList.find(take => take.task === 'text2music') ?? takesList.find(take => take.is_active);
    const baseParams = baseTake?.provenance?.parameters;
    const resolvedKeyScale = baseParams?.submitted?.keyScale ?? baseParams?.submitted?.keyscale ?? baseParams?.resolved?.keyscale;
    const resolvedStylePrompt = baseTake?.prompt ?? baseParams?.submitted?.prompt ?? baseParams?.submitted?.tags ?? baseParams?.resolved?.caption;
    const resolvedLyrics =
      takesList.find(t => t.is_active && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
      takesList.find(t => t.task === 'text2music' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
      takesList.map(t => (t.provenance?.parameters as any)?.transcribedLyrics).find((l: any) => typeof l === 'string' && l.trim() && l.trim() !== '[Instrumental]');
    const resolvedAlignment =
      takesList
        .map(t => (t.provenance?.parameters as any)?.lyricsAlignment as LyricsAlignment | undefined)
        .find(a => a && Array.isArray(a.lines) && a.lines.some(l => typeof l?.start === 'number')) ?? null;

    set({
      songId,
      songTitle,
      duration: dur,
      tracks: [masterTrack],
      selectedTrackId: 'master',
      loopEnd: Math.min(30, dur),
      selection: null,
      sectionEdits: [],
      sectionGain: 0,
      sectionLow: 0,
      sectionMid: 0,
      sectionHigh: 0,
      originalMasterUrl: masterUrl || null,
      legoContextTrackIds: ['master'],
      takes: takesList,
      commits: project?.commits ?? [],
      isPlaying: false,
      playhead: 0,
      pendingTake: null,
      originals: [], operations: [], auditionId: null, anchor: null, pendingModalTrackId: null, pendingModalTool: null,
      bpm: baseParams?.submitted?.bpm ?? baseParams?.resolved?.bpm ?? 128,
      bpmSource: (baseParams?.submitted?.bpm ?? baseParams?.resolved?.bpm) ? 'song' : 'unknown',
      keyScale: resolvedKeyScale ? String(resolvedKeyScale) : undefined,
      stylePrompt: resolvedStylePrompt ? String(resolvedStylePrompt) : undefined,
      lyrics: resolvedLyrics ? String(resolvedLyrics) : undefined,
      lyricsAlignment: resolvedAlignment,
    });
    if (project) get().restoreSession(project.commits);
    if (project?.stems.length) get().syncStems(project.stems);
    if (project?.session) {
      const saved = consolidateCanonicalTracks(retained(project.session.tracks, project.takes), true);
      set({
        ...project.session,
        tracks: saved,
        selectedTrackId: 'master',
        selection: get().selection,
        operations: project.session.operations.filter(operation => operation.status !== 'submitting' && operation.status !== 'error'),
      });
      if (project.stems.length) get().syncStems(project.stems);
      const finalTracks = consolidateCanonicalTracks(get().tracks, true);
      set({ tracks: finalTracks });
      for (const track of finalTracks) {
        if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
        if (track.mixer) dawEngine.updateTrackMixer(track.id, track.mixer as any);
        for (const clip of track.clips) {
          if (clip.url) void dawEngine.loadClip(track.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
        if (track.sculpt || track.clips.some((c) => Boolean(c.sculpt))) {
          dawEngine.applyTrackSculpt(track.id);
        }
      }
    }
    get().syncLayerTracks();
  },

  setPlaying: (isPlaying) => set({ isPlaying }),
  setPlayhead: (playhead, manual = false) => {
    if (!manual) {
      set({ playhead });
      return;
    }
    const sel = get().selection;
    const insideSelection = Boolean(
      sel &&
      sel.end > sel.start + 0.01 &&
      playhead >= sel.start - 0.05 &&
      playhead <= sel.end + 0.05,
    );
    set({ playhead, anchor: insideSelection ? null : playhead });
  },
  setDuration: (duration) => set({ duration }),
  setBpm: (bpm, source = 'user') => set({ bpm, bpmSource: source }),
  setLoop: (loop) => set({ loop }),
  setLoopRange: (loopStart, loopEnd) => set({ loopStart, loopEnd }),
  setSelection: (selection) => {
    const matched = findSectionEditForRegion(get().sectionEdits, selection);
    const vol = matched?.volume ?? 1.0;
    const nextGainDb =
      vol <= 0.001
        ? -24
        : Number(Math.max(-24, Math.min(12, 20 * Math.log10(vol))).toFixed(2));
    set({
      selection,
      ...(selection !== null ? { anchor: null } : {}),
      sectionGain: nextGainDb,
      sectionLow: matched?.fx?.eq?.enabled ? matched.fx.eq.low : 0,
      sectionMid: matched?.fx?.eq?.enabled ? matched.fx.eq.mid : 0,
      sectionHigh: matched?.fx?.eq?.enabled ? matched.fx.eq.high : 0,
    });
  },

  updateSectionMixer: (partial) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    let nextVolume = 1.0;
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      nextVolume =
        partial.volume !== undefined
          ? Math.max(0, Math.min(2.0, Number(partial.volume.toFixed(3))))
          : base.volume;
      const nextPan =
        partial.pan !== undefined
          ? Math.max(-1, Math.min(1, Number(partial.pan.toFixed(3))))
          : base.pan;
      return {
        ...base,
        region: { start: region.start, end: region.end },
        volume: nextVolume,
        pan: nextPan,
      };
    });
    const nextGainDb =
      nextVolume <= 0.001
        ? -24
        : Number(Math.max(-24, Math.min(12, 20 * Math.log10(nextVolume))).toFixed(2));
    set({ sectionEdits: nextEdits, sectionGain: nextGainDb });
    dawEngine.syncSectionEdits(nextEdits);
  },

  updateSectionFx: (fxKey, partial) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    let nextEq: DSPFxConfig['eq'] | null = null;
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      const currentFxObj = base.fx[fxKey] || DEFAULT_FX[fxKey];
      const nextFx: DSPFxConfig = {
        ...base.fx,
        [fxKey]: {
          ...currentFxObj,
          ...partial,
        },
      };
      if (fxKey === 'eq') {
        nextEq = nextFx.eq;
      }
      return {
        ...base,
        region: { start: region.start, end: region.end },
        fx: nextFx,
      };
    });
    set({
      sectionEdits: nextEdits,
      ...(nextEq
        ? {
            sectionLow: (nextEq as DSPFxConfig['eq']).enabled ? (nextEq as DSPFxConfig['eq']).low : 0,
            sectionMid: (nextEq as DSPFxConfig['eq']).enabled ? (nextEq as DSPFxConfig['eq']).mid : 0,
            sectionHigh: (nextEq as DSPFxConfig['eq']).enabled ? (nextEq as DSPFxConfig['eq']).high : 0,
          }
        : {}),
    });
    dawEngine.syncSectionEdits(nextEdits);
  },

  updateSectionSculpt: (updater) => {
    const state = get();
    const region = state.selection;
    if (!region || region.end <= region.start + 0.01) return;
    const dur = state.duration > 0 ? state.duration : 60;
    const normRegion: [number, number] = [
      Math.max(0, Math.min(1, region.start / dur)),
      Math.max(0, Math.min(1, region.end / dur)),
    ];
    const nextEdits = upsertSectionEdit(state.sectionEdits, region, state.duration, (base) => {
      const prevSculpt = base.sculpt ?? createDefaultWaveSculpt();
      const patch = typeof updater === 'function' ? updater(prevSculpt) : updater;
      const nextSculpt: WaveSculptState = {
        ...prevSculpt,
        ...patch,
        region: normRegion,
        nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : prevSculpt.nodes,
        anchors: patch.anchors ? [...patch.anchors].sort((a, b) => a.position - b.position) : prevSculpt.anchors,
      };
      return {
        ...base,
        region: { start: region.start, end: region.end },
        sculpt: isIdentityWaveSculpt(nextSculpt) ? undefined : nextSculpt,
      };
    });
    set({ sectionEdits: nextEdits });
    dawEngine.syncSectionEdits(nextEdits);
    dawEngine.applyTrackSculpt('master', undefined, normRegion);
  },

  resetSectionEdit: (region) => {
    const state = get();
    if (region && region.end > region.start + 0.01) {
      const affected = state.sectionEdits.filter(
        (e) => e.region.end > region.start + 0.01 && e.region.start < region.end - 0.01,
      );
      if (affected.length === 0) return;
      if (affected.some((e) => isSectionEditModified(e))) {
        state.pushHistory();
      }
      const hadSculpt = affected.some((e) => Boolean(e.sculpt && !isIdentityWaveSculpt(e.sculpt)));
      const nextEdits = trimSectionEditsForRange(state.sectionEdits, region.start, region.end, state.duration);
      const matched = findSectionEditForRegion(nextEdits, state.selection);
      const vol = matched?.volume ?? 1.0;
      set({
        sectionEdits: nextEdits,
        sectionGain: vol <= 0.001 ? -24 : Number(Math.max(-24, Math.min(12, 20 * Math.log10(vol))).toFixed(2)),
        sectionLow: matched?.fx?.eq?.enabled ? matched.fx.eq.low : 0,
        sectionMid: matched?.fx?.eq?.enabled ? matched.fx.eq.mid : 0,
        sectionHigh: matched?.fx?.eq?.enabled ? matched.fx.eq.high : 0,
      });
      dawEngine.syncSectionEdits(nextEdits);
      if (hadSculpt) {
        dawEngine.applyTrackSculpt('master');
      }
      return;
    }
    if (state.sectionEdits.some((e) => isSectionEditModified(e))) {
      state.pushHistory();
    }
    const hadSculpt = state.sectionEdits.some((e) => Boolean(e.sculpt && !isIdentityWaveSculpt(e.sculpt)));
    set({
      sectionEdits: [],
      sectionGain: 0,
      sectionLow: 0,
      sectionMid: 0,
      sectionHigh: 0,
    });
    dawEngine.syncSectionEdits([]);
    if (hadSculpt) {
      dawEngine.applyTrackSculpt('master');
    }
  },

  resetMasterEdits: () => {
    const state = get();
    if (!isMasterLocallyModified(state)) return;
    state.pushHistory();
    const dur = state.duration > 0 ? state.duration : 60;
    const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
    const resetFx: DSPFxConfig = JSON.parse(JSON.stringify(DEFAULT_FX));
    let nextMasterTrack: DAWTrack | undefined;
    const nextTracks = state.tracks.map((t) => {
      if (t.id !== 'master') return t;
      const baseUrl = t.originalUrl || state.originalMasterUrl || t.clips[0]?.url || '';
      const cleanClips: DAWClip[] = baseUrl
        ? [{ id: 'clip-master', name: 'Master Output', url: baseUrl, startTime: 0, offset: 0, duration: dur }]
        : t.clips.map((c) => ({ ...c, sculpt: undefined }));
      nextMasterTrack = {
        ...t,
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: resetMixer,
        fx: resetFx,
        sculpt: createDefaultWaveSculpt(),
        clips: cleanClips,
      };
      return nextMasterTrack;
    });
    const nextOriginals = state.originals.filter((region) =>
      state.tracks.some(
        (t) =>
          t.id !== 'master' &&
          Boolean(t.activeTakeId) &&
          !(t.mixer?.muted ?? t.muted) &&
          t.mounted !== false &&
          t.clips.some((c) => c.startTime < region.end && c.startTime + c.duration > region.start),
      ),
    );
    set({
      tracks: nextTracks,
      sectionEdits: [],
      originals: nextOriginals,
      sectionGain: 0,
      sectionLow: 0,
      sectionMid: 0,
      sectionHigh: 0,
    });
    dawEngine.syncSectionEdits([]);
    if (nextMasterTrack) {
      dawEngine.syncTrackClips(nextMasterTrack);
      dawEngine.updateTrackFx('master', resetFx);
      dawEngine.updateTrackMixer('master', resetMixer);
      dawEngine.applyTrackSculpt('master');
    }
    dawEngine.syncOriginals();
  },

  mergeMasterEdits: async () => {
    const state = get();
    if (state.pendingTake || !isMasterLocallyModified(state)) return;
    const master = state.tracks.find((t) => t.id === 'master');
    const modifiedSections = state.sectionEdits.filter((e) => isSectionEditModified(e));
    const hasWholeMasterEdits = Boolean(
      master &&
      (
        !isIdentityWaveSculpt(master.sculpt) ||
        master.clips.some((c) => !isIdentityWaveSculpt(c.sculpt)) ||
        isMasterClipsModified(master, state.duration) ||
        isTrackFxModified(master) ||
        isTrackMixerModified(master)
      ),
    );
    const isSingleSectionOnly = !hasWholeMasterEdits && modifiedSections.length === 1;
    const totalDur = Math.max(
      state.duration,
      ...(master?.clips.map((c) => c.startTime + c.duration) ?? [0]),
    );
    const region = isSingleSectionOnly
      ? modifiedSections[0].region
      : { start: 0, end: totalDur > 0 ? totalDur : state.duration };
    if (!region || region.end <= region.start + 0.01) return;
    const songId = state.songId;
    const prevMasterTakeId = getActiveMasterTakeId(state);
    const preMergeSnap = captureHistorySnapshot(state);
    set({ pendingTake: 'master-edits' });
    try {
      const rendered = await dawEngine.render(['master'], region.end, true, region.start);
      const form = new FormData();
      form.append('file', rendered, 'master.wav');
      const upload = await api.fetch(`/api/editing/source?songId=${encodeURIComponent(songId)}`, {
        method: 'POST',
        body: form,
      });
      const data = await upload.json();
      if (!upload.ok || !data.url) throw new Error(data.error || 'Could not save the master mix');
      const response = await api.fetch('/api/editing/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId,
          takeId: 'master',
          action: 'merge',
          composition: {
            takeIds: [],
            layerNames: [isSingleSectionOnly ? 'section_mix' : 'master_mix'],
            placements: [],
            region,
            audioOffset: 0,
            original: true,
            commitId: state.commits[0]?.id ?? null,
            srcAudioUrl: data.url,
          },
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Could not merge the master edits');
      const history = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
      if (!history.ok) throw new Error('Could not refresh the saved master');
      const project = await history.json();
      if (get().songId !== songId) return;
      const nextDuration = result.take.provenance?.outputDuration ?? state.duration;
      const nextMasterUrl = result.take.url;
      const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
      const resetFx: DSPFxConfig = JSON.parse(JSON.stringify(DEFAULT_FX));
      const serverUndoPast: HistorySnapshot[] =
        prevMasterTakeId && prevMasterTakeId !== result.take.id
          ? [{ ...preMergeSnap, serverMasterTakeId: prevMasterTakeId }]
          : [];
      historyApplying = true;
      try {
        set((current) => ({
          takes: project.takes,
          commits: project.commits,
          duration: nextDuration,
          originalMasterUrl: nextMasterUrl || current.originalMasterUrl,
          sectionEdits: [],
          sectionGain: 0,
          sectionLow: 0,
          sectionMid: 0,
          sectionHigh: 0,
          past: serverUndoPast,
          future: [],
          tracks: current.tracks.map((track) =>
            track.id === 'master' && nextMasterUrl
              ? {
                  ...track,
                  activeTakeId: result.take.id,
                  activeVersionTakeId: null,
                  originalUrl: nextMasterUrl,
                  volume: 1.0,
                  pan: 0,
                  muted: false,
                  solo: false,
                  mixer: resetMixer,
                  fx: resetFx,
                  sculpt: undefined,
                  clips: [
                    {
                      id: 'clip-master',
                      name: 'Master Output',
                      url: nextMasterUrl,
                      startTime: 0,
                      offset: 0,
                      duration: nextDuration,
                    },
                  ],
                }
              : track
          ),
          selectedTrackId: 'master',
          isPlaying: false,
        }));
        dawEngine.syncSectionEdits([]);
        dawEngine.updateTrackFx('master', resetFx);
        dawEngine.updateTrackMixer('master', resetMixer);
        const updatedMaster = get().tracks.find((track) => track.id === 'master');
        if (updatedMaster) {
          dawEngine.syncTrackClips(updatedMaster);
          dawEngine.applyTrackSculpt('master');
        }
        get().syncStems(project.stems);
      } finally {
        historyApplying = false;
      }
      const refreshTasks = Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
        ? result.stemRefreshTasks
        : project.stemRefreshTasks;
      if (Array.isArray(refreshTasks) && refreshTasks.length > 0) {
        get().watchStemRefreshTasks(songId, refreshTasks);
      }
      if (nextMasterUrl) {
        void extractPeaksFromUrl(nextMasterUrl, 256, 'high').catch(() => {});
        await dawEngine.loadClip('master', 'clip-master', nextMasterUrl, 0, 0, nextDuration).catch(() => {});
      }
      toast.success(isSingleSectionOnly ? 'Section merged' : 'Master edits merged');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not merge the master edits');
    } finally {
      if (get().songId === songId) set({ pendingTake: null });
    }
  },

  setSectionGain: (sectionGain) => {
    const linear = sectionGain <= -24 ? 0 : Math.max(0, Math.min(2.0, Math.pow(10, sectionGain / 20)));
    const state = get();
    if (state.selection) {
      state.updateSectionMixer({ volume: linear });
      return;
    }
    set({ sectionGain });
    dawEngine.setSectionGain(sectionGain);
  },
  setSectionTone: (sectionLow, sectionMid, sectionHigh) => {
    const state = get();
    if (state.selection) {
      state.updateSectionFx('eq', {
        enabled: Math.abs(sectionLow) > 0.05 || Math.abs(sectionMid) > 0.05 || Math.abs(sectionHigh) > 0.05,
        low: sectionLow,
        mid: sectionMid,
        high: sectionHigh,
      });
      return;
    }
    set({ sectionLow, sectionMid, sectionHigh });
    dawEngine.setSectionTone(sectionLow, sectionMid, sectionHigh);
  },
  extractCurrentSection: async (retry = false) => {
    const { selection, songId, selectedTrackId, tracks, takes } = get();
    if (!selection) return null;
    const candidate = takes.find(take => take.id === selectedTrackId);
    const trackId = candidate ? source(candidate, tracks) : selectedTrackId;
    if (!tracks.some(track => track.id === trackId)) { toast.error('Select a track before extracting'); return null; }
    if (!await openGate({ steps: ['login'] })) return null;
    const operation = crypto.randomUUID();
    set(state => ({ operations: [...state.operations, { id: operation, task: 'extract', status: 'submitting' }] }));
    try {
      const response = await api.fetch('/api/editing/extract', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId,
          stemId: trackId === 'master' ? undefined : trackId,
          sourceTakeId: candidate?.id,
          srcAudioUrl: candidate?.url,
          ...(candidate ? sourceInterval(candidate, tracks, selection) : selection),
        }),
      });
      if (response.status === 402) {
        set(state => ({ operations: state.operations.filter(item => item.id !== operation) }));
        if (!retry && await openGate({ steps: ['login', 'funding'], reason: 'Session budget exhausted', force: true })) return get().extractCurrentSection(true);
        return null;
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Failed to extract section');
      if (get().songId !== songId) return null;
      get().upsertTake(result.take);
      await get().toggleTake(result.take.id);
      set(state => ({
        operations: state.operations.filter(item => item.id !== operation),
        selectedTrackId: result.take.id,
        selection: interval(result.take, state.duration),
      }));
      return result.take;
    } catch (error) {
      set(state => ({ operations: state.operations.map(item => item.id === operation ? { ...item, status: 'error', error: error instanceof Error ? error.message : 'Extraction failed' } : item) }));
      toast.error(error instanceof Error ? error.message : 'Failed to extract section');
      return null;
    }
  },
  revertToOriginalMaster: async () => {
    const state = get();
    const original = state.takes.find((take) => take.task === 'text2music');
    if (original && !isBase(original, state.tracks, state.takes)) {
      await get().activateTake(original.id, 'base');
      return;
    }
    if (isMasterLocallyModified(get())) {
      get().resetMasterEdits();
    }
  },
  setSelectedTrackId: (selectedTrackId) => set({ selectedTrackId }),
  setActiveView: (activeView) => set({ activeView }),

  setTracks: (tracks) => set({ tracks }),

  syncStems: (stems) => {
    if (!stems || stems.length === 0) return;
    const dur = get().duration > 0 ? get().duration : 60;
    const currentTracks = get().tracks;
    let masterTrack = currentTracks.find((t) => t.id === 'master') || currentTracks[0];

    // Handle master stem audio if present
    const masterStem = stems.find(
      (s) => s.name?.toLowerCase() === 'master' || s.id.startsWith('stem-master') || s.id.startsWith('stm-master')
    );
    if (masterStem && masterTrack) {
      masterTrack = {
        ...masterTrack,
        stemId: masterStem.id,
        hasOriginalStem: true,
        originalUrl: masterStem.url || masterTrack.originalUrl,
      };
    }
    if (masterStem && masterTrack && masterStem.url && (!masterTrack.activeVersionTakeId || masterTrack.activeVersionTakeId === 'MST') && masterTrack.clips[0]?.url !== masterStem.url) {
      masterTrack = {
        ...masterTrack, clips: [
          {
            id: 'clip-master',
            name: 'Master Output',
            url: masterStem.url,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ]
      };
      dawEngine.loadClip('master', 'clip-master', masterStem.url, 0, 0, dur);
    }

    // Filter discrete isolated stems (vocals, drums, bass, instrumental, etc.)
    const nonMasterStems = stems.filter(
      (s) => s.name?.toLowerCase() !== 'master' && !s.id.startsWith('stem-master') && !s.id.startsWith('stm-master')
    );

    const standaloneDrumSynth = currentTracks.find((t) => t.type === 'sequencer');

    for (const stem of stems) {
      if (stem?.url && (stem as any).peaks) {
        seedResolvedPeaks(stem.url, (stem as any).peaks);
      }
    }

    const newStemTracks: DAWTrack[] = nonMasterStems.map((stem) => {
      const normName = String(stem.name || 'stem').toLowerCase().trim().replace(/\s+/g, '_');
      const isDrumLane = normName.includes('drum');
      const existing = currentTracks.find(
        (t) =>
          t.id === stem.id ||
          t.id === `layer-${normName}` ||
          (t.id !== 'master' && t.type === 'stem' && (t.layerName || t.name.toLowerCase().trim().replace(/\s+/g, '_')) === normName),
      );
      const inheritedVersions = existing?.versions || (isDrumLane ? standaloneDrumSynth?.versions : undefined);
      const inheritedActiveVerId = existing?.activeVersionId || (isDrumLane ? standaloneDrumSynth?.activeVersionId : undefined);
      const inheritedVoices = existing?.sequencerVoices || (isDrumLane ? standaloneDrumSynth?.sequencerVoices : undefined);

      if (existing && existing.id === stem.id) {
        const updatedBase: DAWTrack = {
          ...existing,
          layerName: normName,
          stemType: normName,
          hasOriginalStem: true,
          originalUrl: stem.url,
          ...(inheritedVersions ? { versions: inheritedVersions } : {}),
          ...(inheritedActiveVerId ? { activeVersionId: inheritedActiveVerId } : {}),
          ...(inheritedVoices ? { sequencerVoices: inheritedVoices } : {}),
        };
        if ((existing.activeVersionTakeId && existing.activeVersionTakeId !== 'ORG') || existing.activeVersionId) {
          return updatedBase;
        }
        if (existing.clips[0]?.url === stem.url) {
          const syncedClips = existing.clips.map((c, idx) =>
            idx === 0 && c.offset === 0 && Math.abs(c.duration - dur) > 0.5 ? { ...c, duration: dur } : c
          );
          if (!updatedBase.muted || updatedBase.solo) {
            for (const clip of syncedClips) {
              if (clip.url) void dawEngine.loadClip(stem.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
            }
          }
          return { ...updatedBase, clips: syncedClips };
        }
        const nextClips = [
          {
            id: `clip-${stem.id}`,
            name: formatLayerDisplayName(normName),
            url: stem.url,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ];
        if (stem.url) {
          void extractBipolarPeaksFromUrl(stem.url, 512, 0, dur, 'normal').catch(() => {});
        }
        if (!updatedBase.muted || updatedBase.solo) {
          for (const clip of nextClips) void dawEngine.loadClip(stem.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        } else {
          dawEngine.disposeTrack(stem.id);
        }
        return { ...updatedBase, clips: nextClips };
      }
      if (existing && existing.id !== stem.id) {
        dawEngine.disposeTrack(existing.id);
      }
      if (isDrumLane && standaloneDrumSynth) {
        dawEngine.disposeTrack(standaloneDrumSynth.id);
      }
      const color = getStemTrackColor(normName);
      const displayName = formatLayerDisplayName(normName);
      const stemTrack: DAWTrack = {
        id: stem.id,
        name: displayName,
        layerName: normName,
        stemType: normName,
        type: 'stem',
        color,
        volume: typeof stem.volume === 'number' ? stem.volume : 1.0,
        pan: typeof stem.pan === 'number' ? stem.pan : 0,
        muted: Boolean(stem.is_muted),
        solo: Boolean(stem.is_solo),
        mixer: {
          volume: typeof stem.volume === 'number' ? stem.volume : 1.0,
          pan: typeof stem.pan === 'number' ? stem.pan : 0,
          muted: Boolean(stem.is_muted),
          solo: Boolean(stem.is_solo),
        },
        fx: JSON.parse(JSON.stringify(DEFAULT_FX)),
        hasOriginalStem: true,
        originalUrl: stem.url,
        activeVersionTakeId: inheritedActiveVerId || null,
        ...(inheritedVersions ? { versions: inheritedVersions } : {}),
        ...(inheritedActiveVerId ? { activeVersionId: inheritedActiveVerId } : {}),
        ...(inheritedVoices ? { sequencerVoices: inheritedVoices } : {}),
        clips: [
          {
            id: `clip-${stem.id}`,
            name: displayName,
            url: stem.url,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ],
      };

      if (stem.url && !inheritedActiveVerId && (!stemTrack.muted || stemTrack.solo)) {
        dawEngine.loadClip(stem.id, `clip-${stem.id}`, stem.url, 0, 0, dur);
      }

      return stemTrack;
    });

    const hasDrumStem = newStemTracks.some((t) => (t.layerName || '').includes('drum'));

    const updatedById = new Map<string, DAWTrack>();
    const updatedByLayer = new Map<string, DAWTrack>();
    for (const track of newStemTracks) {
      updatedById.set(track.id, track);
      if (track.layerName) updatedByLayer.set(track.layerName, track);
    }
    const consumed = new Set<string>();
    const orderedExisting: DAWTrack[] = [];
    for (const t of currentTracks) {
      if (t.id === 'master') continue;
      if (hasDrumStem && t.type === 'sequencer') continue;
      const byId = updatedById.get(t.id);
      if (byId) {
        if (!consumed.has(byId.id)) {
          orderedExisting.push(byId);
          consumed.add(byId.id);
        }
        continue;
      }
      const norm = t.id.startsWith('layer-')
        ? t.id.slice('layer-'.length)
        : (t.type === 'stem' && !t.activeTakeId ? (t.layerName || t.name.toLowerCase().trim().replace(/\s+/g, '_')) : '');
      const byLayer = norm ? updatedByLayer.get(norm) : undefined;
      if (byLayer) {
        if (!consumed.has(byLayer.id)) {
          orderedExisting.push(byLayer);
          consumed.add(byLayer.id);
        }
        continue;
      }
      orderedExisting.push(t);
    }
    const appendedNew = newStemTracks.filter((t) => !consumed.has(t.id));
    const mergedTracks = masterTrack
      ? [masterTrack, ...orderedExisting, ...appendedNew]
      : [...orderedExisting, ...appendedNew];
    set({
      tracks: mergedTracks,
      ...(masterStem?.url ? { originalMasterUrl: masterStem.url } : {}),
    });
    get().syncLayerTracks();
  },

  watchStemRefreshTasks: (songId, tasks, fallbackUserAddress) => {
    if (!songId || !Array.isArray(tasks) || tasks.length === 0 || get().songId !== songId) return;
    for (const item of tasks) {
      if (!item) continue;
      if (item.status === 'ready') {
        if (Array.isArray(item.stems) && item.stems.length > 0 && get().songId === songId) {
          get().syncStems(item.stems);
        }
        continue;
      }
      if (!item.taskId || item.status === 'error') continue;
      const userAddress = item.userAddress || fallbackUserAddress || '';
      if (!userAddress) continue;
      if (stemRefreshControllers.has(item.taskId)) continue;
      const controller = new AbortController();
      stemRefreshControllers.set(item.taskId, controller);
      const taskKind = item.task || 'extract';
      const initialStatus: 'pending' | 'processing' = item.status === 'processing' ? 'processing' : 'pending';
      set((state) => ({
        operations: state.operations.some((op) => op.id === item.taskId)
          ? state.operations
          : [...state.operations, { id: item.taskId, task: taskKind, status: initialStatus, isolate: true }],
      }));
      const query = new URLSearchParams({ songId, task: taskKind, userAddress });
      void (async () => {
        try {
          await watch(`/api/editing/events/${encodeURIComponent(item.taskId)}?${query}`, controller.signal, async (data) => {
            if (get().songId !== songId) return true;
            if (!data || !data.status) return false;
            if (data.status === 'error') return true;
            if (data.status === 'ready') {
              if (!data.stale && Array.isArray(data.stems) && data.stems.length > 0) {
                get().syncStems(data.stems);
              }
              return true;
            }
            set((state) => ({
              operations: state.operations.map((op) =>
                op.id === item.taskId
                  ? { ...op, status: data.status, ...(typeof data.progress === 'number' ? { progress: data.progress } : {}) }
                  : op,
              ),
            }));
            return false;
          });
        } catch {
          // Non-fatal: backend still completes stem refresh in background
        } finally {
          if (stemRefreshControllers.get(item.taskId) === controller) {
            stemRefreshControllers.delete(item.taskId);
          }
          if (get().songId === songId) {
            set((state) => ({ operations: state.operations.filter((op) => op.id !== item.taskId) }));
          }
        }
      })();
    }
  },

  syncLayerTracks: (preferredTakeId) => {
    const state = get();
    const dur = state.duration > 0 ? state.duration : 60;
    const pendingLayerTakes = state.takes
      .filter((t) => pending(t) && isLayerTake(t))
      .sort((a, b) => a.take_number - b.take_number);

    const layerGroups = new Map<string, Take[]>();
    for (const tk of pendingLayerTakes) {
      const lName = layerTrackName(tk);
      const list = layerGroups.get(lName) || [];
      list.push(tk);
      layerGroups.set(lName, list);
    }

    let nextTracks = [...state.tracks];
    const clipsToLoad: { trackId: string; clips: DAWClip[]; disposeFirst?: boolean; mixer?: DAWTrack['mixer'] }[] = [];

    // 1. Clean up virtual layer tracks (`layer-*` with `hasOriginalStem === false`) that no longer have pending takes
    nextTracks = nextTracks.filter((t) => {
      if (t.id.startsWith('layer-') && t.hasOriginalStem === false && (!t.versions || t.versions.length === 0)) {
        const lName = t.layerName || t.id.slice('layer-'.length);
        if (!layerGroups.has(lName)) {
          dawEngine.disposeTrack(t.id);
          return false;
        }
      }
      return true;
    });

    // 2. Reconcile existing stem lanes whose pending layer takes were all merged or deleted
    nextTracks = nextTracks.map((t) => {
      if (t.id === 'master' || t.id === t.activeTakeId || t.type !== 'stem') return t;
      const lName = t.layerName || t.name.toLowerCase().trim().replace(/\s+/g, '_');
      if (!layerGroups.has(lName) && t.activeVersionTakeId && !t.activeVersionId) {
        const baseUrl = t.originalUrl || t.clips[0]?.url;
        const baseClip: DAWClip = {
          id: `clip-${t.id}`,
          name: t.name,
          url: baseUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        if (baseUrl && t.clips[0]?.url !== baseUrl) {
          clipsToLoad.push({ trackId: t.id, clips: [baseClip], disposeFirst: true, mixer: t.mixer });
        }
        return {
          ...t,
          activeVersionTakeId: null,
          clips: baseUrl ? [baseClip] : t.clips,
        };
      }
      return t;
    });

    // 3. Reconcile or create lane tracks for each active layer group
    for (const [lName, groupTakes] of layerGroups.entries()) {
      const matchIdx = nextTracks.findIndex(
        (t) =>
          t.id !== 'master' &&
          t.id !== t.activeTakeId &&
          t.type === 'stem' &&
          ((t.layerName || t.name.toLowerCase().trim().replace(/\s+/g, '_')) === lName || t.id === `layer-${lName}`)
      );

      const preferred = preferredTakeId ? groupTakes.find((tk) => tk.id === preferredTakeId) : undefined;

      if (matchIdx >= 0) {
        const existing = nextTracks[matchIdx];
        if (existing.activeVersionId && !preferred) {
          continue;
        }
        const hasOrg = existing.hasOriginalStem !== false && !existing.id.startsWith('layer-');
        const originalUrl = existing.originalUrl || (hasOrg ? existing.clips[0]?.url : undefined);
        let nextVersionId = existing.activeVersionTakeId;
        if (preferred) {
          nextVersionId = preferred.id;
        } else if (nextVersionId === 'ORG' && hasOrg) {
          nextVersionId = 'ORG';
        } else if (!nextVersionId || !groupTakes.some((tk) => tk.id === nextVersionId)) {
          nextVersionId = groupTakes[groupTakes.length - 1].id;
        }

        if (nextVersionId === 'ORG' && originalUrl) {
          const orgClip: DAWClip = {
            id: `clip-${existing.id}`,
            name: existing.name,
            url: originalUrl,
            startTime: 0,
            duration: dur,
            offset: 0,
          };
          const urlChanged = existing.clips.length !== 1 || existing.clips[0]?.url !== originalUrl;
          nextTracks[matchIdx] = {
            ...existing,
            layerName: lName,
            stemType: lName,
            hasOriginalStem: hasOrg,
            originalUrl,
            activeVersionId: undefined,
            activeVersionTakeId: 'ORG',
            clips: urlChanged ? [orgClip] : existing.clips,
          };
          if (urlChanged) {
            clipsToLoad.push({ trackId: existing.id, clips: [orgClip], disposeFirst: true, mixer: existing.mixer });
          }
        } else {
          const activeTake = groupTakes.find((tk) => tk.id === nextVersionId) || groupTakes[groupTakes.length - 1];
          const targetClips = clips(activeTake, dur);
          const urlChanged = existing.clips[0]?.url !== activeTake.url || existing.clips.length !== targetClips.length;
          const nextMuted = preferred ? false : existing.muted;
          const nextMixer = existing.mixer ? { ...existing.mixer, muted: nextMuted } : { volume: existing.volume, pan: existing.pan, muted: nextMuted, solo: existing.solo };
          nextTracks[matchIdx] = {
            ...existing,
            layerName: lName,
            stemType: lName,
            hasOriginalStem: hasOrg,
            originalUrl,
            activeVersionId: undefined,
            activeVersionTakeId: activeTake.id,
            muted: nextMuted,
            mixer: nextMixer,
            clips: urlChanged ? targetClips : existing.clips,
          };
          if (urlChanged) {
            clipsToLoad.push({ trackId: existing.id, clips: targetClips, disposeFirst: true, mixer: nextMixer });
          }
        }
      } else {
        const activeTake = preferred || groupTakes[groupTakes.length - 1];
        const trackId = `layer-${lName}`;
        const displayName = formatLayerDisplayName(lName);
        const targetClips = clips(activeTake, dur);
        const newLane: DAWTrack = {
          id: trackId,
          name: displayName,
          layerName: lName,
          stemType: lName,
          type: 'stem',
          color: getStemTrackColor(lName),
          volume: 1.0,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
          fx: JSON.parse(JSON.stringify(DEFAULT_FX)),
          clips: targetClips,
          hasOriginalStem: false,
          activeVersionTakeId: activeTake.id,
        };
        nextTracks.push(newLane);
        clipsToLoad.push({ trackId, clips: targetClips, disposeFirst: false, mixer: newLane.mixer });
      }
    }

    // 4. Reconcile Full-Song Remix takes on Master
    const masterRemixTakes = state.takes
      .filter((t) => pending(t) && isFullSongRemixTake(t))
      .sort((a, b) => a.take_number - b.take_number);
    const masterIdx = nextTracks.findIndex((t) => t.id === 'master');
    if (masterIdx >= 0) {
      const mTrack = nextTracks[masterIdx];
      const baseMasterUrl = mTrack.originalUrl || state.originalMasterUrl || mTrack.clips[0]?.url;
      if (masterRemixTakes.length > 0) {
        const preferredRemix = preferredTakeId ? masterRemixTakes.find((tk) => tk.id === preferredTakeId) : undefined;
        let nextMasterVer = mTrack.activeVersionTakeId;
        if (preferredRemix) {
          nextMasterVer = preferredRemix.id;
        } else if (nextMasterVer !== 'MST' && (!nextMasterVer || !masterRemixTakes.some((tk) => tk.id === nextMasterVer))) {
          nextMasterVer = 'MST';
        }
        const selectedRemix = nextMasterVer && nextMasterVer !== 'MST'
          ? masterRemixTakes.find((tk) => tk.id === nextMasterVer)
          : undefined;
        const targetUrl = selectedRemix ? selectedRemix.url : baseMasterUrl;
        const urlChanged = Boolean(targetUrl && mTrack.clips[0]?.url !== targetUrl);
        const masterClip: DAWClip = {
          id: 'clip-master',
          name: selectedRemix ? `${mTrack.name} (#TK${selectedRemix.take_number})` : (state.songTitle || 'Master Output'),
          url: targetUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        nextTracks[masterIdx] = {
          ...mTrack,
          hasOriginalStem: true,
          originalUrl: baseMasterUrl,
          activeVersionTakeId: selectedRemix ? selectedRemix.id : 'MST',
          clips: urlChanged && targetUrl ? [masterClip] : mTrack.clips,
        };
        if (urlChanged && targetUrl) {
          clipsToLoad.push({ trackId: 'master', clips: [masterClip], disposeFirst: false, mixer: mTrack.mixer });
        }
      } else if (mTrack.activeVersionTakeId) {
        const urlChanged = Boolean(baseMasterUrl && mTrack.clips[0]?.url !== baseMasterUrl);
        const masterClip: DAWClip = {
          id: 'clip-master',
          name: state.songTitle || 'Master Output',
          url: baseMasterUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        nextTracks[masterIdx] = {
          ...mTrack,
          originalUrl: baseMasterUrl,
          activeVersionTakeId: null,
          clips: urlChanged && baseMasterUrl ? [masterClip] : mTrack.clips,
        };
        if (urlChanged && baseMasterUrl) {
          clipsToLoad.push({ trackId: 'master', clips: [masterClip], disposeFirst: false, mixer: mTrack.mixer });
        }
      }
    }

    set({ tracks: nextTracks });
    for (const item of clipsToLoad) {
      if (item.disposeFirst && item.trackId !== 'master') {
        dawEngine.clearTrackSources(item.trackId);
      }
      for (const clip of item.clips) {
        if (clip.url) {
          void dawEngine.loadClip(item.trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      }
      const currentTrack = get().tracks.find((t) => t.id === item.trackId);
      if (currentTrack?.fx) {
        dawEngine.updateTrackFx(item.trackId, currentTrack.fx);
      }
      if (item.mixer) {
        dawEngine.updateTrackMixer(item.trackId, item.mixer as any);
      }
    }
  },

  selectLaneVersion: async (trackId, versionId) => {
    const state = get();
    const rawTrack = state.tracks.find((t) => t.id === trackId);
    if (!rawTrack) return;
    const track = syncActiveSynthVersion(rawTrack);
    const dur = state.duration > 0 ? state.duration : 60;
    if (versionId === 'ORG' || versionId === null) {
      const baseUrl = track.originalUrl || track.clips[0]?.url;
      if (!baseUrl) return;
      const orgClip: DAWClip = {
        id: `clip-${track.id}`,
        name: track.name,
        url: baseUrl,
        startTime: 0,
        duration: dur,
        offset: 0,
      };
      dawEngine.clearTrackSources(track.id);
      set((s) => ({
        selectedTrackId: track.id,
        tracks: s.tracks.map((t) =>
          t.id === track.id
            ? { ...track, activeVersionId: undefined, activeVersionTakeId: 'ORG', clips: [orgClip] }
            : t
        ),
      }));
      await dawEngine.loadClip(track.id, orgClip.id, orgClip.url, orgClip.startTime, orgClip.offset, orgClip.duration);
      if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
      if (track.mixer) dawEngine.updateTrackMixer(track.id, track.mixer as any);
      return;
    }
    const take = state.takes.find((tk) => tk.id === versionId);
    if (!take) return;
    const targetClips = clips(take, dur);
    dawEngine.clearTrackSources(track.id);
    const nextMixer = track.mixer ? { ...track.mixer, muted: false } : { volume: track.volume, pan: track.pan, muted: false, solo: track.solo };
    set((s) => ({
      selectedTrackId: track.id,
      tracks: s.tracks.map((t) =>
        t.id === track.id
          ? { ...track, activeVersionId: undefined, activeVersionTakeId: take.id, muted: false, mixer: nextMixer, clips: targetClips }
          : t
      ),
    }));
    for (const part of targetClips) {
      await dawEngine.loadClip(track.id, part.id, part.url, part.startTime, part.offset, part.duration);
    }
    if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
    dawEngine.updateTrackMixer(track.id, nextMixer as any);
  },

  selectMasterVersion: async (versionId) => {
    const state = get();
    const masterTrack = state.tracks.find((t) => t.id === 'master');
    if (!masterTrack) return;
    const dur = state.duration > 0 ? state.duration : 60;
    if (versionId === 'MST' || versionId === null) {
      const baseUrl = masterTrack.originalUrl || state.originalMasterUrl;
      if (!baseUrl) return;
      const masterClip: DAWClip = {
        id: 'clip-master',
        name: state.songTitle || 'Master Output',
        url: baseUrl,
        startTime: 0,
        duration: dur,
        offset: 0,
      };
      dawEngine.clearTrackSources('master');
      set((s) => ({
        selectedTrackId: 'master',
        tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, activeVersionTakeId: 'MST', clips: [masterClip] } : t)),
      }));
      await dawEngine.loadClip('master', 'clip-master', baseUrl, 0, 0, dur);
      if (masterTrack.fx) dawEngine.updateTrackFx('master', masterTrack.fx);
      if (masterTrack.mixer) dawEngine.updateTrackMixer('master', masterTrack.mixer as any);
      return;
    }
    const take = state.takes.find((tk) => tk.id === versionId);
    if (!take) return;
    const masterClip: DAWClip = {
      id: 'clip-master',
      name: `${state.songTitle || 'Master'} (#TK${take.take_number})`,
      url: take.url,
      startTime: 0,
      duration: dur,
      offset: 0,
    };
    dawEngine.clearTrackSources('master');
    set((s) => ({
      selectedTrackId: 'master',
      tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, activeVersionTakeId: take.id, clips: [masterClip] } : t)),
    }));
    await dawEngine.loadClip('master', 'clip-master', take.url, 0, 0, dur);
    if (masterTrack.fx) dawEngine.updateTrackFx('master', masterTrack.fx);
    if (masterTrack.mixer) dawEngine.updateTrackMixer('master', masterTrack.mixer as any);
  },

  pendingModalTrackId: null,
  clearPendingModalTrackId: () => set({ pendingModalTrackId: null }),
  pendingModalTool: null,
  openSynthModal: (type) => set({ pendingModalTool: type, activeView: type }),
  clearPendingModalTool: () => set({ pendingModalTool: null }),

  addTrack: (type, name, options) => {
    const isInstrumentModalTrack = type === 'sequencer' || type === 'pianoroll' || type === 'strudel';
    const shouldAutoOpenModal =
      options?.openModal !== undefined ? options.openModal : (type === 'sequencer' || type === 'pianoroll');
    if (isInstrumentModalTrack) {
      const existing = type === 'sequencer'
        ? get().tracks.find(
          (t) =>
            t.type === 'sequencer' ||
            (t.type === 'stem' && (t.layerName || t.stemType || t.name).toLowerCase().includes('drum'))
        )
        : get().tracks.find((t) => t.type === type);
      if (existing) {
        get().addSynthVersion(existing.id);
        set((state) => ({
          selectedTrackId: existing.id,
          activeView: type,
          pendingModalTrackId: shouldAutoOpenModal ? existing.id : state.pendingModalTrackId,
        }));
        return get().tracks.find((t) => t.id === existing.id) || existing;
      }
    }

    const canonicalName =
      name ||
      (type === 'pianoroll'
        ? 'Keys'
        : type === 'sequencer'
          ? 'Drums'
          : type === 'strudel'
            ? 'Code'
            : `${type.toUpperCase()} ${get().tracks.length + 1}`);

    const id = isInstrumentModalTrack
      ? `synth-${type}`
      : `track-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const synthColors: Record<string, string> = {
      pianoroll: '#a855f7',
      sequencer: '#ff0055',
      strudel: '#00ff66',
    };
    const colors = ['#00ffff', '#ff0055', '#00ff66', '#ffaa00', '#9933ff', '#0099ff'];
    const trackColor = synthColors[type] || colors[get().tracks.length % colors.length];

    const initialVoices = type === 'sequencer' ? JSON.parse(JSON.stringify(DEFAULT_SEQUENCER_VOICES)) : undefined;
    const initialNotes = type === 'pianoroll' ? [] : undefined;
    const initialCode = type === 'strudel' ? '' : undefined;
    const initialVersionId = `ver-${type}-1`;
    const initialVersions: SynthTrackVersion[] | undefined = isInstrumentModalTrack
      ? [
        {
          id: initialVersionId,
          versionNumber: 1,
          number: 1,
          createdAt: new Date().toISOString(),
          sequencerVoices: initialVoices ? JSON.parse(JSON.stringify(initialVoices)) : undefined,
          pianoRollNotes: initialNotes ? [] : undefined,
          strudelCode: initialCode,
        },
      ]
      : undefined;

    const newTrack: DAWTrack = {
      id,
      name: canonicalName,
      type,
      color: trackColor,
      volume: 1.0,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
      fx: JSON.parse(JSON.stringify(DEFAULT_FX)),
      hasOriginalStem: false,
      mounted: true,
      isWip: isInstrumentModalTrack,
      clips: [],
      sequencerVoices: initialVoices,
      pianoRollNotes: initialNotes,
      strudelCode: initialCode,
      versions: initialVersions,
      activeVersionId: isInstrumentModalTrack ? initialVersionId : undefined,
    };

    set((state) => ({
      tracks: [...state.tracks, newTrack],
      selectedTrackId: id,
      activeView: type === 'sequencer' ? 'sequencer' : type === 'pianoroll' ? 'pianoroll' : type === 'strudel' ? 'strudel' : state.activeView,
      pendingModalTrackId: shouldAutoOpenModal ? id : state.pendingModalTrackId,
    }));

    return newTrack;
  },

  addSynthVersion: (trackId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    const isDrumStem = Boolean(
      track &&
      track.type === 'stem' &&
      (track.layerName || track.stemType || track.name).toLowerCase().includes('drum')
    );
    if (!track || (track.type !== 'pianoroll' && track.type !== 'sequencer' && track.type !== 'strudel' && !isDrumStem)) {
      return null;
    }
    const effectiveSynthType = isDrumStem ? 'sequencer' : track.type;
    const syncedTrack = syncActiveSynthVersion(track);
    const existingVersions = syncedTrack.versions && syncedTrack.versions.length > 0
      ? syncedTrack.versions
      : isDrumStem
        ? []
        : [
          {
            id: `ver-${effectiveSynthType}-1`,
            versionNumber: 1,
            number: 1,
            createdAt: new Date().toISOString(),
            sequencerVoices: track.sequencerVoices ? JSON.parse(JSON.stringify(track.sequencerVoices)) : undefined,
            pianoRollNotes: track.pianoRollNotes ? JSON.parse(JSON.stringify(track.pianoRollNotes)) : undefined,
            strudelCode: track.strudelCode,
          },
        ];

    const nextVerNum = Math.max(0, ...existingVersions.map((v) => v.versionNumber)) + 1;
    const newVersion: SynthTrackVersion = {
      id: `ver-${effectiveSynthType}-${nextVerNum}-${Date.now().toString(36)}`,
      versionNumber: nextVerNum,
      number: nextVerNum,
      createdAt: new Date().toISOString(),
      sequencerVoices: effectiveSynthType === 'sequencer' ? JSON.parse(JSON.stringify(DEFAULT_SEQUENCER_VOICES)) : undefined,
      pianoRollNotes: effectiveSynthType === 'pianoroll' ? [] : undefined,
      strudelCode: effectiveSynthType === 'strudel' ? '' : undefined,
    };

    const nextMounted = true;
    const nextMuted = false;
    const nextMixer = {
      volume: track.mixer?.volume ?? track.volume ?? 1.0,
      pan: track.mixer?.pan ?? track.pan ?? 0,
      muted: nextMuted,
      solo: track.mixer?.solo ?? track.solo ?? false,
    };

    if (effectiveSynthType === 'sequencer') {
      dawEngine.clearTrackSources(trackId);
    }

    set((state) => ({
      selectedTrackId: trackId,
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? {
            ...syncedTrack,
            mounted: nextMounted,
            isWip: true,
            muted: nextMuted,
            mixer: nextMixer,
            versions: [...existingVersions, newVersion],
            activeVersionId: newVersion.id,
            activeVersionTakeId: isDrumStem ? newVersion.id : syncedTrack.activeVersionTakeId,
            sequencerVoices: newVersion.sequencerVoices
              ? JSON.parse(JSON.stringify(newVersion.sequencerVoices))
              : t.sequencerVoices,
            pianoRollNotes: newVersion.pianoRollNotes
              ? JSON.parse(JSON.stringify(newVersion.pianoRollNotes))
              : t.pianoRollNotes,
            strudelCode: newVersion.strudelCode ?? t.strudelCode,
          }
          : t
      ),
    }));

    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      if ((updated.type === 'sequencer' || isDrumStem) && updated.sequencerVoices) {
        dawEngine.scheduleSequencer(updated);
      } else if (updated.type === 'pianoroll' && updated.pianoRollNotes) {
        dawEngine.schedulePiano(updated);
      } else if (updated.type === 'strudel') {
        dawEngine.scheduleStrudel(trackId, updated.strudelCode || '');
      }
      dawEngine.updateTrackMixer(trackId, nextMixer);
    }

    return newVersion;
  },

  selectSynthVersion: (trackId, versionId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || !track.versions) return;
    const isDrumStem = Boolean(
      track.type === 'stem' &&
      (track.layerName || track.stemType || track.name).toLowerCase().includes('drum')
    );
    const syncedTrack = syncActiveSynthVersion(track);
    const targetVer = syncedTrack.versions?.find((v) => v.id === versionId);
    if (!targetVer) return;

    const nextMounted = true;
    const nextMuted = false;
    const nextMixer = {
      volume: track.mixer?.volume ?? track.volume ?? 1.0,
      pan: track.mixer?.pan ?? track.pan ?? 0,
      muted: nextMuted,
      solo: track.mixer?.solo ?? track.solo ?? false,
    };

    if (track.type === 'sequencer' || isDrumStem) {
      dawEngine.clearTrackSources(trackId);
    }

    set((state) => ({
      selectedTrackId: trackId,
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? {
            ...syncedTrack,
            mounted: nextMounted,
            muted: nextMuted,
            mixer: nextMixer,
            activeVersionId: targetVer.id,
            activeVersionTakeId: isDrumStem ? targetVer.id : syncedTrack.activeVersionTakeId,
            sequencerVoices: targetVer.sequencerVoices
              ? JSON.parse(JSON.stringify(targetVer.sequencerVoices))
              : t.sequencerVoices,
            pianoRollNotes: targetVer.pianoRollNotes
              ? JSON.parse(JSON.stringify(targetVer.pianoRollNotes))
              : t.pianoRollNotes,
            strudelCode: targetVer.strudelCode ?? t.strudelCode,
          }
          : t
      ),
    }));

    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      if ((updated.type === 'sequencer' || isDrumStem) && updated.sequencerVoices) {
        dawEngine.scheduleSequencer(updated);
      } else if (updated.type === 'pianoroll' && updated.pianoRollNotes) {
        dawEngine.schedulePiano(updated);
      } else if (updated.type === 'strudel') {
        dawEngine.scheduleStrudel(trackId, updated.strudelCode || '');
      }
      if (updated.fx) dawEngine.updateTrackFx(trackId, updated.fx);
      dawEngine.updateTrackMixer(trackId, nextMixer);
    }
  },

  deleteSynthVersion: (trackId, versionId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || !track.versions) return;
    const isDrumStem = Boolean(
      track.type === 'stem' &&
      (track.layerName || track.stemType || track.name).toLowerCase().includes('drum')
    );
    const remaining = track.versions.filter((v) => v.id !== versionId);
    if (remaining.length === 0) {
      if (track.hasOriginalStem || isDrumStem) {
        set((state) => ({
          tracks: state.tracks.map((t) =>
            t.id === trackId
              ? {
                ...t,
                versions: [],
                activeVersionId: undefined,
                sequencerVoices: undefined,
              }
              : t
          ),
        }));
        void get().selectLaneVersion(trackId, 'ORG');
        return;
      }
      get().removeTrack(trackId);
      return;
    }
    const nextActive = remaining.find((v) => v.id === track.activeVersionId) || remaining[remaining.length - 1];
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? {
            ...t,
            versions: remaining,
            activeVersionId: nextActive.id,
            activeVersionTakeId: isDrumStem ? nextActive.id : t.activeVersionTakeId,
            sequencerVoices: nextActive.sequencerVoices
              ? JSON.parse(JSON.stringify(nextActive.sequencerVoices))
              : t.sequencerVoices,
            pianoRollNotes: nextActive.pianoRollNotes
              ? JSON.parse(JSON.stringify(nextActive.pianoRollNotes))
              : t.pianoRollNotes,
            strudelCode: nextActive.strudelCode ?? t.strudelCode,
          }
          : t
      ),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated && updated.mounted !== false) {
      if ((updated.type === 'sequencer' || isDrumStem) && updated.sequencerVoices) {
        dawEngine.scheduleSequencer(updated);
      } else if (updated.type === 'pianoroll' && updated.pianoRollNotes) {
        dawEngine.schedulePiano(updated);
      } else if (updated.type === 'strudel') {
        dawEngine.scheduleStrudel(trackId, updated.strudelCode || '');
      }
    }
  },

  toggleTrackMounted: (trackId, explicitMounted) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track) return;
    const currentlyMounted = track.mounted !== false;
    const nextMounted = explicitMounted !== undefined ? explicitMounted : !currentlyMounted;
    const nextMuted = !nextMounted;
    const nextMixer = {
      volume: track.mixer?.volume ?? track.volume ?? 1.0,
      pan: track.mixer?.pan ?? track.pan ?? 0,
      muted: nextMuted,
      solo: nextMounted ? (track.mixer?.solo ?? track.solo ?? false) : false,
    };

    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? {
            ...t,
            mounted: nextMounted,
            muted: nextMuted,
            solo: nextMixer.solo,
            mixer: nextMixer,
          }
          : t
      ),
    }));

    const updated = get().tracks.find((t) => t.id === trackId);
    if (!updated) return;

    if (nextMounted) {
      if ((updated.type === 'sequencer' || Boolean(updated.activeVersionId)) && updated.sequencerVoices) {
        dawEngine.scheduleSequencer(updated);
      } else if (updated.type === 'pianoroll' && updated.pianoRollNotes) {
        dawEngine.schedulePiano(updated);
      } else if (updated.type === 'strudel') {
        dawEngine.scheduleStrudel(trackId, updated.strudelCode || '');
      } else {
        for (const clip of updated.clips) {
          if (clip.url) {
            void dawEngine.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
      }
      if (updated.fx) dawEngine.updateTrackFx(trackId, updated.fx);
    }
    dawEngine.updateTrackMixer(trackId, nextMixer);
  },

  buildWipSnapshot: () => {
    const state = get();
    const synthTracks = state.tracks
      .filter(
        (t) =>
          (t.type === 'pianoroll' ||
            t.type === 'sequencer' ||
            t.type === 'strudel' ||
            Boolean(t.versions && t.versions.length > 0)) &&
          isTrackSynthModified(t)
      )
      .map((t) => {
        const synced = syncActiveSynthVersion(t);
        const effectiveType =
          synced.type === 'stem' && (synced.layerName || synced.stemType || synced.name).toLowerCase().includes('drum')
            ? 'sequencer'
            : synced.type;
        return {
          id: synced.id,
          name: synced.name,
          type: effectiveType,
          color: synced.color,
          volume: synced.volume,
          pan: synced.pan,
          fx: synced.fx,
          sequencerVoices: synced.sequencerVoices,
          pianoRollNotes: synced.pianoRollNotes,
          strudelCode: synced.strudelCode,
          versions: synced.versions,
          activeVersionId: synced.activeVersionId,
        };
      });

    const trackEdits: Record<string, any> = {};
    for (const t of state.tracks) {
      const key = t.id === 'master' ? 'master' : (t.layerName || t.id);
      const clipSculpts: Record<string, WaveSculptState> = {};
      for (const c of t.clips) {
        if (c.sculpt) clipSculpts[c.id] = c.sculpt;
      }
      trackEdits[key] = {
        trackId: t.id,
        volume: t.mixer?.volume ?? t.volume,
        pan: t.mixer?.pan ?? t.pan,
        muted: t.mounted === false ? false : Boolean(t.mixer?.muted ?? t.muted),
        solo: Boolean(t.mixer?.solo ?? t.solo),
        fx: t.fx,
        sculpt: t.sculpt,
        clipSculpts,
        clips: t.clips.map(stripClipBuffer),
      };
    }

    return {
      songId: state.songId,
      ...(state.bpmSource === 'user' ? { bpm: state.bpm } : {}),
      sectionEdits: state.sectionEdits,
      sectionGain: state.sectionGain,
      sectionLow: state.sectionLow,
      sectionMid: state.sectionMid,
      sectionHigh: state.sectionHigh,
      originals: state.originals,
      synthTracks,
      synthLanes: synthTracks,
      trackEdits,
    };
  },

  hydrateWipSnapshot: (wip) => {
    if (!wip || typeof wip !== 'object') return;
    const state = get();
    let nextTracks = [...state.tracks];

    // 1. Apply persisted Mixer, FX, and WaveSculpt edits onto existing tracks (Master, Stems, Lanes)
    const trackEdits = wip.trackEdits && typeof wip.trackEdits === 'object' ? wip.trackEdits : {};
    nextTracks = nextTracks.map((t) => {
      const key = t.id === 'master' ? 'master' : (t.layerName || t.id);
      const edit = trackEdits[key] || trackEdits[t.id];
      if (!edit) return t;
      const vol = typeof edit.volume === 'number' ? edit.volume : t.volume;
      const pan = typeof edit.pan === 'number' ? edit.pan : t.pan;
      const muted = typeof edit.muted === 'boolean' ? edit.muted : t.muted;
      const solo = typeof edit.solo === 'boolean' ? edit.solo : t.solo;
      const fx = edit.fx ? { ...DEFAULT_FX, ...edit.fx } : t.fx;
      const sculpt = edit.sculpt || t.sculpt;
      const clipSculpts = edit.clipSculpts && typeof edit.clipSculpts === 'object' ? edit.clipSculpts : {};
      const canonicalOriginalUrl =
        t.id === 'master'
          ? (!t.activeVersionTakeId || t.activeVersionTakeId === 'MST' ? t.originalUrl : undefined)
          : (t.type === 'stem' && (!t.activeVersionTakeId || t.activeVersionTakeId === 'ORG') && !t.activeVersionId ? t.originalUrl : undefined);
      const historicalTakeUrls = canonicalOriginalUrl
        ? new Set(
            state.takes
              .filter((tk) =>
                t.id === 'master'
                  ? (!tk.stem_id || tk.stem_id === t.stemId || tk.stem_id.startsWith('stem-master') || tk.stem_id.startsWith('stm-master'))
                  : tk.stem_id === t.id,
              )
              .map((tk) => tk.url)
              .filter((u): u is string => Boolean(u) && u !== canonicalOriginalUrl),
          )
        : null;
      const canonicalClipId = t.id === 'master' ? 'clip-master' : `clip-${t.id}`;
      const canonicalDur = t.clips[0]?.duration ?? (state.duration > 0 ? state.duration : undefined);
      const restoredClips = Array.isArray(edit.clips)
        ? edit.clips
            .filter((c: any) => c && typeof c.url === 'string' && typeof c.duration === 'number' && c.duration > 0)
            .map((c: any) => {
              const clipId = String(c.id || `clip-${t.id}`);
              const rawUrl = String(c.url);
              const useFreshCanonical = Boolean(
                canonicalOriginalUrl &&
                rawUrl !== canonicalOriginalUrl &&
                (clipId === canonicalClipId || historicalTakeUrls?.has(rawUrl)),
              );
              const startTime = Number(c.startTime || 0);
              const offset = Number(c.offset || 0);
              const duration =
                useFreshCanonical && clipId === canonicalClipId && startTime === 0 && offset === 0 && canonicalDur
                  ? canonicalDur
                  : Number(c.duration);
              return {
                id: clipId,
                name: String(c.name || t.name),
                url: useFreshCanonical ? canonicalOriginalUrl! : rawUrl,
                startTime,
                offset,
                duration,
                ...(typeof c.origin === 'number' ? { origin: c.origin } : {}),
                ...(typeof c.fadeIn === 'number' ? { fadeIn: c.fadeIn } : {}),
                ...(typeof c.fadeOut === 'number' ? { fadeOut: c.fadeOut } : {}),
                ...(c.sculpt ? { sculpt: c.sculpt } : clipSculpts[c.id] ? { sculpt: clipSculpts[c.id] } : {}),
              };
            })
        : t.clips.map((c) => (clipSculpts[c.id] ? { ...c, sculpt: clipSculpts[c.id] } : c));
      return {
        ...t,
        volume: vol,
        pan,
        muted,
        solo,
        mixer: { volume: vol, pan, muted, solo },
        fx,
        sculpt,
        clips: restoredClips,
      };
    });

    // 2. Hydrate uncommitted Keys, Drums, and Code into LANES unselected & unmounted (not part of Master)
    nextTracks = consolidateCanonicalTracks(nextTracks, true);
    const savedSynthetics = Array.isArray(wip.synthTracks)
      ? wip.synthTracks
      : (Array.isArray(wip.synthLanes) ? wip.synthLanes : []);
    for (const rawSynth of savedSynthetics) {
      if (!rawSynth || !rawSynth.type) continue;
      const hasContent =
        synthVersionHasContent(rawSynth) ||
        (Array.isArray(rawSynth.versions) && rawSynth.versions.some((v: any) => synthVersionHasContent(v)));
      if (!hasContent) continue;
      const drumStemTargetIdx =
        rawSynth.type === 'sequencer'
          ? nextTracks.findIndex(
            (t) =>
              t.type === 'stem' &&
              (t.layerName || t.stemType || t.name).toLowerCase().includes('drum')
          )
          : -1;
      const existingIdx =
        drumStemTargetIdx >= 0
          ? drumStemTargetIdx
          : nextTracks.findIndex((t) => t.id === rawSynth.id || t.type === rawSynth.type);
      const versions: SynthTrackVersion[] = Array.isArray(rawSynth.versions) && rawSynth.versions.length > 0
        ? rawSynth.versions.map((v: any, idx: number) => ({
          ...v,
          versionNumber: v.versionNumber ?? v.number ?? idx + 1,
          number: v.number ?? v.versionNumber ?? idx + 1,
        }))
        : [
          {
            id: `ver-${rawSynth.type}-1`,
            versionNumber: 1,
            number: 1,
            createdAt: new Date().toISOString(),
            sequencerVoices: rawSynth.sequencerVoices,
            pianoRollNotes: rawSynth.pianoRollNotes,
            strudelCode: rawSynth.strudelCode,
          },
        ];
      const activeVersionId = rawSynth.activeVersionId || versions[versions.length - 1].id;
      const activeVer = versions.find((v) => v.id === activeVersionId) || versions[versions.length - 1];
      const vol = typeof rawSynth.volume === 'number' ? rawSynth.volume : 1.0;
      const pan = typeof rawSynth.pan === 'number' ? rawSynth.pan : 0;

      if (existingIdx >= 0 && nextTracks[existingIdx].type === 'stem') {
        const stemTarget = nextTracks[existingIdx];
        nextTracks[existingIdx] = {
          ...stemTarget,
          versions,
          sequencerVoices: activeVer.sequencerVoices ?? rawSynth.sequencerVoices ?? stemTarget.sequencerVoices,
          activeVersionId: undefined,
          activeVersionTakeId: stemTarget.activeVersionTakeId || 'ORG',
        };
        continue;
      }

      // On reload/reopen: unselected & unmounted (muted from Master playback until mounted by user)
      const hydratedSynth: DAWTrack = {
        id: rawSynth.id || `synth-${rawSynth.type}`,
        name: rawSynth.name || (rawSynth.type === 'pianoroll' ? 'Keys' : rawSynth.type === 'sequencer' ? 'Drums' : 'Code'),
        type: rawSynth.type,
        color: rawSynth.color || (rawSynth.type === 'pianoroll' ? '#a855f7' : rawSynth.type === 'sequencer' ? '#ff0055' : '#00ff66'),
        volume: vol,
        pan,
        muted: true,
        solo: false,
        mixer: { volume: vol, pan, muted: true, solo: false },
        fx: rawSynth.fx ? { ...DEFAULT_FX, ...rawSynth.fx } : JSON.parse(JSON.stringify(DEFAULT_FX)),
        hasOriginalStem: false,
        mounted: false,
        isWip: true,
        clips: [],
        sequencerVoices: activeVer.sequencerVoices ?? rawSynth.sequencerVoices,
        pianoRollNotes: activeVer.pianoRollNotes ?? rawSynth.pianoRollNotes,
        strudelCode: activeVer.strudelCode ?? rawSynth.strudelCode,
        versions,
        activeVersionId,
      };

      if (existingIdx >= 0) {
        nextTracks[existingIdx] = hydratedSynth;
      } else {
        nextTracks.push(hydratedSynth);
      }
    }

    nextTracks = consolidateCanonicalTracks(nextTracks, true);

    const rawSectionEdits: unknown[] = Array.isArray(wip.sectionEdits) ? wip.sectionEdits : [];
    const restoredSectionEdits: SectionEditRegion[] = rawSectionEdits
      .filter(
        (item: any) =>
          item &&
          typeof item === 'object' &&
          item.region &&
          typeof item.region.start === 'number' &&
          typeof item.region.end === 'number' &&
          item.region.end > item.region.start + 0.01,
      )
      .map((item: any) => {
        sectionEditSeq += 1;
        return {
          id: typeof item.id === 'string' && item.id ? item.id : `sec-${Date.now().toString(36)}-${sectionEditSeq}`,
          region: { start: item.region.start, end: item.region.end },
          volume: typeof item.volume === 'number' ? item.volume : 1.0,
          pan: typeof item.pan === 'number' ? item.pan : 0,
          fx: item.fx ? { ...DEFAULT_FX, ...item.fx } : JSON.parse(JSON.stringify(DEFAULT_FX)),
          ...(item.sculpt ? { sculpt: item.sculpt } : {}),
        };
      })
      .filter((entry) => isSectionEditModified(entry))
      .sort((a, b) => a.region.start - b.region.start);

    set({
      tracks: nextTracks,
      selectedTrackId: nextTracks.some(t => t.id === state.selectedTrackId) ? state.selectedTrackId : 'master',
      sectionEdits: restoredSectionEdits,
      ...(typeof wip.bpm === 'number' && wip.bpm > 0 ? { bpm: wip.bpm, bpmSource: 'user' as const } : {}),
      ...(typeof wip.sectionGain === 'number' ? { sectionGain: wip.sectionGain } : {}),
      ...(typeof wip.sectionLow === 'number' ? { sectionLow: wip.sectionLow } : {}),
      ...(typeof wip.sectionMid === 'number' ? { sectionMid: wip.sectionMid } : {}),
      ...(typeof wip.sectionHigh === 'number' ? { sectionHigh: wip.sectionHigh } : {}),
    });

    dawEngine.syncSectionEdits(restoredSectionEdits);

    // Apply live FX, Mixer, Clips, and WaveSculpt states to DAWEngine immediately
    for (const track of nextTracks) {
      if (track.type === 'sequencer' && track.sequencerVoices) {
        dawEngine.scheduleSequencer(track);
      } else if (track.type === 'pianoroll' && track.pianoRollNotes) {
        dawEngine.schedulePiano(track);
      } else if (track.type === 'strudel' && track.strudelCode) {
        dawEngine.scheduleStrudel(track.id, track.strudelCode);
      } else {
        dawEngine.syncTrackClips(track);
      }
      if (track.fx) {
        dawEngine.updateTrackFx(track.id, track.fx);
      }
      if (track.mixer) {
        dawEngine.updateTrackMixer(track.id, track.mixer as any);
      }
      if (track.sculpt || track.clips.some((c) => Boolean(c.sculpt))) {
        dawEngine.applyTrackSculpt(track.id);
      }
    }
  },

  discardWipEdits: async () => {
    const state = get();
    const songId = state.songId;
    if (!songId) return;
    try {
      localStorage.removeItem(`wip:${songId}`);
    } catch { }
    try {
      await api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
        method: 'DELETE',
      });
    } catch { }
    try {
      await api.fetch('/api/editing/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId }),
      });
    } catch { }

    for (const t of state.tracks) {
      if (t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel') {
        dawEngine.disposeTrack(t.id);
      }
    }

    const cleanTracks = state.tracks
      .filter((t) => t.type !== 'pianoroll' && t.type !== 'sequencer' && t.type !== 'strudel')
      .map((t) => {
        const defaultVol = 1.0;
        const resetMixer = { volume: defaultVol, pan: 0, muted: false, solo: false };
        const resetFx = JSON.parse(JSON.stringify(DEFAULT_FX));
        return {
          ...t,
          volume: defaultVol,
          pan: 0,
          muted: false,
          solo: false,
          mixer: resetMixer,
          fx: resetFx,
          versions: undefined,
          activeVersionId: undefined,
          sequencerVoices: undefined,
          activeVersionTakeId: t.hasOriginalStem ? (t.id === 'master' ? 'MST' : 'ORG') : null,
          sculpt: createDefaultWaveSculpt(),
          clips: t.originalUrl
            ? [
                {
                  id: t.id === 'master' ? 'clip-master' : `clip-${t.id}`,
                  name: t.name,
                  url: t.originalUrl,
                  startTime: 0,
                  offset: 0,
                  duration: state.duration > 0 ? state.duration : 60,
                },
              ]
            : t.clips.map((c) => ({ ...c, sculpt: undefined })),
        };
      });

    set({
      tracks: cleanTracks,
      selectedTrackId: 'master',
      selection: null,
      sectionEdits: [],
      past: [],
      future: [],
      clipboard: null,
      anchor: null,
      sectionGain: 0,
      sectionLow: 0,
      sectionMid: 0,
      sectionHigh: 0,
    });

    dawEngine.syncSectionEdits([]);

    for (const t of cleanTracks) {
      dawEngine.syncTrackClips(t);
      dawEngine.updateTrackFx(t.id, t.fx);
      dawEngine.updateTrackMixer(t.id, t.mixer as any);
      dawEngine.applyTrackSculpt(t.id);
    }
    toast.success('All uncommitted WIP layers, mixer, FX, and wave sculpts discarded');
  },

  removeTrack: (trackId) => {
    if (trackId === 'master') return; // Cannot delete master
    const removed = get().tracks.find((t) => t.id === trackId);
    const take = get().takes.find((tk) => tk.id === trackId);
    const isReplacement = Boolean(take && isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task));
    if (removed && !take) {
      get().pushHistory();
    }
    dawEngine.disposeTrack(trackId);
    set((state) => {
      let nextOriginals = state.originals;
      if (isReplacement && removed?.clips.length) {
        for (const clip of removed.clips) {
          const rStart = clip.startTime;
          const rEnd = clip.startTime + clip.duration;
          nextOriginals = nextOriginals.flatMap(item =>
            item.end <= rStart || item.start >= rEnd
              ? [item]
              : [
                ...(item.start < rStart ? [{ start: item.start, end: rStart }] : []),
                ...(item.end > rEnd ? [{ start: rEnd, end: item.end }] : []),
              ],
          );
        }
      }
      return {
        tracks: state.tracks.filter((t) => t.id !== trackId),
        selectedTrackId: state.selectedTrackId === trackId ? 'master' : state.selectedTrackId,
        legoContextTrackIds: state.legoContextTrackIds.filter((id) => id !== trackId),
        originals: nextOriginals,
      };
    });
    if (isReplacement) dawEngine.syncOriginals();
  },

  updateTrackMixer: (trackId, partial) => {
    let wasJustMounted = false;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const updated = { ...t, ...partial };
        if (partial.muted === false && t.mounted === false) {
          updated.mounted = true;
          wasJustMounted = true;
        }
        updated.mixer = {
          volume: updated.volume,
          pan: updated.pan,
          muted: updated.muted,
          solo: updated.solo,
        };
        return updated;
      }),
    }));
    const targetTrack = get().tracks.find((t) => t.id === trackId);
    if (wasJustMounted && targetTrack) {
      if ((targetTrack.type === 'sequencer' || Boolean(targetTrack.activeVersionId)) && targetTrack.sequencerVoices) {
        dawEngine.scheduleSequencer(targetTrack);
      } else if (targetTrack.type === 'pianoroll' && targetTrack.pianoRollNotes) {
        dawEngine.schedulePiano(targetTrack);
      } else if (targetTrack.type === 'strudel' && targetTrack.strudelCode) {
        dawEngine.scheduleStrudel(trackId, targetTrack.strudelCode);
      }
    }
    if (targetTrack && (!targetTrack.muted || targetTrack.solo) && (partial.muted === false || partial.solo === true)) {
      for (const clip of targetTrack.clips) {
        if (clip.url) {
          void dawEngine.loadClip(trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      }
    }
    const mixer = targetTrack?.mixer || (targetTrack ? { volume: targetTrack.volume, pan: targetTrack.pan, muted: targetTrack.muted, solo: targetTrack.solo } : partial);
    dawEngine.updateTrackMixer(trackId, mixer as any);
  },

  updateTrackFx: (trackId: string, fxKeyOrConfig: any, partial?: any) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        if (typeof fxKeyOrConfig === 'string') {
          const fxKey = fxKeyOrConfig;
          const baseFx = t.fx || JSON.parse(JSON.stringify(DEFAULT_FX));
          const currentFxObj = (baseFx as any)[fxKey] || {};
          return {
            ...t,
            fx: {
              ...baseFx,
              [fxKey]: {
                ...currentFxObj,
                ...partial,
              },
            },
          };
        } else {
          return {
            ...t,
            fx: { ...fxKeyOrConfig },
          };
        }
      }),
    }));
    const targetTrack = get().tracks.find((t) => t.id === trackId);
    if (targetTrack) {
      dawEngine.updateTrackFx(trackId, targetTrack.fx);
    } else if (typeof fxKeyOrConfig !== 'string') {
      dawEngine.updateTrackFx(trackId, fxKeyOrConfig);
    }
  },

  addClip: (trackId, clip) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        return {
          ...t,
          clips: [...t.clips, clip],
        };
      }),
    }));
  },

  updateClip: (trackId, clipId, partial) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        return {
          ...t,
          clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...partial } : c)),
        };
      }),
    }));
  },

  removeClip: (trackId, clipId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        return {
          ...t,
          clips: t.clips.filter((c) => c.id !== clipId),
        };
      }),
    }));
  },

  updateTrackSculpt: (trackId, sculpt) => {
    let dirtyRange: [number, number] | undefined;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const base = t.sculpt || t.clips[0]?.sculpt || createDefaultWaveSculpt();
        const patch = typeof sculpt === 'function' ? sculpt(base) : sculpt;
        const next: WaveSculptState = {
          ...base,
          ...patch,
          nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : base.nodes,
          anchors: patch.anchors ? [...patch.anchors].sort((a, b) => a.position - b.position) : base.anchors,
        };
        if (next.mode === 'granular' && patch.anchors) {
          const prevAnchors = base.anchors ?? [];
          const nextAnchors = next.anchors ?? [];
          if (nextAnchors.length === 0 && prevAnchors.length > 0) {
            dirtyRange = undefined;
          } else {
            const prevMap = new Map(prevAnchors.map((a) => [a.id, a]));
            const nextMap = new Map(nextAnchors.map((a) => [a.id, a]));
            let minNorm = 1;
            let maxNorm = 0;
            const expandForPair = (a: (typeof nextAnchors)[number], other?: (typeof nextAnchors)[number]) => {
              if (
                !other ||
                other.position !== a.position ||
                other.gainDb !== a.gainDb ||
                other.timeShift !== a.timeShift ||
                other.bend !== a.bend ||
                other.radius !== a.radius ||
                other.smash !== a.smash ||
                other.smooth !== a.smooth ||
                other.sharpen !== a.sharpen
              ) {
                const baseR = Math.max(0.008, a.radius ?? 0.012, other?.radius ?? 0.012);
                const maxBend = Math.max(Math.abs(a.bend || 0), Math.abs(other?.bend || 0));
                const maxShift = Math.max(Math.abs(a.timeShift || 0), Math.abs(other?.timeShift || 0));
                const r = baseR * (1 + maxBend * 0.7 + maxShift * 0.5) * 1.65;
                const lo = Math.min(a.position, other?.position ?? a.position) - r;
                const hi = Math.max(a.position, other?.position ?? a.position) + r;
                if (lo < minNorm) minNorm = lo;
                if (hi > maxNorm) maxNorm = hi;
              }
            };
            for (const a of nextAnchors) expandForPair(a, prevMap.get(a.id));
            for (const p of prevAnchors) {
              if (!nextMap.has(p.id)) expandForPair(p, undefined);
            }
            if (maxNorm > minNorm) {
              dirtyRange = [Math.max(0, minNorm), Math.min(1, maxNorm)];
            }
          }
        }
        return {
          ...t,
          sculpt: next,
          clips: t.clips.map((c) => ({ ...c, sculpt: next })),
        };
      }),
    }));
    dawEngine.applyTrackSculpt(trackId, undefined, dirtyRange);
  },

  updateClipSculpt: (trackId, clipId, sculpt) => {
    let dirtyRange: [number, number] | undefined;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        let updatedSculpt: WaveSculptState | undefined;
        const nextClips = t.clips.map((c) => {
          if (c.id !== clipId) return c;
          const base = c.sculpt || t.sculpt || createDefaultWaveSculpt();
          const patch = typeof sculpt === 'function' ? sculpt(base) : sculpt;
          const next: WaveSculptState = {
            ...base,
            ...patch,
            nodes: patch.nodes ? [...patch.nodes].sort((a, b) => a.position - b.position) : base.nodes,
            anchors: patch.anchors ? [...patch.anchors].sort((a, b) => a.position - b.position) : base.anchors,
          };
          if (next.mode === 'granular' && patch.anchors) {
            const prevAnchors = base.anchors ?? [];
            const nextAnchors = next.anchors ?? [];
            if (nextAnchors.length === 0 && prevAnchors.length > 0) {
              dirtyRange = undefined;
            } else {
              const prevMap = new Map(prevAnchors.map((a) => [a.id, a]));
              const nextMap = new Map(nextAnchors.map((a) => [a.id, a]));
              let minNorm = 1;
              let maxNorm = 0;
              const expandForPair = (a: (typeof nextAnchors)[number], other?: (typeof nextAnchors)[number]) => {
                if (
                  !other ||
                  other.position !== a.position ||
                  other.gainDb !== a.gainDb ||
                  other.timeShift !== a.timeShift ||
                  other.bend !== a.bend ||
                  other.radius !== a.radius ||
                  other.smash !== a.smash ||
                  other.smooth !== a.smooth ||
                  other.sharpen !== a.sharpen
                ) {
                  const baseR = Math.max(0.008, a.radius ?? 0.012, other?.radius ?? 0.012);
                  const maxBend = Math.max(Math.abs(a.bend || 0), Math.abs(other?.bend || 0));
                  const maxShift = Math.max(Math.abs(a.timeShift || 0), Math.abs(other?.timeShift || 0));
                  const r = baseR * (1 + maxBend * 0.7 + maxShift * 0.5) * 1.65;
                  const lo = Math.min(a.position, other?.position ?? a.position) - r;
                  const hi = Math.max(a.position, other?.position ?? a.position) + r;
                  if (lo < minNorm) minNorm = lo;
                  if (hi > maxNorm) maxNorm = hi;
                }
              };
              for (const a of nextAnchors) expandForPair(a, prevMap.get(a.id));
              for (const p of prevAnchors) {
                if (!nextMap.has(p.id)) expandForPair(p, undefined);
              }
              if (maxNorm > minNorm) {
                dirtyRange = [Math.max(0, minNorm), Math.min(1, maxNorm)];
              }
            }
          }
          updatedSculpt = next;
          return { ...c, sculpt: next };
        });
        return {
          ...t,
          sculpt: updatedSculpt ?? t.sculpt,
          clips: nextClips,
        };
      }),
    }));
    dawEngine.applyTrackSculpt(trackId, clipId, dirtyRange);
  },

  resetTrackSculpt: (trackId, clipId) => {
    const targetTrack = get().tracks.find((t) => t.id === trackId);
    const hasSculpt = Boolean(
      targetTrack &&
      (
        !isIdentityWaveSculpt(targetTrack.sculpt) ||
        targetTrack.clips.some((c) => (!clipId || c.id === clipId) && !isIdentityWaveSculpt(c.sculpt))
      ),
    );
    if (hasSculpt) {
      get().pushHistory();
    }
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const fresh = createDefaultWaveSculpt();
        if (clipId) {
          return {
            ...t,
            sculpt: fresh,
            clips: t.clips.map((c) => (c.id === clipId ? { ...c, sculpt: fresh } : c)),
          };
        }
        return {
          ...t,
          sculpt: fresh,
          clips: t.clips.map((c) => ({ ...c, sculpt: fresh })),
        };
      }),
    }));
    dawEngine.applyTrackSculpt(trackId, clipId);
  },

  toggleSequencerStep: (trackId, voiceIdx, stepIdx) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (
          t.id !== trackId ||
          !t.sequencerVoices ||
          voiceIdx < 0 ||
          voiceIdx >= t.sequencerVoices.length ||
          stepIdx < 0 ||
          stepIdx >= (t.sequencerVoices[voiceIdx]?.steps?.length ?? 0)
        ) {
          return t;
        }
        const newVoices = [...t.sequencerVoices];
        const v = { ...newVoices[voiceIdx] };
        const newSteps = [...v.steps];
        newSteps[stepIdx] = !newSteps[stepIdx];
        v.steps = newSteps;
        newVoices[voiceIdx] = v;
        return syncActiveSynthVersion({ ...t, isWip: true, mounted: true, muted: false, mixer: t.mixer ? { ...t.mixer, muted: false } : undefined, sequencerVoices: newVoices });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.sequencerVoices) {
      dawEngine.scheduleSequencer(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  setSequencerVoiceVolume: (trackId, voiceIdx, stepIdx, velocity) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (
          t.id !== trackId ||
          !t.sequencerVoices ||
          voiceIdx < 0 ||
          voiceIdx >= t.sequencerVoices.length ||
          stepIdx < 0 ||
          stepIdx >= (t.sequencerVoices[voiceIdx]?.velocity?.length ?? 0)
        ) {
          return t;
        }
        const newVoices = [...t.sequencerVoices];
        const v = { ...newVoices[voiceIdx] };
        const newVel = [...v.velocity];
        newVel[stepIdx] = velocity;
        v.velocity = newVel;
        newVoices[voiceIdx] = v;
        return syncActiveSynthVersion({ ...t, isWip: true, sequencerVoices: newVoices });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.sequencerVoices && updated.mounted !== false) {
      dawEngine.scheduleSequencer(updated);
    }
  },

  clearSequencerSteps: (trackId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId || !t.sequencerVoices) return t;
        const newVoices = t.sequencerVoices.map((v) => ({
          ...v,
          steps: new Array(v.steps.length).fill(false),
        }));
        return syncActiveSynthVersion({ ...t, isWip: true, sequencerVoices: newVoices });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.sequencerVoices) {
      dawEngine.scheduleSequencer(updated);
    }
  },

  randomizeSequencerSteps: (trackId, density = 0.3) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId || !t.sequencerVoices) return t;
        const newVoices = t.sequencerVoices.map((v) => ({
          ...v,
          steps: v.steps.map(() => Math.random() < density),
        }));
        return syncActiveSynthVersion({ ...t, isWip: true, mounted: true, muted: false, mixer: t.mixer ? { ...t.mixer, muted: false } : undefined, sequencerVoices: newVoices });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.sequencerVoices) {
      dawEngine.scheduleSequencer(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  addPianoRollNote: (trackId, note) => {
    const id = `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const notes = t.pianoRollNotes || [];
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          mounted: true,
          muted: false,
          mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
          pianoRollNotes: [...notes, { ...note, id }],
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes) {
      dawEngine.schedulePiano(updated);
      dawEngine.updateTrackMixer(trackId, updated.mixer as any);
    }
  },

  removePianoRollNote: (trackId, noteId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId || !t.pianoRollNotes) return t;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: t.pianoRollNotes.filter((n) => n.id !== noteId),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes && updated.mounted !== false) {
      dawEngine.schedulePiano(updated);
    }
  },

  clearPianoRollNotes: (trackId) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: [],
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes) {
      dawEngine.schedulePiano(updated);
    }
  },

  quantizePianoRoll: (trackId, gridDivision) => {
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId || !t.pianoRollNotes) return t;
        return syncActiveSynthVersion({
          ...t,
          isWip: true,
          pianoRollNotes: t.pianoRollNotes.map((n) => ({
            ...n,
            startTime: Math.round(n.startTime / gridDivision) * gridDivision,
            duration: Math.max(gridDivision, Math.round(n.duration / gridDivision) * gridDivision),
          })),
        });
      }),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated?.pianoRollNotes && updated.mounted !== false) {
      dawEngine.schedulePiano(updated);
    }
  },

  updateStrudelCode: (trackId, strudelCode) => {
    const prevTrack = get().tracks.find((t) => t.id === trackId);
    const wasMutedOrUnmounted = Boolean(
      prevTrack && (prevTrack.muted || prevTrack.mixer?.muted || prevTrack.mounted === false)
    );
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? syncActiveSynthVersion({
            ...t,
            isWip: true,
            mounted: true,
            muted: false,
            mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
            strudelCode,
          })
          : t
      ),
    }));
    const updated = get().tracks.find((t) => t.id === trackId);
    if (updated) {
      dawEngine.scheduleStrudel(trackId, strudelCode);
      if (wasMutedOrUnmounted) {
        dawEngine.updateTrackMixer(trackId, updated.mixer as any);
      }
    }
  },

  toggleLegoContext: (trackId) => {
    set((state) => {
      const exists = state.legoContextTrackIds.includes(trackId);
      return {
        legoContextTrackIds: exists
          ? state.legoContextTrackIds.filter((id) => id !== trackId)
          : trackId === 'master' ? ['master'] : [...state.legoContextTrackIds.filter(id => id !== 'master'), trackId],
      };
    });
  },

  pendingTake: null,
  setTakes: (incomingTakes) => {
    const state = get();
    const localPastes = state.takes.filter(
      (t) => t.id.startsWith('paste-') && !incomingTakes.some((s) => s.id === t.id),
    );
    const takes = [...incomingTakes, ...localPastes];
    for (const tk of takes) {
      if (tk?.url && (tk as any).peaks) {
        seedResolvedPeaks(tk.url, (tk as any).peaks);
      }
    }
    const tracks = retained(state.tracks, takes);
    for (const track of state.tracks) if (!tracks.includes(track)) dawEngine.disposeTrack(track.id);
    const baseTake = takes.find(take => take.task === 'text2music') ?? takes.find(take => take.is_active);
    const baseParams = baseTake?.provenance?.parameters;
    const resolvedKeyScale = baseParams?.submitted?.keyScale ?? baseParams?.submitted?.keyscale ?? baseParams?.resolved?.keyscale ?? state.keyScale;
    const resolvedStylePrompt = baseTake?.prompt ?? baseParams?.submitted?.prompt ?? baseParams?.submitted?.tags ?? baseParams?.resolved?.caption ?? state.stylePrompt;
    const resolvedLyrics =
      takes.find(t => t.is_active && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
      takes.find(t => t.task === 'text2music' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
      takes.map(t => (t.provenance?.parameters as any)?.transcribedLyrics).find((l: any) => typeof l === 'string' && l.trim() && l.trim() !== '[Instrumental]') ??
      state.lyrics;
    const resolvedAlignment =
      takes
        .map(t => (t.provenance?.parameters as any)?.lyricsAlignment as LyricsAlignment | undefined)
        .find(a => a && Array.isArray(a.lines) && a.lines.some(l => typeof l?.start === 'number')) ??
      state.lyricsAlignment ??
      null;
    set({
      takes,
      tracks,
      ...(state.bpmSource !== 'user' && (baseParams?.submitted?.bpm ?? baseParams?.resolved?.bpm)
        ? { bpm: Number(baseParams?.submitted?.bpm ?? baseParams?.resolved?.bpm), bpmSource: 'song' as const }
        : {}),
      ...(resolvedKeyScale ? { keyScale: String(resolvedKeyScale) } : {}),
      ...(resolvedStylePrompt ? { stylePrompt: String(resolvedStylePrompt) } : {}),
      ...(resolvedLyrics ? { lyrics: String(resolvedLyrics) } : {}),
      lyricsAlignment: resolvedAlignment,
    });
    get().syncLayerTracks();
  },
  upsertTake: (take) => {
    if (take?.url && (take as any).peaks) {
      seedResolvedPeaks(take.url, (take as any).peaks);
    }
    set(state => ({ takes: [...state.takes.filter(item => item.id !== take.id), take] }));
    get().syncLayerTracks(take.id);
  },
  moveTake: async (takeId, shift) => {
    if (!Number.isFinite(shift) || get().pendingTake) return;
    const track = get().tracks.find(track => track.id === takeId && track.activeTakeId === takeId);
    const take = get().takes.find(take => take.id === takeId);
    if (!track || !take || !track.clips.length) return;
    const isReplacement = isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task);
    const wasOrgMuted = track.clips.some((clip) =>
      isRangeCoveredByIntervals(get().originals, clip.startTime, clip.startTime + clip.duration),
    );
    const shouldMoveOriginals = isReplacement || wasOrgMuted;
    const original = clips(take, get().duration);
    const starts = track.clips.map((clip, index) => clip.origin ?? original[index]?.startTime ?? clip.startTime);
    const moved = Math.max(shift, -Math.min(...starts));
    const next = track.clips.map((clip, index) => ({ ...clip, origin: starts[index], startTime: Number((starts[index] + moved).toFixed(4)) }));
    const nextStart = Math.min(...next.map(clip => clip.startTime));
    const nextEnd = Math.max(...next.map(clip => clip.startTime + clip.duration));
    get().pushHistory();
    set(state => {
      let nextOriginals = state.originals;
      if (shouldMoveOriginals) {
        for (const clip of track.clips) {
          nextOriginals = subtractInterval(nextOriginals, {
            start: clip.startTime,
            end: clip.startTime + clip.duration,
          });
        }
        nextOriginals = mergeIntervals([
          ...nextOriginals,
          ...next.map(clip => ({ start: clip.startTime, end: clip.startTime + clip.duration })),
        ]);
      }
      const nextTakes = take.id.startsWith('paste-')
        ? state.takes.map(item =>
            item.id === takeId
              ? {
                  ...item,
                  editing_start: nextStart,
                  editing_end: nextEnd,
                  provenance: {
                    ...item.provenance,
                    region: { start: nextStart, end: nextEnd },
                  },
                }
              : item,
          )
        : state.takes;
      return {
        takes: nextTakes,
        tracks: state.tracks.map(item => item.id === takeId ? { ...item, clips: next } : item),
        originals: nextOriginals,
        selection: { start: nextStart, end: nextEnd },
      };
    });
    if (shouldMoveOriginals) dawEngine.syncOriginals();
    for (const clip of next) {
      dawEngine.updateClipTransport(takeId, clip.id, clip.startTime, clip.offset, clip.duration);
    }
  },
  toggleOriginal: (region) => {
    set((state) => ({
      originals: isRangeCoveredByIntervals(state.originals, region.start, region.end)
        ? subtractInterval(state.originals, region)
        : mergeIntervals([...state.originals, region]),
    }));
    dawEngine.syncOriginals();
  },
  mergeTakes: async (takeIds, selectedRegion) => {
    const state = get();
    if (state.pendingTake) return;
    if (!takeIds.length) {
      if (isMasterLocallyModified(state)) {
        await get().mergeMasterEdits();
      }
      return;
    }
    const takeCandidates = takeIds
      .map(id => state.takes.find(take => take.id === id))
      .filter((take): take is Take => Boolean(take));
    const laneTracksToMerge = takeIds
      .filter(id => !state.takes.some(take => take.id === id))
      .map(id => state.tracks.find(track => track.id === id && track.id !== 'master'))
      .filter((track): track is DAWTrack => Boolean(track));
    if (takeCandidates.length + laneTracksToMerge.length !== takeIds.length) return;

    const solo = state.tracks.some(track => track.solo);
    if (
      takeCandidates.some(take => {
        const track = state.tracks.find(track => track.id === take.id);
        return !track || track.muted || (solo && !track.solo);
      })
    ) {
      toast.error('Enable the selected layers and clear other lane solos before merging');
      return;
    }

    if (laneTracksToMerge.length > 0) {
      for (const track of state.tracks) {
        if (track.solo) {
          get().updateTrackMixer(track.id, { solo: false });
        }
      }
      for (const lane of laneTracksToMerge) {
        if (lane.muted || lane.mounted === false) {
          get().toggleTrackMounted(lane.id, true);
        }
      }
    }

    const placements = takeCandidates.map(take => {
      const track = state.tracks.find(track => track.id === take.id && track.activeTakeId === take.id);
      const clip = track?.clips[0];
      return { takeId: take.id, shift: clip ? clip.startTime - (clip.origin ?? clips(take, state.duration)[0].startTime) : 0 };
    });
    const ranges = takeCandidates.flatMap(take => state.tracks.find(track => track.id === take.id)?.clips.map(clip => ({ start: clip.startTime, end: clip.startTime + clip.duration })) ?? [interval(take, state.duration)]);
    const hadMasterEdits = isMasterLocallyModified(state);
    const region = selectedRegion ?? (
      takeCandidates.length > 0 && laneTracksToMerge.length === 0 && !hadMasterEdits
        ? { start: Math.min(...ranges.map(range => range.start)), end: Math.max(...ranges.map(range => range.end)) }
        : { start: 0, end: Math.max(state.duration, ...ranges.map(range => range.end)) }
    );
    const songId = state.songId;
    const prevMasterTakeId = getActiveMasterTakeId(state);
    const preMergeSnap = captureHistorySnapshot(state);
    const masterTrack = state.tracks.find((track) => track.id === 'master');
    const extendClips = takeCandidates
      .filter(take => take.task === 'extend')
      .flatMap(take => state.tracks.find(track => track.id === take.id)?.clips.map(clip => ({ startTime: clip.startTime, duration: clip.duration })) ?? []);
    const includeMasterInRegion =
      !masterTrack?.muted &&
      (extendClips.length > 0 || !isRangeCoveredByIntervals(state.originals, region.start, region.end));
    set({ pendingTake: takeIds[0] });
    try {
      const ids = includeMasterInRegion ? ['master', ...takeIds] : [...takeIds];
      const renderDuration = extendClips.length > 0
        ? Math.max(masterArrangement(state.duration, extendClips).duration, region.end)
        : region.end;
      const rendered = await dawEngine.render(ids, renderDuration, true, region.start);
      const form = new FormData(); form.append('file', rendered, 'master.wav');
      const upload = await api.fetch(`/api/editing/source?songId=${encodeURIComponent(songId)}`, { method: 'POST', body: form });
      const data = await upload.json();
      if (!upload.ok || !data.url) throw new Error(data.error || 'Could not save the selected section');
      const backendTakeCandidates = takeCandidates.filter(t => !t.id.startsWith('paste-'));
      const localPasteTakes = takeCandidates.filter(t => t.id.startsWith('paste-'));
      const layerNames = [
        ...laneTracksToMerge.map(track => track.layerName || track.name.toLowerCase().replace(/\s+/g, '_')),
        ...localPasteTakes.map(() => 'sample'),
      ];
      const compositionPayload = {
        takeIds: backendTakeCandidates.map(t => t.id),
        ...(layerNames.length > 0 ? { layerNames } : {}),
        placements: placements.filter(p => !p.takeId.startsWith('paste-')),
        region,
        audioOffset: 0,
        original: includeMasterInRegion,
        commitId: state.commits[0]?.id ?? null,
        srcAudioUrl: data.url,
      };
      const response = await api.fetch('/api/editing/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId,
          takeId: backendTakeCandidates[0]?.id ?? laneTracksToMerge[0]?.id ?? 'master',
          action: 'merge',
          composition: compositionPayload,
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Could not merge the section');
      const history = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
      if (!history.ok) throw new Error('Could not refresh the saved master');
      const project = await history.json();
      if (get().songId !== songId) return;
      const nextDuration = result.take.provenance?.outputDuration ?? state.duration;
      const nextMasterUrl = result.take.url;
      const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
      const resetFx: DSPFxConfig = JSON.parse(JSON.stringify(DEFAULT_FX));
      const coversWholeMaster = region.start <= 0.01 && region.end >= state.duration - 0.1;
      const serverUndoPast: HistorySnapshot[] =
        prevMasterTakeId && prevMasterTakeId !== result.take.id
          ? [{ ...preMergeSnap, serverMasterTakeId: prevMasterTakeId }]
          : [];
      const mergedTakeIdsSet = new Set(takeIds);
      const remainingTakes = [
        ...project.takes,
        ...get().takes.filter((t) => t.id.startsWith('paste-') && !mergedTakeIdsSet.has(t.id)),
      ];
      historyApplying = true;
      try {
        for (const take of takeCandidates) {
          const id = take.id;
          const track = get().tracks.find(track => track.id === id);
          const refreshedTake = project.takes.find((t: Take) => t.id === id);
          if (!track) continue;
          if (!refreshedTake || refreshedTake.provenance?.mergedInto) get().removeTrack(id);
          else if (refreshedTake) {
            const shift = placements.find(item => item.takeId === id)!.shift;
            const pendingClips = clips(refreshedTake, nextDuration).map(clip => ({ ...clip, origin: clip.startTime, startTime: clip.startTime + shift }));
            dawEngine.disposeTrack(id);
            set(current => ({ tracks: current.tracks.map(item => item.id === id ? { ...item, clips: pendingClips } : item) }));
            for (const clip of pendingClips) await dawEngine.loadClip(id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
        for (const lane of laneTracksToMerge) {
          get().toggleTrackMounted(lane.id, false);
          get().resetTrackSculpt(lane.id);
        }
        const mergedLaneIds = new Set(laneTracksToMerge.map((lane) => lane.id));
        set(current => {
          const nextSectionEdits = coversWholeMaster
            ? []
            : trimSectionEditsForRange(current.sectionEdits, region.start, region.end, nextDuration);
          return {
            takes: remainingTakes,
            commits: project.commits,
            duration: nextDuration,
            originalMasterUrl: nextMasterUrl || current.originalMasterUrl,
            sectionEdits: nextSectionEdits,
            sectionGain: 0,
            sectionLow: 0,
            sectionMid: 0,
            sectionHigh: 0,
            past: serverUndoPast,
            future: [],
            tracks: current.tracks.map(track =>
              track.id === 'master' && nextMasterUrl
                ? {
                  ...track,
                  activeTakeId: result.take.id,
                  activeVersionTakeId: null,
                  originalUrl: nextMasterUrl,
                  volume: 1.0,
                  pan: 0,
                  muted: false,
                  solo: false,
                  mixer: resetMixer,
                  fx: resetFx,
                  sculpt: undefined,
                  clips: [
                    {
                      id: 'clip-master',
                      name: 'Master Output',
                      url: nextMasterUrl,
                      startTime: 0,
                      offset: 0,
                      duration: nextDuration,
                    },
                  ],
                }
                : mergedLaneIds.has(track.id) && track.type === 'stem' && track.activeVersionId
                  ? { ...track, activeVersionId: undefined, activeVersionTakeId: null }
                  : track
            ),
            originals: subtractInterval(current.originals, region),
            selectedTrackId: 'master',
            isPlaying: false,
          };
        });
        dawEngine.syncSectionEdits(get().sectionEdits);
        dawEngine.updateTrackFx('master', resetFx);
        dawEngine.updateTrackMixer('master', resetMixer);
        const updatedMaster = get().tracks.find(track => track.id === 'master');
        if (updatedMaster) {
          dawEngine.syncTrackClips(updatedMaster);
          dawEngine.applyTrackSculpt('master');
        }
        dawEngine.syncOriginals();
        get().syncStems(project.stems);
      } finally {
        historyApplying = false;
      }
      const refreshTasks = Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
        ? result.stemRefreshTasks
        : project.stemRefreshTasks;
      if (Array.isArray(refreshTasks) && refreshTasks.length > 0) {
        get().watchStemRefreshTasks(songId, refreshTasks);
      }
      if (nextMasterUrl) {
        void extractPeaksFromUrl(nextMasterUrl, 256, 'high').catch(() => {});
        await dawEngine.loadClip('master', 'clip-master', nextMasterUrl, 0, 0, nextDuration).catch(() => {});
      }
      toast.success('Section merged');
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Could not merge the section'); }
    finally { if (get().songId === songId) set({ pendingTake: null }); }
  },

  toggleTake: async (takeId) => {
    const initial = get();
    const take = initial.takes.find(item => item.id === takeId);
    if (!take) return;
    if (isLayerTake(take)) {
      const tName = layerTrackName(take) ?? 'other';
      const lane = initial.tracks.find(
        track => track.id !== 'master' && (track.layerName === tName || track.name.toLowerCase().replace(/\s+/g, '_') === tName)
      );
      if (lane) await get().selectLaneVersion(lane.id, take.id);
      return;
    }
    if (isFullSongRemixTake(take)) {
      await get().selectMasterVersion(take.id);
      return;
    }
    const mounted = initial.tracks.find(track => track.id === takeId && track.activeTakeId === takeId);
    if (initial.selectedTrackId === takeId) dawEngine.stopAuditionTake();
    if (mounted) {
      get().removeTrack(mounted.id);
      if (initial.selectedTrackId === takeId) {
        set({ selectedTrackId: 'master' });
      }
      return;
    }
    const lane = !isMasterTargetTake(take) && take.stem_id
      ? initial.tracks.find(track => track.id === take.stem_id || track.stemId === take.stem_id)
      : initial.tracks.find(track => track.id === 'master');
    if (lane && isBase(take, initial.tracks, initial.takes)) {
      get().updateTrackMixer(lane.id, { muted: !lane.muted, solo: false });
      return;
    }
    const { tracks, duration, originals } = get();
    const range = preview(take);
    const clip: DAWClip = {
      id: `clip-${take.id}`, name: `Take #${take.take_number}`, url: take.url,
      startTime: range.timelineStart, offset: range.start,
      duration: range.end === undefined ? take.provenance?.outputDuration ?? duration : range.end - range.start,
    };
    const track: DAWTrack = {
      id: take.id, activeTakeId: take.id, name: clip.name, type: 'sample',
      color: lane?.color ?? '#00ffff', volume: 1, pan: 0, muted: false, solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: JSON.parse(JSON.stringify(DEFAULT_FX)), clips: clips(take, duration),
    };
    const firstClip = track.clips[0];
    const isReplacement = isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task);
    const nextOriginals = isReplacement
      ? [
        ...originals,
        ...track.clips.map(part => ({ start: part.startTime, end: part.startTime + part.duration })),
      ]
      : originals;
    set({
      tracks: [...tracks, track],
      originals: nextOriginals,
      selectedTrackId: 'master',
      selection: firstClip ? { start: firstClip.startTime, end: firstClip.startTime + firstClip.duration } : interval(take, duration),
    });
    if (isReplacement) dawEngine.syncOriginals();
    try {
      for (const part of track.clips) await dawEngine.loadClip(track.id, part.id, part.url, part.startTime, part.offset, part.duration);
    } catch (error) {
      if (get().tracks.includes(track)) get().removeTrack(track.id);
      toast.error(error instanceof Error ? error.message : 'Could not load take');
    }
  },

  activateTake: async (takeId, action = 'base', fromHistory = false) => {
    const target = get().takes.find(take => take.id === takeId);
    if (!target) return;
    if (action === 'merge' && !isLayerTake(target) && !isFullSongRemixTake(target) && isMasterTargetTake(target)) {
      return get().mergeTakes([takeId]);
    }
    if ((action === 'base' && isBase(target, get().tracks, get().takes)) || get().pendingTake) return;
    const songId = get().songId;
    const prevMasterTakeId = getActiveMasterTakeId(get());
    const preSwitchSnap = captureHistorySnapshot(get());
    set({ pendingTake: takeId });
    try {
      const response = await api.fetch('/api/editing/activate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songId, stemId: target.stem_id ?? undefined, takeId, action }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to select version');
      const history = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
      if (!history.ok) throw new Error('Version saved, but the arrangement could not be refreshed');
      const project = await history.json();
      if (get().songId !== songId) return;
      const nextMasterBase = project.takes.find((t: Take) => isMasterTargetTake(t) && t.is_active);
      let loadedMasterUrl: string | null = null;
      let loadedMasterDuration = get().duration;
      let explicitDuration: number | null = null;
      historyApplying = true;
      try {
        if ((isMasterTargetTake(result.take) || result.take?.task === 'text2music') && nextMasterBase) {
          explicitDuration =
            result.take?.provenance?.outputDuration ??
            nextMasterBase.provenance?.outputDuration ??
            null;
          const cachedDur = readPeaks(nextMasterBase.url, 256)?.duration;
          const masterDuration = explicitDuration ?? (cachedDur && cachedDur > 0 ? cachedDur : get().duration);
          loadedMasterUrl = nextMasterBase.url;
          loadedMasterDuration = masterDuration;
          const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
          const resetFx: DSPFxConfig = JSON.parse(JSON.stringify(DEFAULT_FX));
          set(current => ({
            duration: masterDuration,
            originalMasterUrl: nextMasterBase.url || current.originalMasterUrl,
            sectionEdits: [],
            originals: [],
            sectionGain: 0,
            sectionLow: 0,
            sectionMid: 0,
            sectionHigh: 0,
            ...(!fromHistory && prevMasterTakeId && prevMasterTakeId !== nextMasterBase.id
              ? {
                  past: [...current.past.slice(-(MAX_HISTORY - 1)), { ...preSwitchSnap, serverMasterTakeId: prevMasterTakeId }],
                  future: [],
                }
              : {}),
            tracks: current.tracks.map(track =>
              track.id === 'master'
                ? {
                  ...track,
                  activeTakeId: nextMasterBase.id,
                  activeVersionTakeId: null,
                  originalUrl: nextMasterBase.url,
                  volume: 1.0,
                  pan: 0,
                  muted: false,
                  solo: false,
                  mixer: resetMixer,
                  fx: resetFx,
                  sculpt: undefined,
                  clips: [
                    {
                      id: 'clip-master',
                      name: 'Master Output',
                      url: nextMasterBase.url,
                      startTime: 0,
                      offset: 0,
                      duration: masterDuration,
                    },
                  ],
                }
                : track
            ),
          }));
          dawEngine.syncSectionEdits([]);
          dawEngine.updateTrackFx('master', resetFx);
          dawEngine.updateTrackMixer('master', resetMixer);
          const updatedMaster = get().tracks.find(track => track.id === 'master');
          if (updatedMaster) {
            dawEngine.syncTrackClips(updatedMaster);
            dawEngine.applyTrackSculpt('master');
          }
          dawEngine.syncOriginals();
        }
        set({ takes: project.takes, commits: project.commits, selectedTrackId: 'master', isPlaying: false });
        dawEngine.stopAuditionTake();
        if (get().tracks.some(track => track.id === target.id && track.activeTakeId === target.id)) get().removeTrack(target.id);
        get().syncStems(project.stems);
      } finally {
        historyApplying = false;
      }
      const refreshTasks = Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
        ? result.stemRefreshTasks
        : project.stemRefreshTasks;
      if (Array.isArray(refreshTasks) && refreshTasks.length > 0) {
        get().watchStemRefreshTasks(songId, refreshTasks);
      }
      if (loadedMasterUrl) {
        void extractPeaksFromUrl(loadedMasterUrl, 256, 'high').catch(() => {});
        await dawEngine.loadClip('master', 'clip-master', loadedMasterUrl, 0, 0, loadedMasterDuration).catch(() => {});
        if (explicitDuration == null && get().songId === songId) {
          const decoded = dawEngine.getClipAudioBuffer('master', 'clip-master');
          if (decoded && decoded.duration > 0 && Math.abs(decoded.duration - get().duration) > 0.15) {
            const exactDur = decoded.duration;
            historyApplying = true;
            try {
              set((cur) => ({
                duration: exactDur,
                tracks: cur.tracks.map((tr) =>
                  tr.id === 'master'
                    ? {
                        ...tr,
                        clips: tr.clips.map((c, idx) => (idx === 0 ? { ...c, duration: exactDur } : c)),
                      }
                    : tr
                ),
              }));
              const m = get().tracks.find((tr) => tr.id === 'master');
              if (m) dawEngine.syncTrackClips(m);
            } finally {
              historyApplying = false;
            }
          }
        }
      }
      if (!fromHistory) {
        toast.success(action === 'merge' ? 'Merged into track' : 'Base selected');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to select version');
    } finally { if (get().songId === songId) set({ pendingTake: null }); }
  },

  deleteTake: async (takeId) => {
    const target = get().takes.find(take => take.id === takeId);
    if (!target || get().pendingTake) return;
    if (target.is_active) { toast.error('Select another base before deleting this version'); return; }
    if (target.id.startsWith('paste-')) {
      get().pushHistory();
      if (get().selectedTrackId === takeId) dawEngine.stopAuditionTake();
      dawEngine.disposeTrack(takeId);
      set(state => ({
        takes: state.takes.filter(take => take.id !== takeId),
        tracks: state.tracks.filter(track => track.id !== takeId),
        selectedTrackId: state.selectedTrackId === takeId ? 'master' : state.selectedTrackId,
        selection: null,
      }));
      return;
    }
    const songId = get().songId;
    set({ pendingTake: takeId });
    try {
      const response = await api.fetch(`/api/editing/takes/${encodeURIComponent(takeId)}`, { method: 'DELETE' });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to discard segment');
      if (get().songId !== songId) return;
      if (get().selectedTrackId === takeId) dawEngine.stopAuditionTake();
      if (get().tracks.some(track => track.id === takeId && track.activeTakeId === takeId)) get().removeTrack(takeId);
      set(state => ({ takes: state.takes.filter(take => take.id !== takeId), selectedTrackId: state.selectedTrackId === takeId ? 'master' : state.selectedTrackId }));
      get().syncLayerTracks();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to discard segment');
    } finally { if (get().songId === songId) set({ pendingTake: null }); }
  },

  setCommits: (commits) => set({ commits }),
  restoreSession: (commits, interactive = false) => {
    const snapshot = commits.find(commit => Array.isArray(commit.timeline_snapshot?.tracks))?.timeline_snapshot;
    if (!snapshot) return;
    if (interactive) {
      get().pushHistory();
    }
    const saved = retained(snapshot.tracks as DAWTrack[], get().takes);
    const current = get().tracks;
    const merged = current.map(track => {
      const restored = saved.find(item => item.id === track.id);
      if (!restored) return track;
      const validRestoredClips =
        interactive && Array.isArray(restored.clips) && restored.clips.length > 0
          ? restored.clips
          : track.clips;
      return { ...restored, clips: validRestoredClips };
    });
    merged.push(...saved.filter(track => !current.some(item => item.id === track.id)));
    const tracks = consolidateCanonicalTracks(merged, true);
    const nextBpm = typeof snapshot.bpm === 'number' && snapshot.bpm > 0 ? snapshot.bpm : get().bpm;
    const rawSectionEdits = Array.isArray((snapshot as any).sectionEdits) ? (snapshot as any).sectionEdits : [];
    const restoredSectionEdits: SectionEditRegion[] = rawSectionEdits
      .filter((item: any) => item && item.region && typeof item.region.start === 'number' && typeof item.region.end === 'number' && item.region.end > item.region.start + 0.01)
      .map((item: any) => {
        sectionEditSeq += 1;
        return {
          id: typeof item.id === 'string' && item.id ? item.id : `sec-${Date.now().toString(36)}-${sectionEditSeq}`,
          region: { start: item.region.start, end: item.region.end },
          volume: typeof item.volume === 'number' ? item.volume : 1.0,
          pan: typeof item.pan === 'number' ? item.pan : 0,
          fx: item.fx ? structuredClone(item.fx) : JSON.parse(JSON.stringify(DEFAULT_FX)),
          ...(item.sculpt ? { sculpt: structuredClone(item.sculpt) } : {}),
        };
      });
    set({
      tracks,
      originals: Array.isArray(snapshot.originals) ? snapshot.originals as { start: number; end: number }[] : [],
      bpm: nextBpm,
      sectionEdits: restoredSectionEdits,
    });
    dawEngine.syncAllTracks(tracks, nextBpm);
    dawEngine.syncSectionEdits(restoredSectionEdits);
    dawEngine.applyTrackSculpt('master');
  },
  resetDaw: () => {
    historySkipNextPassive = false;
    lastPassivePushAt = 0;
    dawEngine.resetProject();
    set({
      songId: '',
      songTitle: '',
      tracks: [],
      selectedTrackId: 'master',
      activeView: 'timeline',
      isPlaying: false,
      playhead: 0,
      duration: 60,
      bpm: 128,
      bpmSource: 'unknown',
      loop: false,
      loopStart: 0,
      loopEnd: 30,
      selection: null,
      sectionEdits: [],
      sectionGain: 0,
      sectionLow: 0,
      sectionMid: 0,
      sectionHigh: 0,
      originalMasterUrl: null,
      originals: [],
      operations: [],
      auditionId: null,
      legoContextTrackIds: [],
      takes: [],
      commits: [],
      past: [],
      future: [],
      clipboard: null,
      anchor: null,
      pendingTake: null,
      pendingModalTrackId: null,
      pendingModalTool: null,
      sequencerSteps: {},
    });
  },
}));

bus.onRemoteLogout(() => {
  useDawStore.getState().resetDaw();
});

bus.onRemoteAccountSwitch(() => {
  useDawStore.getState().resetDaw();
});
