import { api, watch } from './api';
import { bus } from './bus';
import { onUserCachePurge, readProject, writeProject } from './cache';
import { useDawStore } from './daw/store';
import type { Song } from './schema';

export const MAX_ASSETS = 6;

export type Stage =
  | 'idle'
  | 'concepts'
  | 'planning'
  | 'review'
  | 'rendering'
  | 'assembling'
  | 'ready'
  | 'saved'
  | 'error';

export type SketchMode = 'none' | 'half' | 'all' | 'section' | 'shots';

export type Quality = '544p' | '720p' | '1080p';
export type Resolution = Quality | '4k';
export type Master = 'none' | '1080p' | '4k';
export type EditKind = 'restyle' | 'retake' | 'day_to_night' | 'clean_plate' | 'refine';
export type Continuity = 'continue' | 'cut';
export type Track = 'vocals' | 'drums' | 'bass' | 'other' | 'guitar' | 'piano' | 'instrumental' | 'mix' | 'none';
export type Mode = 'image' | 'refs' | 'text';
export type Transition = 'cut' | 'flash' | 'whip' | 'punch' | 'dissolve' | 'fade';
export type Accent = 'none' | 'pulse' | 'ramp' | 'strobe';
export type Status = 'draft' | 'queued' | 'rendering' | 'checking' | 'ready' | 'failed';

export interface Beat {
  index: number;
  bar: number;
  beatInBar: number;
  t: number;
  strength: number;
}

export interface Bar {
  index: number;
  startSec: number;
  endSec: number;
  energy: number;
  centroidHz: number;
  bandwidthHz: number;
  flatness: number;
  chroma: number[];
}

export interface Hit {
  t: number;
  strength: number;
}

export interface Lyric {
  text: string;
  startSec: number;
  endSec: number;
  words?: Array<{ text: string; start: number; end: number }>;
}

export interface Vocal {
  text: string;
  songStartMs: number;
  songEndMs: number;
  localStartMs: number;
  localEndMs: number;
  startFrame: number;
  endFrame: number;
}

export interface Cue {
  tag: string;
  t: number;
  bar: number;
}

export interface Structure {
  id: string;
  label: string;
  tags: string[];
  cues: Cue[];
  startSec: number;
  endSec: number;
  startBar: number;
  endBar: number;
  energy: number;
  lyrics: Lyric[];
}

export interface Score {
  songId: string;
  title: string;
  prompt: string;
  genres: string[];
  mood: string[];
  production: string[];
  vocal: string[];
  bpm: number;
  pulseBpm: number;
  meter: number;
  keyScale: string;
  vocalLanguage: string;
  durationSec: number;
  beats: Beat[];
  bars: Bar[];
  hits: Hit[];
  segments: number[];
  sections: Structure[];
  tags: string[];
  vocalStemUrl?: string | null;
  stems?: Record<string, string>;
  synthetic?: boolean;
}

export interface BBox {
  id: string;
  from?: string;
  bbox?: [number, number, number, number];
  src_bbox?: [number, number, number, number] | null;
  tgt_bbox?: [number, number, number, number] | null;
  desc?: string;
}

export interface Asset {
  id: string;
  label: string;
  role: 'character' | 'world' | 'style' | 'prop';
  url: string;
  key: string;
  prompt?: string;
  source: 'generated' | 'uploaded';
  userProvided?: boolean;
}

export interface Frame {
  url: string;
  key: string;
  prompt: string;
  source: 'generated' | 'uploaded';
  assetIds?: string[];
  promptHash?: string;
  bboxes?: BBox[];
}

export interface Review {
  passed: boolean;
  frozen: boolean;
  motionMean: number;
  motionPeakSec: number;
  durationSec: number;
  hasMotion?: number;
  followsDirection?: number;
  matchesReferences?: number;
  artifactFree?: number;
  anatomyIntact?: number;
  physicsPlausible?: number;
  energyFit?: number;
  lipSyncScore?: number;
  alignedTrimSec?: number;
  syncOffsetMs?: number;
  score?: number;
  notes?: string;
  gateBStatus?: 'ok' | 'skipped' | 'error';
  gateBError?: string;
}

export interface Take {
  id: string;
  url: string;
  key: string;
  resolution: Resolution;
  seed?: number;
  trimInSec?: number;
  syncOffsetMs?: number;
  motionPeakSec?: number;
  durationSec?: number;
  qa?: Review | null;
  createdAt: number;
}

export interface Grade {
  brightness: number;
  contrast: number;
  saturation: number;
}

export interface Cut {
  shotId: string;
  trimInSec: number;
  speedFactor: number;
  transition: Transition;
  transitionFrames: number;
  accent: Accent;
  grade?: Grade;
  note?: string;
}

export interface Edl {
  rev: number;
  createdAt: number;
  summary: string;
  cuts: Cut[];
}

export type JobType = 'concepts' | 'plan' | 'sketch' | 'frame' | 'render' | 'edit' | 'assemble' | 'upscale';

export interface Job {
  id: string;
  type: JobType;
  status: 'running' | 'done' | 'cancelled' | 'error';
  label: string;
  detail?: string;
  targetIds?: string[];
  startedAt: number;
  updatedAt: number;
}

export interface Shot {
  id: string;
  sectionId: string;
  index: number;
  startSec: number;
  endSec: number;
  startFrameIdx: number;
  endFrameIdx: number;
  renderSec: number;
  primaryHitSec: number | null;
  prompt: string;
  camera: string;
  motion: string;
  vocals?: Vocal[];
  lipSync?: boolean;
  vocalCue?: string;
  continuity?: Continuity;
  chainedFromPrev?: boolean;
  audioTrack?: Track;
  mode: Mode;
  transition: Transition;
  accent: Accent;
  startFramePrompt?: string;
  startFrameBboxes?: BBox[];
  endFramePrompt?: string;
  endFrameBboxes?: BBox[];
  startFrame?: Frame | null;
  endFrame?: Frame | null;
  assetIds: string[];
  status: Status;
  resolution: Resolution;
  clipUrl?: string | null;
  clipKey?: string | null;
  seed?: number;
  editTurns: number;
  trimInSec?: number;
  syncOffsetMs?: number;
  syncNudgeMs?: number;
  motionPeakSec?: number;
  qa?: Review | null;
  error?: string | null;
  approved?: boolean;
  takes?: Take[];
  activeTakeId?: string;
}

