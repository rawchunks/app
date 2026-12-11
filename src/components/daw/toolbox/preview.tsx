import React from 'react';
import { Play, Square } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost, type DrumHitTrigger, type SynthNoteTrigger } from '@/lib/daw/host';
import {
  type PianoRollNote,
  type SequencerVoice,
} from '@/lib/daw/types';
import { BEAT_STEPS, DRUM_STEPS } from '@/lib/daw/notes';
import { getScaleAndChordReference, validateStrudelPattern } from '@/lib/daw/strudel/parse';
import { NOTE_TO_SEMITONE, SCALE_INTERVALS } from '@/lib/audio/theory';
import { Tooltip } from '@/components/ui/tooltip';

export type ManualToolId = 'dsp' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'sample' | 'history';

export const DRAFT_KEYS_PREVIEW_ID = '__preview_keys__';
export const DRAFT_DRUMS_PREVIEW_ID = '__preview_drums__';
export const DRAFT_CODE_PREVIEW_ID = '__preview_code__';

type PreviewKind = 'keys' | 'drums' | 'code';

const DRAFT_ID_BY_KIND: Record<PreviewKind, string> = {
  keys: DRAFT_KEYS_PREVIEW_ID,
  drums: DRAFT_DRUMS_PREVIEW_ID,
  code: DRAFT_CODE_PREVIEW_ID,
};

const previewTokens = new Map<string, number>();
const activePreviewTargets = new Map<PreviewKind, string>();
let previewSeq = 0;

function bumpPreviewToken(targetId: string): number {
  const next = ++previewSeq;
  previewTokens.set(targetId, next);
  return next;
}

function isCurrentPreviewToken(targetId: string, token: number): boolean {
  return previewTokens.get(targetId) === token;
}

function clearTargetHostSchedules(targetId: string): void {
  const synths = (dawEngine as unknown as {
    synths?: { clearTrackSchedules?: (id: string) => void };
  }).synths;
  if (typeof synths?.clearTrackSchedules === 'function') {
    synths.clearTrackSchedules(targetId);
    return;
  }
  dspHost.scheduleSynthNotes(targetId, [], true);
  dspHost.scheduleDrumHits(targetId, [], true);
}

function isStoreTrack(trackId: string): boolean {
  return useDawStore.getState().tracks.some((t) => t.id === trackId);
}

/**
 * Transitions the active preview target for a given instrument kind, cancelling any
 * in-flight async init callbacks and clearing any orphaned draft preview track so
 * a draft preview and a real track can never play simultaneously.
 */
function beginPreviewSession(kind: PreviewKind, targetId: string): number {
  const prevTarget = activePreviewTargets.get(kind);
  if (prevTarget && prevTarget !== targetId) {
    bumpPreviewToken(prevTarget);
    if (!isStoreTrack(prevTarget)) {
      clearTargetHostSchedules(prevTarget);
    }
  }
  const draftId = DRAFT_ID_BY_KIND[kind];
  if (targetId !== draftId && prevTarget !== draftId) {
    bumpPreviewToken(draftId);
    if (!isStoreTrack(draftId)) {
      clearTargetHostSchedules(draftId);
    }
  }
  activePreviewTargets.set(kind, targetId);
  return bumpPreviewToken(targetId);
}

/**
 * Dispatches preview work strictly ONCE: synchronously when the audio host is already
 * ready (avoiding duplicate post-init re-scheduling), or once after `dawEngine.init()`
 * resolves if not yet initialized (guarded by monotonic cancellation token).
 */
function dispatchPreviewOnce(targetId: string, token: number, work: () => void): void {
  if (dspHost.isReady) {
    work();
    void dawEngine
      .resumeAudioContext()
      .catch((err) => console.warn('[preview] AudioContext resume failed:', err));
    return;
  }
  void dawEngine
    .init()
    .then(() => {
      if (!isCurrentPreviewToken(targetId, token)) return;
      work();
    })
    .catch((err) => console.warn('[preview] engine init failed:', err));
}

export interface LayerPreviewButtonProps {
  isPlaying: boolean;
  onToggle: () => void;
  label?: string;
  stopLabel?: string;
  tooltip?: string;
  ariaLabel?: string;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
}

