/**
 * Word-Synced Text-as-Automation & Vocal Tune Helpers (`lib/daw/lyrics.ts`)
 * - Maps aligned word spans directly onto vocal tracks
 * - Writes sample-accurate Bezier macro-automation (`delayThrow`, `hallTail`, `deess`, `formant`, `gainNudge`)
 * - Computes `[word.start - 0.15, word.end + 0.15]` repaint spans routing straight into AI Edit `TAKES`
 * - Toggles formant-preserving `pitch.rs` Vocal Tune (`scaleLock` + RIN L1 F0 smoother) on any track
 */

import {
  NOTE_TO_SEMITONE,
  SCALE_INTERVALS,
} from '../audio/theory';
import { getScaleAndChordReference } from './strudel/parse';
import type { LyricsAlignment } from '../lyrics/api';
import { dawEngine } from './engine';
import { dspHost } from './host';
import { useDawStore } from './store';
import type {
  AutomationLane,
  AutomationPoint,
  DAWTrack,
  WordFxPreset,
  WordFxThrow,
} from './types';

export interface WordSpan {
  id: string;
  word: string;
  startSec: number;
  endSec: number;
  lineIdx: number;
  wordIdx: number;
}

export interface WordPresetSpec {
  id: WordFxPreset;
  label: string;
  shortLabel: string;
  description: string;
}

export const WORD_FX_PRESETS: readonly WordPresetSpec[] = [
  {
    id: 'delayThrow',
    label: 'Delay Throw',
    shortLabel: 'DLY',
    description: 'Automate rhythmic Aux A delay throw strictly on this word',
  },
  {
    id: 'hallTail',
    label: 'Hall Tail',
    shortLabel: 'HALL',
    description: 'Swell Aux B hall tail across this word with smooth Bezier decay',
  },
  {
    id: 'deess',
    label: 'De-Ess',
    shortLabel: 'DE-ESS',
    description: 'Dip harsh high-frequency sibilance strictly across this word',
  },
  {
    id: 'formant',
    label: 'Formant',
    shortLabel: 'FORM',
    description: 'Automate vocal formant lift strictly across this word',
  },
  {
    id: 'gainNudge',
    label: 'Boost +2.5 dB',
    shortLabel: '+2.5dB',
    description: 'Lift word intelligibility cleanly with 20 ms ramps',
  },
];

/**
 * Extracts flattened word-level timeline spans from `LyricsAlignment`, skipping section tags
 * and falling back to line spans when word subdivisions are absent.
 */
export function extractWordSpans(
  alignment: LyricsAlignment | null | undefined,
  maxDuration?: number,
): WordSpan[] {
  if (!alignment || !Array.isArray(alignment.lines) || alignment.lines.length === 0) {
    return [];
  }
  const cap = maxDuration && Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Infinity;
  const spans: WordSpan[] = [];

  alignment.lines.forEach((line, lineIdx) => {
    if (line.isTag) return;
    if (Array.isArray(line.words) && line.words.length > 0) {
      line.words.forEach((w, wordIdx) => {
        const text = (w.text ?? '').trim();
        if (!text) return;
        const start = Math.max(0, Number(w.start));
        const end = Math.min(cap, Math.max(start + 0.04, Number(w.end)));
        if (!Number.isFinite(start) || !Number.isFinite(end)) return;
        spans.push({
          id: `w-${lineIdx}-${wordIdx}`,
          word: text,
          startSec: Number(start.toFixed(4)),
          endSec: Number(end.toFixed(4)),
          lineIdx,
          wordIdx,
        });
      });
    } else if (
      typeof line.start === 'number' &&
      typeof line.end === 'number' &&
      line.end > line.start
    ) {
      const text = (line.text ?? '').trim();
      if (!text) return;
      spans.push({
        id: `l-${lineIdx}`,
        word: text,
        startSec: Number(Math.max(0, line.start).toFixed(4)),
        endSec: Number(Math.min(cap, line.end).toFixed(4)),
        lineIdx,
        wordIdx: 0,
      });
    }
  });

  spans.sort((a, b) => a.startSec - b.startSec || a.lineIdx - b.lineIdx || a.wordIdx - b.wordIdx);
  return spans;
}

const VOCAL_TRACK_TOKENS: readonly string[] = ['vocal', 'vox', 'lead', 'voice', 'sing'];