export interface Section {
  id: string;
  label: string;
  tags: string[];
  startSec: number;
  endSec: number;
  energy: number;
  location?: string;
  notes: string;
  shots: Shot[];
}

export interface Bible {
  concept: string;
  look: string;
  palette: string;
  lens: string;
  lighting: string;
  motif: string;
  assets: Asset[];
}

export interface Message {
  id: string;
  role: 'user' | 'director';
  text: string;
  createdAt: number;
}

export interface Plan {
  bible: Bible;
  sections: Section[];
}

export interface Concept {
  id: string;
  title: string;
  tagline: string;
  bible: Omit<Bible, 'assets'>;
  sectionArcs: Array<{ sectionId: string; arc: string; location?: string }>;
  assets: Asset[];
  plannedRefs?: Array<{ label: string; role: Asset['role']; prompt: string }>;
  useExistingAssetIds?: string[];
  openingPrompt: string;
  openingBboxes?: BBox[];
  openingFrame: Frame | null;
}

export interface Board {
  options: Concept[];
  selectedId?: string;
  approvedId?: string;
  editsUsed: number;
  maxFreeEdits: number;
  messages: Message[];
}

export interface Wip {
  songId: string;
  rev: number;
  stage: Stage;
  quality: Quality;
  updatedAt: number;
  concepts?: Board | null;
  sketchPromptPending?: boolean;
  plan: Plan | null;
  messages: Message[];
  previewUrl?: string | null;
  previewKey?: string | null;
  previewRev: number;
  masterResolution?: Resolution | null;
  durationSec?: number;
  edl?: Edl | null;
  assemblyStale?: boolean;
  jobs: Job[];
  error?: string | null;
}

export class PaymentRequiredError extends Error {
  constructor(message = 'Payment required') {
    super(message);
    this.name = 'PaymentRequiredError';
  }
}

export const VIDEO_COSTS = {
  conceptsAll: 5,
  conceptsSingle: 2,
  storyboard: 2,
  sketchUnit: 0.5,
  renderPerMin: 50,
  assemble: 5,
  upscale: 5,
  assembleUpscale: 10,
} as const;

export function formatCr(cr: number): string {
  if (!Number.isFinite(cr) || cr <= 0) return '0 CR';
  const rounded = Math.round(cr * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '');
  return `${text} CR`;
}

export function estimateDurationCr(durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  const durationMs = Math.max(1, Math.ceil(durationSec * 1000));
  const atomics = Math.floor((500_000 * durationMs + 59_999) / 60_000);
  return atomics / 10_000;
}

export function estimateShotsCr(shots: Shot[]): number {
  const totalSec = shots.reduce((sum, sh) => sum + Math.max(0.4, sh.endSec - sh.startSec), 0);
  return estimateDurationCr(totalSec);
}

export function resolveFramePrompt(shot: Pick<Shot, 'prompt' | 'startFramePrompt' | 'endFramePrompt'>, target: 'start' | 'end'): string {
  if (target === 'end') {
    return (shot.endFramePrompt || shot.prompt || '').trim();
  }
  return (shot.startFramePrompt || shot.prompt || '').trim();
}

function partitionSketchChunks(shots: Shot[]): Shot[][] {
  const chunks: Shot[][] = [];
  let cur: Shot[] = [];
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i];
    const hasExplicitFrame = sh.mode !== 'text' && Boolean(sh.startFrame?.url);
    const isIndependent = i > 0 && (sh.continuity === 'cut' || hasExplicitFrame || sh.mode === 'text');
    const hitHardCap = cur.length >= 10 && shots.length - i >= 2;
    if (cur.length > 0 && (isIndependent || hitHardCap)) {
      chunks.push(cur);
      cur = [];
    }
    cur.push(sh);
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export function selectSketchTargetIds(
  plan: Plan | null,
  opts: { mode?: SketchMode; sectionId?: string; shotIds?: string[]; onlyUnsketched?: boolean } = {}
): string[] {
  if (!plan) return [];
  const mode: SketchMode =
    opts.mode ??
    (opts.shotIds?.length ? 'shots' : opts.sectionId ? 'section' : 'all');
  if (mode === 'none') return [];

  const onlyUnsketched = opts.onlyUnsketched !== false;
  const filterEligible = (list: Shot[]) =>
    onlyUnsketched ? list.filter((sh) => !sh.startFrame?.url) : list;
  const all = plan.sections.flatMap((sec) => sec.shots);

  if (mode === 'shots') {
    const wanted = new Set(opts.shotIds ?? []);
    return filterEligible(all.filter((sh) => wanted.has(sh.id))).map((sh) => sh.id);
  }

  if (mode === 'section') {
    const pool = opts.sectionId
      ? plan.sections.find((sec) => sec.id === opts.sectionId)?.shots ?? []
      : [];
    return filterEligible(pool).map((sh) => sh.id);
  }

  const candidates = filterEligible(all);
  if (mode === 'all' || candidates.length <= 1) {
    return candidates.map((sh) => sh.id);
  }

  const targetCount = Math.ceil(candidates.length / 2);
  const candidateIds = new Set(candidates.map((sh) => sh.id));
  const picked = new Set<string>();
  const ordered: string[] = [];

  const add = (sh: Shot | undefined) => {
    if (!sh || ordered.length >= targetCount) return;
    if (!candidateIds.has(sh.id) || picked.has(sh.id)) return;
    picked.add(sh.id);
    ordered.push(sh.id);
  };

  for (const sec of plan.sections) {
    for (const chunk of partitionSketchChunks(sec.shots)) {
      add(chunk[0]);
    }
  }
  for (const sh of candidates) {
    if (sh.continuity === 'cut') add(sh);
  }
  if (ordered.length < targetCount) {
    const remaining = candidates.filter((sh) => !picked.has(sh.id));
    const need = targetCount - ordered.length;
    for (let i = 0; i < need && i < remaining.length; i++) {
      const idx = Math.floor((i * remaining.length) / need);
      add(remaining[idx]);
    }
    for (const sh of remaining) {
      if (ordered.length >= targetCount) break;
      add(sh);
    }
  }
  return ordered;
}