export const LayerPreviewButton: React.FC<LayerPreviewButtonProps> = ({
  isPlaying,
  onToggle,
  label = 'PREVIEW',
  stopLabel = 'STOP',
  tooltip = 'Preview layer',
  ariaLabel,
  compact = false,
  disabled = false,
  className = '',
}) => (
  <Tooltip title={isPlaying ? 'Stop preview' : tooltip} position="bottom">
    <button
      type="button"
      className={`wb-preview-play-btn ${isPlaying ? 'is-playing' : ''} ${compact ? 'is-compact' : ''} ${className}`.trim()}
      onClick={onToggle}
      disabled={disabled}
      aria-label={ariaLabel ?? (isPlaying ? 'Stop preview' : tooltip)}
      aria-pressed={isPlaying}
    >
      {isPlaying ? <Square size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
      {!compact && <span>{isPlaying ? stopLabel : label}</span>}
    </button>
  </Tooltip>
);

export function previewKeysLayer(opts: {
  trackId?: string;
  notes: readonly PianoRollNote[];
  wave: string;
  bpm: number;
  keyScale?: string;
  durationSec?: number;
}): void {
  const { trackId, notes, wave, bpm, keyScale = 'C minor', durationSec = 60 } = opts;
  const targetId = trackId ?? DRAFT_KEYS_PREVIEW_ID;
  const token = beginPreviewSession('keys', targetId);
  const stepSec = 60 / Math.max(20, bpm || 120) / BEAT_STEPS;

  if (notes.length > 0) {
    const maxStep = Math.max(32, ...notes.map((n) => Math.ceil(n.startTime + n.duration)));
    const loopSteps = Math.max(32, Math.ceil(maxStep / 16) * 16);
    const loopDur = loopSteps * stepSec;
    const totalDur = Math.max(loopDur, durationSec);
    const repeats = Math.min(64, Math.max(1, Math.ceil(totalDur / loopDur)));

    const scheduled: SynthNoteTrigger[] = [];
    for (let rep = 0; rep < repeats; rep++) {
      const base = rep * loopDur;
      for (const n of notes) {
        scheduled.push({
          midi: Number.isFinite(n.midi) ? n.midi : 60,
          velocity: Math.max(0.05, Math.min(1, n.velocity ?? 0.8)),
          startSec: base + n.startTime * stepSec,
          durationSec: Math.max(0.05, n.duration * stepSec),
          wave,
        });
      }
    }

    dispatchPreviewOnce(targetId, token, () => {
      dspHost.scheduleSynthNotes(targetId, scheduled, true);
      if (!trackId) {
        dspHost.setTrackMixer(targetId, { volume: 0.9, mute: false, solo: false });
      }
    });
    return;
  }

  dispatchPreviewOnce(targetId, token, () => {
    dspHost.scheduleSynthNotes(targetId, [], true);
    const hasBackingAudio = useDawStore.getState().tracks.some((t) => t.clips.length > 0);
    if (!hasBackingAudio) {
      if (!trackId) {
        dspHost.setTrackMixer(targetId, { volume: 0.9, mute: false, solo: false });
      }
      const ref = getScaleAndChordReference(keyScale);
      const root = NOTE_TO_SEMITONE[ref.root.toUpperCase()] ?? 0;
      const intervals = SCALE_INTERVALS[ref.mode] ?? SCALE_INTERVALS.minor;
      const triad = [0, 2, 4].map((deg) => 60 + root + (intervals[deg] ?? 0));
      for (const midi of triad) {
        dspHost.triggerSynthNote(targetId, {
          midi,
          velocity: 0.65,
          durationSec: 0.45,
          wave,
        });
      }
    }
  });
}

export function previewDrumsLayer(opts: {
  trackId?: string;
  voices: readonly SequencerVoice[];
  bpm: number;
  durationSec?: number;
}): void {
  const { trackId, voices, bpm, durationSec = 60 } = opts;
  const targetId = trackId ?? DRAFT_DRUMS_PREVIEW_ID;
  const token = beginPreviewSession('drums', targetId);
  const stepSec = 60 / Math.max(20, bpm || 120) / BEAT_STEPS;
  const loopLen = DRUM_STEPS * stepSec;
  const totalDur = Math.max(4, durationSec);
  const repeats = Math.min(256, Math.max(1, Math.ceil(totalDur / loopLen)));

  const hits: DrumHitTrigger[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    const barBase = rep * loopLen;
    for (const voice of voices) {
      if (voice.muted) continue;
      const name = voice.name.toLowerCase();
      for (let step = 0; step < voice.steps.length; step++) {
        if (!voice.steps[step]) continue;
        hits.push({
          voice: name,
          velocity: Math.max(0.05, Math.min(1, voice.velocity[step] ?? 0.85)),
          startSec: barBase + step * stepSec,
        });
      }
    }
  }

  dispatchPreviewOnce(targetId, token, () => {
    dspHost.scheduleDrumHits(targetId, hits, true);
    if (!trackId && hits.length > 0) {
      dspHost.setTrackMixer(targetId, { volume: 0.95, mute: false, solo: false });
    }
  });
}

export function previewCodeLayer(opts: {
  trackId?: string;
  code: string;
  bpm: number;
}): { ok: boolean; error?: string } {
  const targetId = opts.trackId ?? DRAFT_CODE_PREVIEW_ID;
  const trimmed = opts.code.trim();
  if (!trimmed) {
    const token = beginPreviewSession('code', targetId);
    dispatchPreviewOnce(targetId, token, () => {
      clearTargetHostSchedules(targetId);
    });
    return { ok: true };
  }
  const validation = validateStrudelPattern(trimmed);
  if (!validation.valid) {
    return { ok: false, error: validation.errors.join(' ') || 'Invalid pattern syntax' };
  }
  const token = beginPreviewSession('code', targetId);
  dispatchPreviewOnce(targetId, token, () => {
    dawEngine.scheduleStrudel(targetId, trimmed, opts.bpm);
    if (!opts.trackId) {
      dspHost.setTrackMixer(targetId, { volume: 0.9, mute: false, solo: false });
    }
  });
  return { ok: true };
}

export function clearDraftPreview(previewTrackId: string): void {
  bumpPreviewToken(previewTrackId);
  for (const [kind, activeId] of activePreviewTargets.entries()) {
    if (activeId === previewTrackId) {
      activePreviewTargets.delete(kind);
    }
  }
  if (isStoreTrack(previewTrackId)) return;
  clearTargetHostSchedules(previewTrackId);
}