function isVocalTrackDescriptor(track: DAWTrack): boolean {
  if (track.stemType === 'vocals') return true;
  const descriptor = `${track.name ?? ''} ${track.id ?? ''} ${track.layerName ?? ''}`.toLowerCase();
  for (const token of VOCAL_TRACK_TOKENS) {
    if (descriptor.includes(token)) return true;
  }
  return false;
}

/**
 * Finds the best vocal track in the project for word-synced automation & repaint targeting.
 */
export function resolveVocalTrack(tracks: readonly DAWTrack[], selectedTrackId?: string | null): DAWTrack | null {
  const byName = tracks.find((t) => t.id !== 'master' && isVocalTrackDescriptor(t));
  if (byName) return byName;
  if (selectedTrackId) {
    const sel = tracks.find((t) => t.id === selectedTrackId);
    if (sel) return sel;
  }
  return tracks.find((t) => t.id !== 'master') ?? tracks[0] ?? null;
}

/**
 * Commits a 1-click Word Macro-Automation throw directly onto the target track's `AutomationLane`
 * with full undo history and immediate live DSP synchronization.
 */
export function applyWordFxThrow(params: {
  trackId: string;
  word: string;
  startSec: number;
  endSec: number;
  preset: WordFxPreset;
  clipId?: string;
  intensity?: number;
  tailBeats?: number;
}): WordFxThrow {
  const st = useDawStore.getState();
  let track = st.tracks.find((t) => t.id === params.trackId);
  let targetDeviceId: string | undefined;

  if (track && params.preset === 'deess') {
    let eqDev = (track.devices ?? []).find((d) => d.kind === 'eq');
    if (!eqDev) {
      eqDev = st.addTrackDevice(track.id, 'eq', 'Vocal De-Ess');
      st.updateTrackDevice(track.id, eqDev.id, {
        params: { ...eqDev.params, b6Freq: 6800, b6Q: 2.8, b6Gain: 0 },
      });
      track = useDawStore.getState().tracks.find((t) => t.id === params.trackId);
    }
    targetDeviceId = eqDev.id;
  } else if (track && params.preset === 'formant') {
    let pitchDev = (track.devices ?? []).find((d) => d.kind === 'pitch');
    if (!pitchDev) {
      pitchDev = st.addTrackDevice(track.id, 'pitch', 'Vocal Formant');
      track = useDawStore.getState().tracks.find((t) => t.id === params.trackId);
    }
    targetDeviceId = pitchDev.id;
  }

  const safeBpm = Math.max(40, Math.min(240, Number(st.bpm) || 120));
  const beatSec = 60 / safeBpm;
  const start = Math.max(0, Number(params.startSec) || 0);
  const end = Math.max(start + 0.05, Number(params.endSec) || start + 0.25);
  const intensity = Math.max(0.1, Math.min(1, Number(params.intensity ?? 0.72)));
  const uid = `wfx-${params.preset}-${Math.round(start * 1000)}`;

  const pt = (suffix: string, time: number, value: number, curve = 0): AutomationPoint => ({
    id: `${uid}-${suffix}`,
    time: Number(Math.max(0, time).toFixed(4)),
    value: Number(Math.max(0, Math.min(1, value)).toFixed(4)),
    curve: Number(Math.max(-1, Math.min(1, curve)).toFixed(3)),
  });

  let param: string;
  let deviceId: string | undefined;
  let paramKey: string | undefined;
  let baseline: number;
  let windowStart: number;
  let windowEnd: number;
  let points: AutomationPoint[];

  if (params.preset === 'delayThrow') {
    const tailSec = Math.max(0.18, (params.tailBeats ?? 1.0) * beatSec);
    windowStart = Math.max(0, start - 0.03);
    windowEnd = end + tailSec;
    param = 'sendA';
    baseline = 0;
    points = [
      pt('pre', windowStart, 0, 0.35),
      pt('in', Math.min(end, start + 0.02), intensity, 0),
      pt('out', end, intensity, -0.55),
      pt('tail', windowEnd, 0, 0),
    ];
  } else if (params.preset === 'hallTail') {
    const tailSec = Math.max(0.35, (params.tailBeats ?? 2.0) * beatSec);
    windowStart = Math.max(0, start - 0.04);
    windowEnd = end + tailSec;
    param = 'sendB';
    baseline = 0;
    points = [
      pt('pre', windowStart, 0, 0.45),
      pt('peak', Math.min(end, start + (end - start) * 0.4), intensity, 0),
      pt('hold', end, intensity * 0.85, -0.6),
      pt('tail', windowEnd, 0, 0),
    ];
  } else if (params.preset === 'deess') {
    if (!targetDeviceId) {
      throw new Error('Select a track before applying vocal de-essing');
    }
    windowStart = Math.max(0, start - 0.015);
    windowEnd = end + 0.02;
    baseline = 0.5;
    const cutNorm = Math.max(0.15, baseline - 0.12 * intensity);
    param = `device:${targetDeviceId}:b6Gain`;
    deviceId = targetDeviceId;
    paramKey = 'b6Gain';
    points = [
      pt('pre', windowStart, baseline, -0.35),
      pt('in', start + 0.01, cutNorm, 0),
      pt('out', Math.max(start + 0.02, end - 0.01), cutNorm, 0.35),
      pt('post', windowEnd, baseline, 0),
    ];
  } else if (params.preset === 'formant') {
    if (!targetDeviceId) {
      throw new Error('Select a track before applying vocal formant shaping');
    }
    windowStart = Math.max(0, start - 0.025);
    windowEnd = end + 0.04;
    baseline = 0.5;
    const lifted = Math.min(0.85, baseline + 0.18 * intensity);
    param = `device:${targetDeviceId}:formant`;
    deviceId = targetDeviceId;
    paramKey = 'formant';
    points = [
      pt('pre', windowStart, baseline, 0.4),
      pt('in', start + 0.02, lifted, 0),
      pt('out', Math.max(start + 0.03, end - 0.01), lifted, -0.4),
      pt('post', windowEnd, baseline, 0),
    ];
  } else {
    windowStart = Math.max(0, start - 0.02);
    windowEnd = end + 0.03;
    baseline = 0.5;
    const boosted = Math.min(0.82, baseline + 0.14 * intensity);
    param = 'volume';
    points = [
      pt('pre', windowStart, baseline, 0.3),
      pt('in', start + 0.015, boosted, 0),
      pt('out', Math.max(start + 0.02, end - 0.01), boosted, -0.3),
      pt('post', windowEnd, baseline, 0),
    ];
  }

  const latest = useDawStore.getState();
  const existingLane = latest.automationLanes.find(
    (l) => l.trackId === params.trackId && l.param === param,
  );
  const preservedPts = (existingLane?.points ?? []).filter(
    (p) => p.time < windowStart - 0.005 || p.time > windowEnd + 0.005,
  );

  const mergedPts = [...preservedPts, ...points].sort((a, b) => a.time - b.time);
  const totalDur = Math.max(latest.duration || 1, windowEnd + 0.1);
  if (mergedPts.length === 0 || mergedPts[0].time > 0.01) {
    mergedPts.unshift({ id: 'pt-start', time: 0, value: baseline, curve: 0 });
  }
  if (mergedPts[mergedPts.length - 1].time < totalDur - 0.01) {
    mergedPts.push({
      id: 'pt-end',
      time: Number(totalDur.toFixed(3)),
      value: baseline,
      curve: 0,
    });
  }

  const nextLane: AutomationLane = {
    id: existingLane?.id ?? `auto-${params.trackId}-${param}`,
    trackId: params.trackId,
    param,
    ...(deviceId ? { deviceId } : {}),
    ...(paramKey ? { paramKey } : {}),
    mode: existingLane?.mode ?? track?.autoMode ?? 'read',
    visible: true,
    trimOffset: existingLane?.trimOffset ?? 0,
    trimDb: existingLane?.trimDb ?? 0,
    points: mergedPts,
  };

  latest.pushHistory();
  latest.upsertAutomationLane(nextLane);
  latest.setAutomationVisible(true);
  dawEngine.setAutomationLane(nextLane);

  return {
    id: `throw-${params.trackId}-${Date.now().toString(36)}`,
    word: params.word,
    startSec: params.startSec,
    endSec: params.endSec,
    trackId: params.trackId,
    ...(params.clipId ? { clipId: params.clipId } : {}),
    preset: params.preset,
    intensity: params.intensity ?? 0.72,
    tailBeats: params.tailBeats,
    createdAt: Date.now(),
  };
}