export function estimateSketchChoice(plan: Plan | null): {
  unsketchedCount: number;
  halfCount: number;
  allCr: number;
  halfCr: number;
} {
  if (!plan) return { unsketchedCount: 0, halfCount: 0, allCr: 0, halfCr: 0 };
  const unsketchedCount = plan.sections.reduce(
    (sum, sec) => sum + sec.shots.filter((sh) => !sh.startFrame?.url).length,
    0
  );
  const halfCount = Math.ceil(unsketchedCount / 2);
  return {
    unsketchedCount,
    halfCount,
    allCr: unsketchedCount * VIDEO_COSTS.sketchUnit,
    halfCr: halfCount * VIDEO_COSTS.sketchUnit,
  };
}

export interface Bundle {
  song: Song;
  score: Score;
  wip: Wip;
}

export interface Event {
  type: 'step' | 'thought' | 'section' | 'sketch' | 'status' | 'shot' | 'edl' | 'wip' | 'payment' | 'done' | 'cancelled' | 'error' | 'ping';
  jobId?: string;
  stepId?: string;
  label?: string;
  detail?: string;
  text?: string;
  sectionId?: string;
  shotId?: string;
  url?: string;
  video?: string;
  doneCount?: number;
  totalCount?: number;
  completed?: number;
  failed?: number;
  message?: string;
  status?: Status | 'running' | 'done' | 'error' | 'settled' | 'aborted';
  finalAmountWei?: string;
  txHash?: string;
  budget?: {
    limitWei?: string;
    usedWei?: string;
    lockedWei?: string;
    remainingWei?: string;
  };
  summary?: string;
  edl?: Edl;
  wip?: Wip;
}

async function readJson<T>(res: Response, fallback: string): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (res.status === 402) {
    throw new PaymentRequiredError(typeof data?.error === 'string' && data.error ? data.error : 'Payment required');
  }
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : fallback);
  }
  return data as T;
}

async function readNdjson(
  res: Response,
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  if (res.status === 402) {
    const data = await res.json().catch(() => ({}));
    throw new PaymentRequiredError(typeof data?.error === 'string' && data.error ? data.error : 'Payment required');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'Request failed');
  }
  if (!res.body) throw new Error('Stream unavailable');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done || signal?.aborted) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (signal?.aborted) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Event;
          if (parsed.type === 'ping') continue;
          if (parsed.type === 'payment' && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('rawchunks:session-payment', { detail: parsed }));
          }
          onEvent(parsed);
        } catch {
          // Skip malformed chunk
        }
      }
    }
    const tail = buf.trim();
    if (tail && !signal?.aborted) {
      try {
        const parsed = JSON.parse(tail) as Event;
        if (parsed.type === 'payment' && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('rawchunks:session-payment', { detail: parsed }));
        }
        if (parsed.type !== 'ping') onEvent(parsed);
      } catch {
        // ignore
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

const VIDEO_BUNDLE_CACHE_PREFIX = 'video-bundle:';
const inMemoryBundles = new Map<string, { score: Score; wip: Wip }>();
const inFlightStemIsolation = new Map<string, Promise<any>>();

export function applySketchEventToWip(wip: Wip | null, shotId: string, url: string): Wip | null {
  if (!wip?.plan || !shotId || !url) return wip;
  let changed = false;
  const sections = wip.plan.sections.map((sec) => {
    let secChanged = false;
    const shots = sec.shots.map((sh) => {
      if (sh.id !== shotId || sh.startFrame?.url === url) return sh;
      secChanged = true;
      return {
        ...sh,
        startFrame: {
          ...(sh.startFrame ?? {
            key: '',
            prompt: sh.startFramePrompt || sh.prompt || '',
            source: 'generated' as const,
          }),
          url,
        },
      };
    });
    if (!secChanged) return sec;
    changed = true;
    return { ...sec, shots };
  });
  if (!changed) return wip;
  return {
    ...wip,
    plan: {
      ...wip.plan,
      sections,
    },
  };
}

export function mergeMonotonicWip(
  prev: Wip | null,
  incoming: Wip,
  opts?: { forceReset?: boolean }
): Wip {
  if (opts?.forceReset || !prev || prev.songId !== incoming.songId) {
    return incoming;
  }

  const prevRev = Number.isFinite(prev.rev) ? prev.rev : 0;
  const nextRev = Number.isFinite(incoming.rev) ? incoming.rev : 0;

  if (nextRev === 0 && prevRev > 0) return prev;
  if (nextRev < prevRev) return prev;

  if (!prev.plan || !incoming.plan) return incoming;

  const prevShots = new Map<string, Shot>();
  for (const sec of prev.plan.sections ?? []) {
    for (const sh of sec?.shots ?? []) {
      if (sh?.id) prevShots.set(sh.id, sh);
    }
  }
  if (prevShots.size === 0) return incoming;

  const sameRev = nextRev === prevRev;
  let planChanged = false;
  const sections = (incoming.plan.sections ?? []).map((sec) => {
    let secChanged = false;
    const shots = (sec?.shots ?? []).map((sh) => {
      const old = prevShots.get(sh.id);
      if (!old) return sh;

      let nextShot = sh;
      const preserveStart =
        !sh.startFrame?.url &&
        Boolean(old.startFrame?.url) &&
        (sameRev || sh.startFrame === undefined || old.startFrame?.key === '');
      const preserveEnd = !sh.endFrame?.url && Boolean(old.endFrame?.url) && (sameRev || sh.endFrame === undefined);

      let mergedTakes = sh.takes;
      let takesChanged = false;
      if (sameRev) {
        const oldTakes = Array.isArray(old.takes) ? old.takes : [];
        const incTakes = Array.isArray(sh.takes) ? sh.takes : [];
        if (oldTakes.length > 0) {
          const byId = new Map<string, Take>();
          for (const tk of oldTakes) {
            if (tk?.id) byId.set(tk.id, tk);
          }
          for (const tk of incTakes) {
            if (tk?.id) byId.set(tk.id, tk);
          }
          if (byId.size > incTakes.length) {
            mergedTakes = Array.from(byId.values()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
            takesChanged = true;
          }
        }
      }

      const preserveClip = sameRev && !sh.clipUrl && Boolean(old.clipUrl);
      const preserveActiveTake =
        sameRev && !sh.activeTakeId && Boolean(old.activeTakeId) && (takesChanged || preserveClip);

      if (preserveStart || preserveEnd || takesChanged || preserveClip || preserveActiveTake) {
        secChanged = true;
        nextShot = {
          ...sh,
          ...(preserveStart ? { startFrame: old.startFrame } : {}),
          ...(preserveEnd ? { endFrame: old.endFrame } : {}),
          ...(takesChanged ? { takes: mergedTakes } : {}),
          ...(preserveClip
            ? {
                clipUrl: old.clipUrl,
                clipKey: old.clipKey,
                resolution: old.resolution,
                qa: sh.qa ?? old.qa,
                status: sh.status === 'draft' ? old.status : sh.status,
              }
            : {}),
          ...(preserveActiveTake ? { activeTakeId: old.activeTakeId } : {}),
        };
      }
      return nextShot;
    });
    if (!secChanged) return sec;
    planChanged = true;
    return { ...sec, shots };
  });

  if (!planChanged) return incoming;
  return {
    ...incoming,
    plan: {
      ...incoming.plan,
      sections,
    },
  };
}

export function restoreLocalStage(prev: Wip | null): Wip | null {
  if (!prev) return prev;
  const isBusyStage =
    prev.stage === 'concepts' ||
    prev.stage === 'planning' ||
    prev.stage === 'rendering' ||
    prev.stage === 'assembling';
  const hasStuckShot = Boolean(
    prev.plan?.sections?.some((sec) =>
      sec?.shots?.some(
        (sh) => sh.status === 'queued' || sh.status === 'rendering' || sh.status === 'checking'
      )
    )
  );
  if (!isBusyStage && !hasStuckShot) return prev;

  const plan = prev.plan
    ? {
        ...prev.plan,
        sections: (prev.plan.sections ?? []).map((sec) => ({
          ...sec,
          shots: (sec?.shots ?? []).map((sh) =>
            sh.status === 'queued' || sh.status === 'rendering' || sh.status === 'checking'
              ? { ...sh, status: sh.clipUrl ? ('ready' as const) : ('draft' as const) }
              : sh
          ),
        })),
      }
    : null;
  const hasDirected = Boolean(
    plan && (plan.sections ?? []).some((sec) => (sec?.shots ?? []).some((sh) => Boolean(sh.prompt)))
  );
  const nextStage: Stage = isBusyStage
    ? prev.previewUrl
      ? 'ready'
      : hasDirected
        ? 'review'
        : 'idle'
    : prev.stage;
  return {
    ...prev,
    plan,
    stage: nextStage,
  };
}

export function createClientIdleWip(songId: string, quality: Quality = '720p'): Wip {
  return {
    songId,
    rev: 0,
    stage: 'idle',
    quality,
    updatedAt: 0,
    plan: null,
    messages: [],
    previewUrl: null,
    previewKey: null,
    previewRev: 0,
    masterResolution: null,
    edl: null,
    assemblyStale: false,
    jobs: [],
    error: null,
  };
}

export function buildClientFallbackScore(song: Song): Score {
  const durationSec = Math.max(5, Number(song.duration) > 0 ? Number(song.duration) : 120);
  const bpm = 120;
  const meter = 4;
  const beatPeriod = 60 / bpm;
  const barPeriod = beatPeriod * meter;
  const beats: Beat[] = [];
  const bars: Bar[] = [];
  let beatIdx = 0;
  for (let t = 0; t < durationSec; t += beatPeriod) {
    const bar = Math.floor(beatIdx / meter);
    const beatInBar = beatIdx % meter;
    beats.push({
      index: beatIdx,
      bar,
      beatInBar,
      t: Math.round(t * 1000) / 1000,
      strength: beatInBar === 0 ? 0.9 : 0.6,
    });
    beatIdx++;
  }
  const barCount = Math.max(1, Math.ceil(durationSec / barPeriod));
  for (let b = 0; b < barCount; b++) {
    const startSec = Math.round(b * barPeriod * 1000) / 1000;
    const endSec = Math.round(Math.min(durationSec, (b + 1) * barPeriod) * 1000) / 1000;
    bars.push({
      index: b,
      startSec,
      endSec,
      energy: 0.65,
      centroidHz: 1500,
      bandwidthHz: 1500,
      flatness: 0.05,
      chroma: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    });
  }
  const sectionCount = durationSec < 45 ? 2 : 4;
  const sections: Structure[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const startSec = Math.round(((durationSec * i) / sectionCount) * 1000) / 1000;
    const endSec = Math.round(((durationSec * (i + 1)) / sectionCount) * 1000) / 1000;
    const startBar = Math.floor(startSec / barPeriod);
    const endBar = Math.max(startBar, Math.ceil(endSec / barPeriod) - 1);
    const label = `Section ${i + 1}`;
    sections.push({
      id: `sec-${String(i + 1).padStart(2, '0')}`,
      label,
      tags: [],
      cues: [],
      startSec,
      endSec,
      startBar,
      endBar,
      energy: 0.65,
      lyrics: [],
    });
  }
  return {
    songId: song.id,
    title: song.title || 'Untitled',
    prompt: '',
    genres: Array.isArray(song.genres) ? song.genres : [],
    mood: Array.isArray(song.mood) ? song.mood : [],
    production: Array.isArray(song.production) ? song.production : [],
    vocal: Array.isArray(song.vocal) ? song.vocal : [],
    bpm,
    pulseBpm: bpm,
    meter,
    keyScale: '',
    vocalLanguage: '',
    durationSec,
    beats,
    bars,
    hits: [],
    segments: [0],
    sections,
    tags: [],
    vocalStemUrl: null,
  };
}

export function readCachedVideoBundle(songId: string): { score: Score; wip: Wip } | null {
  if (!songId) return null;
  const mem = inMemoryBundles.get(songId);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { score?: Score; wip?: Wip };
    const firstBar = parsed?.score?.bars?.[0];
    const hasLibrosaSchema =
      Array.isArray(parsed?.score?.segments) &&
      typeof firstBar?.centroidHz === 'number' &&
      Array.isArray(firstBar?.chroma);
    if (parsed?.score?.songId === songId && parsed?.wip?.songId === songId && hasLibrosaSchema) {
      const entry = { score: parsed.score, wip: parsed.wip };
      inMemoryBundles.set(songId, entry);
      return entry;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

const MAX_LOCALSTORAGE_VIDEO_BUNDLES = 2;

export function clearCachedBundle(songId: string): void {
  if (!songId) return;
  inMemoryBundles.delete(songId);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(`${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`);
  } catch {
    // ignore storage errors
  }
}

export function clearAllVideoBundles(): void {
  inMemoryBundles.clear();
  if (typeof window === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(VIDEO_BUNDLE_CACHE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) window.localStorage.removeItem(k);
  } catch {
    // ignore storage errors
  }
}

onUserCachePurge(clearAllVideoBundles);

export function writeCachedVideoBundle(
  songId: string,
  score: Score | null,
  wip: Wip | null,
  opts?: { force?: boolean }
): void {
  if (!songId || !score || !wip) return;
  const existing = inMemoryBundles.get(songId) ?? readCachedVideoBundle(songId);
  const safeWip = !opts?.force && existing?.wip ? mergeMonotonicWip(existing.wip, wip) : wip;
  const entry = { score, wip: safeWip };
  inMemoryBundles.set(songId, entry);
  if (typeof window === 'undefined') return;
  const targetKey = `${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`;
  try {
    const others: Array<{ key: string; updatedAt: number }> = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || k === targetKey) continue;
      if (k.startsWith(VIDEO_BUNDLE_CACHE_PREFIX)) {
        let updatedAt = 0;
        try {
          const parsed = JSON.parse(window.localStorage.getItem(k) || 'null') as { updatedAt?: number; wip?: { updatedAt?: number } } | null;
          updatedAt = Number(parsed?.updatedAt ?? parsed?.wip?.updatedAt ?? 0) || 0;
        } catch { }
        others.push({ key: k, updatedAt });
      }
    }
    if (others.length >= MAX_LOCALSTORAGE_VIDEO_BUNDLES) {
      others.sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = others.length - MAX_LOCALSTORAGE_VIDEO_BUNDLES + 1;
      for (let i = 0; i < excess; i++) {
        window.localStorage.removeItem(others[i].key);
      }
    }
    window.localStorage.setItem(targetKey, JSON.stringify({ ...entry, updatedAt: Date.now() }));
  } catch {
    // ignore quota errors
  }
}

export function ensureSongStemsInBackground(
  song: Song,
  userAddress?: string,
  onStemsReady?: (stems: any[]) => void,
  signal?: AbortSignal
): Promise<any> {
  const addr = userAddress || song.creator || '';
  const storageAddr = addr || 'public';
  if (!song.id || !song.url || !addr) return Promise.resolve(null);

  const cachedProject = readProject(song.id, storageAddr) ?? (song.creator ? readProject(song.id, song.creator) : null);
  const alreadyHasCachedStems =
    Array.isArray(cachedProject?.stems) &&
    cachedProject.stems.some((s: any) => String(s?.name || '').toLowerCase() !== 'master' && Boolean(s?.url));
  if (alreadyHasCachedStems && cachedProject?.stems) {
    onStemsReady?.(cachedProject.stems);
    return Promise.resolve({ status: 'ready', stems: cachedProject.stems });
  }

  const existing = inFlightStemIsolation.get(song.id);
  if (existing) return existing;

  const syncToDawAndCache = async (stems: any[]) => {
    try {
      if (useDawStore.getState().songId === song.id && Array.isArray(stems) && stems.length > 0) {
        useDawStore.getState().syncStems(stems);
      }
      const histRes = await api.fetch(`/api/editing/history/${encodeURIComponent(song.id)}`, addr ? { userAddress: addr } : {});
      if (histRes.ok) {
        const history = await histRes.json();
        const prev = readProject(song.id, storageAddr);
        writeProject(
          {
            song: prev?.song ?? song,
            stems: Array.isArray(history.stems) && history.stems.length > 0 ? history.stems : stems,
            takes: Array.isArray(history.takes) ? history.takes : prev?.takes ?? [],
            commits: Array.isArray(history.commits) ? history.commits : prev?.commits ?? [],
            ...(prev?.session ? { session: prev.session } : {}),
          },
          storageAddr
        );
      }
    } catch {
      // non-fatal cache sync
    }
    onStemsReady?.(stems);
  };

  const task = (async () => {
    try {
      const res = await api.fetch('/api/editing/isolate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          songId: song.id,
          userAddress: addr,
          stemType: 'all',
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data.status === 'ready') {
        if (Array.isArray(data.stems) && data.stems.length > 0) {
          await syncToDawAndCache(data.stems);
        }
        return data;
      }
      if (data.taskId) {
        const query = new URLSearchParams({
          songId: song.id,
          task: data.task || 'extract',
          userAddress: addr,
        });
        const ctrl = new AbortController();
        if (signal) {
          signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        }
        await watch(
          `/api/editing/events/${encodeURIComponent(data.taskId)}?${query}`,
          ctrl.signal,
          async (ev) => {
            if (!ev || !ev.status) return false;
            if (ev.status === 'error') return true;
            if (ev.status === 'ready') {
              if (Array.isArray(ev.stems) && ev.stems.length > 0) {
                await syncToDawAndCache(ev.stems);
              }
              return true;
            }
            return false;
          },
          { userAddress: addr }
        );
      }
      return data;
    } catch {
      return null;
    } finally {
      inFlightStemIsolation.delete(song.id);
    }
  })();

  inFlightStemIsolation.set(song.id, task);
  return task;
}

export async function loadProject(songId: string): Promise<Bundle> {
  const res = await api.fetch(`/api/video/wip/${encodeURIComponent(songId)}`, { method: 'GET' });
  const bundle = await readJson<Bundle>(res, 'Could not load video project');
  writeCachedVideoBundle(songId, bundle.score, bundle.wip);
  return bundle;
}

export async function runConcepts(
  params: { songId: string; instruction?: string; quality?: Quality },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/concepts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function runConceptsAll(
  params: { songId: string; instruction?: string; quality?: Quality },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/concepts/all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function runConceptSingle(
  params: { songId: string; conceptId: string; instruction: string },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/concepts/single', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function approveConcept(songId: string, conceptId: string): Promise<Wip> {
  const res = await api.fetch('/api/video/concepts/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, conceptId }),
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not approve concept');
  return data.wip;
}

export async function runStoryboard(
  params: { songId: string; instruction?: string; sectionId?: string; shotId?: string; quality?: Quality },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/storyboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function runPlan(
  params: { songId: string; instruction?: string; sectionId?: string; shotId?: string; quality?: Quality },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function updateBible(songId: string, patch: Partial<Omit<Bible, 'assets'>> & { quality?: Quality }): Promise<Wip> {
  const res = await api.fetch('/api/video/bible', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...patch }),
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not update visual style');
  return data.wip;
}

export async function updateShot(
  songId: string,
  shotId: string,
  patch: Partial<
    Pick<
      Shot,
      | 'prompt'
      | 'camera'
      | 'motion'
      | 'lipSync'
      | 'vocalCue'
      | 'continuity'
      | 'audioTrack'
      | 'mode'
      | 'transition'
      | 'accent'
      | 'startFramePrompt'
      | 'endFramePrompt'
      | 'assetIds'
      | 'approved'
      | 'activeTakeId'
      | 'trimInSec'
      | 'syncNudgeMs'
    >
  > & {
    splitAtSec?: number;
    mergeWithNext?: boolean;
    delete?: boolean;
  }
): Promise<Wip> {
  const res = await api.fetch('/api/video/shot', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, shotId, ...patch }),
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not update shot');
  return data.wip;
}

export async function requestFrame(
  songId: string,
  body: {
    target: 'start' | 'end' | 'asset';
    shotId?: string;
    assetId?: string;
    label?: string;
    role?: Asset['role'];
    prompt: string;
    edit?: boolean;
    imageSize?: '1K' | '2K';
    bboxes?: BBox[];
  }
): Promise<Wip> {
  const res = await api.fetch('/api/video/sketch/frame', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...body }),
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not generate frame');
  return data.wip;
}

export async function uploadImage(
  songId: string,
  file: File,
  opts: { target: 'asset' | 'start' | 'end'; shotId?: string; label?: string; role?: Asset['role'] }
): Promise<Wip> {
  const qs = new URLSearchParams({ songId, target: opts.target });
  if (opts.shotId) qs.set('shotId', opts.shotId);
  if (opts.label) qs.set('label', opts.label);
  if (opts.role) qs.set('role', opts.role);

  const form = new FormData();
  form.append('file', file);

  const res = await api.fetch(`/api/video/upload?${qs.toString()}`, {
    method: 'POST',
    body: form,
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not upload image');
  return data.wip;
}

export async function removeAsset(songId: string, assetId: string): Promise<Wip> {
  const res = await api.fetch(
    `/api/video/asset/${encodeURIComponent(songId)}/${encodeURIComponent(assetId)}`,
    { method: 'DELETE' }
  );
  const data = await readJson<{ wip: Wip }>(res, 'Could not remove reference');
  return data.wip;
}

export async function runSketch(
  songId: string,
  params: { mode?: SketchMode; sectionId?: string; shotIds?: string[]; onlyUnsketched?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/sketch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...params }),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function runRender(
  songId: string,
  params: { quality?: Quality; sectionId?: string; shotId?: string; onlyUnrendered?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...params }),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function editClip(
  songId: string,
  shotId: string,
  instruction: string,
  opts?: { quality?: Quality; editKind?: EditKind; startTime?: number; endTime?: number }
): Promise<Wip> {
  const res = await api.fetch('/api/video/edit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      songId,
      shotId,
      instruction,
      quality: opts?.quality,
      editKind: opts?.editKind,
      startTime: opts?.startTime,
      endTime: opts?.endTime,
    }),
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not edit clip');
  return data.wip;
}

export async function runAssemble(
  songId: string,
  params: { useProducer?: boolean; instruction?: string; upscale?: Master; saveAfter?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch('/api/video/assemble', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...params }),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function attachJobStream(
  songId: string,
  onEvent: (ev: Event) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await api.fetch(`/api/video/stream/${encodeURIComponent(songId)}`, {
    method: 'GET',
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function cancelRender(songId: string, jobId?: string): Promise<Wip | null> {
  const res = await api.fetch('/api/video/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(jobId ? { songId, jobId } : { songId }),
  });
  const data = await readJson<{ wip: Wip | null }>(res, 'Could not cancel operation');
  return data.wip;
}

export async function saveVideo(songId: string): Promise<{ video: string; wip: Wip }> {
  const res = await api.fetch('/api/video/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId }),
  });
  return readJson<{ video: string; wip: Wip }>(res, 'Could not save video');
}

export async function discardProject(songId: string): Promise<Wip> {
  const res = await api.fetch(`/api/video/wip/${encodeURIComponent(songId)}`, { method: 'DELETE' });
  const data = await readJson<{ wip: Wip }>(res, 'Could not discard project');
  return data.wip;
}

export async function removeVideo(songId: string): Promise<void> {
  const res = await api.fetch(`/api/video/${encodeURIComponent(songId)}`, { method: 'DELETE' });
  await readJson<{ ok: boolean }>(res, 'Could not remove saved video');
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ds = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${ds}`;
}

export interface TimelineSlot {
  id: string;
  sectionId: string;
  startSec: number;
  endSec: number;
  clipUrl: string | null;
  trimInSec: number;
  syncNudgeMs?: number;
  startFrameUrl: string | null;
  status: Status;
  transition?: Transition;
  chainedFromPrev?: boolean;
  lipSync?: boolean;
}

export interface DeckSource {
  mode: 'master' | 'timeline';
  masterUrl?: string | null;
  timeline: TimelineSlot[];
  lockedShotId?: string | null;
}

export interface DeckVisualState {
  activeShotId: string | null;
  activeSectionId: string | null;
  hasVideo: boolean;
}

/**
 * Isolated workstation double-buffered audio/video timeline synchronizer.
 * Completely independent of global player `store.ts` queue-append & 0.38s auto-crossfade.
 * Supports both single assembled master MP4 playback and live progressive multi-shot
 * playback across ready clips while remaining shots render in the background.
 */
export class Deck {
  private audio: HTMLAudioElement;
  private slots: [HTMLVideoElement | null, HTMLVideoElement | null] = [null, null];
  private activeSlot: 0 | 1 = 0;
  private slotUrl: [string | null, string | null] = [null, null];
  private slotCleanups: [(() => void) | null, (() => void) | null] = [null, null];
  private source: DeckSource = { mode: 'timeline', masterUrl: null, timeline: [], lockedShotId: null };
  private loop = false;
  private rafId: number | null = null;
  private onTick: (timeSec: number, playing: boolean) => void;
  private onVisual?: (state: DeckVisualState) => void;
  private lastVisual: DeckVisualState = { activeShotId: null, activeSectionId: null, hasVideo: false };
  private disposed = false;

  constructor(
    audioUrl: string,
    onTick: (timeSec: number, playing: boolean) => void,
    onVisual?: (state: DeckVisualState) => void
  ) {
    this.onTick = onTick;
    this.onVisual = onVisual;
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';
    this.audio.src = audioUrl;

    this.audio.addEventListener('ended', () => {
      if (this.loop) {
        const locked = this.getLockedShot();
        this.seek(locked ? locked.startSec : 0);
        void this.play();
        return;
      }
      this.pause();
      this.onTick(this.audio.duration || 0, false);
    });

    bus.registerVideo(() => {
      this.pause();
    });
  }

  private getLockedShot(): TimelineSlot | null {
    if (!this.source.lockedShotId) return null;
    return this.source.timeline.find((s) => s.id === this.source.lockedShotId) ?? null;
  }

  private findShotAt(timeSec: number): TimelineSlot | null {
    const list = this.source.timeline;
    if (list.length === 0) return null;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (timeSec >= s.startSec - 0.005 && timeSec < s.endSec) return s;
    }
    const last = list[list.length - 1];
    if (timeSec >= last.startSec - 0.005) return last;
    return list[0];
  }

  private emitVisual(next: DeckVisualState): void {
    if (
      next.activeShotId === this.lastVisual.activeShotId &&
      next.activeSectionId === this.lastVisual.activeSectionId &&
      next.hasVideo === this.lastVisual.hasVideo
    ) {
      return;
    }
    this.lastVisual = next;
    this.onVisual?.(next);
  }

  private setSlotVisibility(idx: 0 | 1, visible: boolean, smooth = false): void {
    const el = this.slots[idx];
    if (!el) return;
    el.dataset.fade = smooth ? 'true' : 'false';
    el.dataset.active = visible ? 'true' : 'false';
  }

  private clearSlotListener(idx: 0 | 1): void {
    const fn = this.slotCleanups[idx];
    if (fn) {
      fn();
      this.slotCleanups[idx] = null;
    }
  }

  private loadIntoSlot(idx: 0 | 1, url: string, desiredStartSec: number, isActiveTarget: boolean): void {
    const el = this.slots[idx];
    if (!el) return;
    if (this.slotUrl[idx] === url) return;

    this.clearSlotListener(idx);
    el.pause();
    el.muted = true;
    el.playsInline = true;
    el.preload = 'auto';
    this.slotUrl[idx] = url;

    const onLoadedMeta = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;
      const maxT = Math.max(0, el.duration - 0.08);
      const clamped = Math.max(0, Math.min(maxT, desiredStartSec));
      try {
        el.currentTime = clamped;
      } catch {
        // ignore unbuffered seek
      }
      if (isActiveTarget && this.activeSlot === idx) {
        this.syncVideo(true);
      }
    };

    const onCanPlay = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (isActiveTarget && this.activeSlot === idx) {
        this.syncVideo(false);
      }
    };

    const onSeeked = () => {
      if (this.disposed || this.slotUrl[idx] !== url) return;
      if (this.activeSlot === idx) {
        this.setSlotVisibility(idx, true);
        if (this.isPlaying() && el.paused && el.readyState >= 2) {
          void el.play().catch(() => {});
        }
      }
    };

    el.addEventListener('loadedmetadata', onLoadedMeta, { once: true });
    el.addEventListener('canplay', onCanPlay);
    el.addEventListener('seeked', onSeeked);
    this.slotCleanups[idx] = () => {
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('canplay', onCanPlay);
      el.removeEventListener('seeked', onSeeked);
    };

    el.src = url;
    el.load();
  }

  private syncElement(el: HTMLVideoElement | null, localT: number, force: boolean): void {
    if (!el || el.readyState < 1 || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const maxT = Math.max(0, el.duration - 0.08);
    const clampedT = Math.max(0, Math.min(maxT, localT));

    // Strict boundary guard: hold paused at end of clip so browser never resets to 0.00s in a 60fps loop
    if (localT >= maxT) {
      if (!el.paused) el.pause();
      if (!el.seeking && Math.abs(el.currentTime - maxT) > 0.12) {
        try {
          el.currentTime = maxT;
        } catch {
          // ignore
        }
      }
      return;
    }

    if (!el.seeking && (force || Math.abs(el.currentTime - clampedT) > 0.06)) {
      try {
        el.currentTime = clampedT;
      } catch {
        // ignore unbuffered seek
      }
    }

    if (this.isPlaying() && el.paused && el.readyState >= 2) {
      void el.play().catch(() => {});
    } else if (!this.isPlaying() && !el.paused) {
      el.pause();
    }
  }

  public setLoop(enabled: boolean): void {
    this.loop = enabled;
    this.audio.loop = enabled && !this.source.lockedShotId;
  }

  public stop(): void {
    this.pause();
    const locked = this.getLockedShot();
    this.seek(locked ? locked.startSec : 0);
  }

  public setAudioUrl(audioUrl: string): void {
    if (this.audio.src === audioUrl) return;
    const wasPlaying = !this.audio.paused;
    const t = this.audio.currentTime;
    this.audio.src = audioUrl;
    this.audio.currentTime = t;
    if (wasPlaying) void this.play();
  }

  public bindSlots(slotA: HTMLVideoElement | null, slotB: HTMLVideoElement | null): void {
    if (this.slots[0] === slotA && this.slots[1] === slotB) return;

    this.clearSlotListener(0);
    this.clearSlotListener(1);
    this.slots[0]?.pause();
    this.slots[1]?.pause();

    this.slots = [slotA, slotB];
    this.slotUrl = [null, null];
    this.activeSlot = 0;

    for (const idx of [0, 1] as const) {
      const el = this.slots[idx];
      if (el) {
        el.muted = true;
        el.playsInline = true;
        el.dataset.active = 'false';
      }
    }

    this.syncVideo(true);
  }

  public setSource(next: DeckSource): void {
    this.source = next;
    this.audio.loop = this.loop && !next.lockedShotId;
    this.syncVideo(false);
  }

  public getTime(): number {
    return this.audio.currentTime || 0;
  }

  public getDuration(fallback = 0): number {
    return Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : fallback;
  }

  public isPlaying(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  public async play(): Promise<void> {
    if (this.disposed) return;
    const locked = this.getLockedShot();
    if (locked) {
      const t = this.getTime();
      if (t < locked.startSec - 0.05 || t >= locked.endSec - 0.05) {
        this.audio.currentTime = locked.startSec;
      }
    }
    bus.request('video');
    try {
      await this.audio.play();
    } catch {
      return;
    }
    this.syncVideo(true);
    this.startLoop();
    this.onTick(this.getTime(), true);
  }

  public pause(): void {
    this.audio.pause();
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.stopLoop();
    bus.release('video');
    this.onTick(this.getTime(), false);
  }

  public seek(sec: number): void {
    const dur = this.getDuration(sec);
    const clamped = Math.max(0, Math.min(dur > 0 ? dur : sec, sec));
    this.audio.currentTime = clamped;
    this.syncVideo(true);
    this.onTick(clamped, this.isPlaying());
  }

  public setVolume(v: number): void {
    this.audio.volume = Math.max(0, Math.min(1, v));
  }

  private syncVideo(force = false): void {
    const songT = this.getTime();
    const locked = this.getLockedShot();

    // Enforce single-shot playback end cleanly (respecting loop setting!)
    if (locked && this.isPlaying() && songT >= locked.endSec - 0.03) {
      if (this.loop) {
        this.audio.currentTime = locked.startSec;
        this.syncVideo(true);
        return;
      }
      this.pause();
      this.onTick(locked.endSec, false);
      return;
    }

    const shotAtTime = locked ?? this.findShotAt(songT);

    // Mode 1: Complete assembled master video
    if (this.source.mode === 'master' && this.source.masterUrl && !locked) {
      const standbyIdx: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
      this.slots[standbyIdx]?.pause();
      this.setSlotVisibility(standbyIdx, false);

      this.loadIntoSlot(this.activeSlot, this.source.masterUrl, songT, true);
      const activeEl = this.slots[this.activeSlot];
      const masterReady = Boolean(activeEl && (activeEl.readyState >= 2 || activeEl.videoWidth > 0));
      this.setSlotVisibility(this.activeSlot, masterReady);
      this.syncElement(activeEl, songT, force);
      this.emitVisual({
        activeShotId: shotAtTime?.id ?? null,
        activeSectionId: shotAtTime?.sectionId ?? null,
        hasVideo: masterReady,
      });
      return;
    }

    // Mode 2: Live Progressive Multi-Shot Sequencer (or isolated Single Shot)
    if (shotAtTime && shotAtTime.clipUrl) {
      const clipUrl = shotAtTime.clipUrl;
      const nudgeSec = (shotAtTime.syncNudgeMs ?? 0) / 1000;
      const localT = Math.max(0, songT - shotAtTime.startSec + shotAtTime.trimInSec + nudgeSec);
      const standbyIdx: 0 | 1 = this.activeSlot === 0 ? 1 : 0;

      if (this.slotUrl[this.activeSlot] === clipUrl) {
        this.slots[standbyIdx]?.pause();
        this.setSlotVisibility(standbyIdx, false);
        const el = this.slots[this.activeSlot];
        const ready = Boolean(el && (el.readyState >= 2 || el.videoWidth > 0));
        this.setSlotVisibility(this.activeSlot, ready);
        this.syncElement(el, localT, force);
      } else if (this.slotUrl[standbyIdx] === clipUrl) {
        // Instant zero-flicker swap (or 250ms crossfade on dissolve/fade) to pre-buffered standby slot
        const smooth =
          !shotAtTime.chainedFromPrev &&
          !shotAtTime.lipSync &&
          (shotAtTime.transition === 'dissolve' || shotAtTime.transition === 'fade');
        const oldActive = this.activeSlot;
        this.slots[oldActive]?.pause();
        this.setSlotVisibility(oldActive, false, smooth);
        this.activeSlot = standbyIdx;
        const el = this.slots[this.activeSlot];
        const ready = Boolean(el && (el.readyState >= 2 || el.videoWidth > 0));
        this.setSlotVisibility(this.activeSlot, ready, smooth);
        this.syncElement(el, localT, true);
      } else {
        this.slots[standbyIdx]?.pause();
        this.setSlotVisibility(standbyIdx, false);
        this.setSlotVisibility(this.activeSlot, false);
        this.loadIntoSlot(this.activeSlot, clipUrl, localT, true);
        const el = this.slots[this.activeSlot];
        const ready = Boolean(el && (el.readyState >= 2 || el.videoWidth > 0));
        this.setSlotVisibility(this.activeSlot, ready);
        this.syncElement(el, localT, true);
      }

      // Lookahead pre-load next upcoming ready clip into standby slot
      if (!locked) {
        const nextStandby: 0 | 1 = this.activeSlot === 0 ? 1 : 0;
        const nextReady = this.source.timeline.find(
          (s) => s.startSec >= shotAtTime.endSec - 0.02 && Boolean(s.clipUrl)
        );
        if (nextReady?.clipUrl && nextReady.clipUrl !== clipUrl) {
          this.loadIntoSlot(
            nextStandby,
            nextReady.clipUrl,
            Math.max(0, nextReady.trimInSec + (nextReady.syncNudgeMs ?? 0) / 1000),
            false
          );
        }
      }

      const activeEl = this.slots[this.activeSlot];
      const activeReady = Boolean(activeEl && (activeEl.readyState >= 2 || activeEl.videoWidth > 0));
      this.emitVisual({
        activeShotId: shotAtTime.id,
        activeSectionId: shotAtTime.sectionId,
        hasVideo: activeReady,
      });
      return;
    }

    // Playhead is over an unrendered / rendering / failed slot: hide video cleanly so sketch/cover shows without stopping audio
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.setSlotVisibility(0, false);
    this.setSlotVisibility(1, false);

    // Pre-warm Slot 0 with the next upcoming ready clip so video resumes seamlessly at the next cut
    if (!locked) {
      const nextReady = this.source.timeline.find((s) => s.startSec >= songT - 0.02 && Boolean(s.clipUrl));
      if (nextReady?.clipUrl) {
        this.loadIntoSlot(
          0,
          nextReady.clipUrl,
          Math.max(0, nextReady.trimInSec + (nextReady.syncNudgeMs ?? 0) / 1000),
          false
        );
      }
    }

    this.emitVisual({
      activeShotId: shotAtTime?.id ?? null,
      activeSectionId: shotAtTime?.sectionId ?? null,
      hasVideo: false,
    });
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    const step = () => {
      if (this.disposed || !this.isPlaying()) {
        this.rafId = null;
        return;
      }
      this.syncVideo(false);
      this.onTick(this.getTime(), true);
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.stopLoop();
    this.clearSlotListener(0);
    this.clearSlotListener(1);
    this.slots[0]?.pause();
    this.slots[1]?.pause();
    this.audio.pause();
    this.audio.src = '';
    bus.release('video');
  }
}