/**
 * Selects `[word.start - 0.15, word.end + 0.15]` in the DAW timeline and opens AI Edit Repaint
 * so the replacement lands non-destructively in `TAKES`.
 */
export function selectWordForRepaint(
  word: { startSec: number; endSec: number },
  totalDuration: number,
  onEditSection?: (range: { start: number; end: number }) => void,
): { start: number; end: number } {
  const dur = Math.max(0.5, Number(totalDuration) || 1);
  let start = Math.max(0, word.startSec - 0.15);
  let end = Math.min(dur, word.endSec + 0.15);
  if (end - start < 0.25) {
    const mid = (start + end) * 0.5;
    start = Math.max(0, mid - 0.125);
    end = Math.min(dur, start + 0.25);
  }
  const span = {
    start: Number(start.toFixed(2)),
    end: Number(end.toFixed(2)),
  };
  useDawStore.getState().setSelection(span);
  onEditSection?.(span);
  return span;
}

/**
 * Mounts or toggles formant-preserving Vocal Tune (`pitch.rs` RIN L1 F0 smoother + `scaleLock`)
 * on the specified track and syncs live DSP immediately.
 */
/**
 * Resolves the pitch-device `(rootNote, scaleMask)` pair from a song key string
 * (e.g. `"F# minor"`, `"Bb major"`, `"D dorian"`) using `audio/theory.ts`.
 * `scaleMask` bits are root-relative semitone offsets (`0..11`), matching `@rawchunks/dsp` `SCALE_MASK_MAP`.
 */
export function resolveSongScaleLock(keyScale?: string | null): { rootNote: number; scaleMask: number } {
  const ref = getScaleAndChordReference(keyScale ?? undefined);
  const rawRoot = NOTE_TO_SEMITONE[ref.root.toUpperCase()] ?? 0;
  const rootNote = ((rawRoot % 12) + 12) % 12;
  const intervals = SCALE_INTERVALS[ref.mode] ?? SCALE_INTERVALS.major;
  let scaleMask = 0;
  for (const semi of intervals) {
    const bit = ((semi % 12) + 12) % 12;
    scaleMask |= 1 << bit;
  }
  return {
    rootNote,
    scaleMask: scaleMask || 0x0ab5,
  };
}

export function toggleTrackVocalTune(
  trackId: string,
  enabled?: boolean,
  opts?: { rootNote?: number; scaleMask?: number; retuneSpeed?: number; formantPreserve?: number },
): boolean {
  const st = useDawStore.getState();
  const track = st.tracks.find((t) => t.id === trackId);
  if (!track) return false;

  const existing = (track.devices ?? []).find((d) => d.kind === 'pitch');
  const nextActive =
    enabled !== undefined
      ? enabled
      : !(existing && existing.enabled && !existing.bypassed && Boolean(existing.params?.scaleLock));

  const songScale = resolveSongScaleLock(st.songScore?.key || st.keyScale);

  st.pushHistory();
  if (!existing) {
    if (!nextActive) return false;
    const pitchDev = st.addTrackDevice(trackId, 'pitch', 'Vocal Tune');
    st.updateTrackDevice(trackId, pitchDev.id, {
      enabled: true,
      bypassed: false,
      params: {
        ...pitchDev.params,
        scaleLock: true,
        rootNote: opts?.rootNote ?? songScale.rootNote,
        scaleMask: opts?.scaleMask ?? songScale.scaleMask,
        retuneSpeed: opts?.retuneSpeed ?? 0.55,
        formantPreserve: opts?.formantPreserve ?? 0.85,
        humanize: 0.18,
      },
    });
  } else {
    st.updateTrackDevice(trackId, existing.id, {
      enabled: nextActive,
      bypassed: !nextActive,
      params: {
        ...existing.params,
        scaleLock: nextActive,
        rootNote:
          opts?.rootNote ??
          (existing.params?.rootNote !== undefined ? Number(existing.params.rootNote) : songScale.rootNote),
        scaleMask:
          opts?.scaleMask ??
          (existing.params?.scaleMask !== undefined ? Number(existing.params.scaleMask) : songScale.scaleMask),
        ...(opts?.retuneSpeed !== undefined ? { retuneSpeed: opts.retuneSpeed } : {}),
        formantPreserve: opts?.formantPreserve ?? Number(existing.params?.formantPreserve ?? 0.85),
      },
    });
  }

  const updated = useDawStore.getState().tracks.find((t) => t.id === trackId);
  if (updated) {
    dspHost.syncTrackDevices(trackId, updated.devices ?? []);
  }
  return nextActive;
}
