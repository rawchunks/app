import React from 'react';
import { Play, Square } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost, type DrumHitTrigger, type SynthNoteTrigger } from '@/lib/daw/host';
import {
  VOLUME_BOUNDS,
  findSectionEditForRegion,
  type PianoRollNote,
  type SequencerVoice,
} from '@/lib/daw/types';
import { BEAT_STEPS, DRUM_STEPS, PIANO_STEPS } from '@/lib/daw/notes';
import { getScaleAndChordReference, validateStrudelPattern } from '@/lib/daw/strudel/parse';
import { NOTE_TO_SEMITONE, SCALE_INTERVALS } from '@/lib/audio/theory';
import { Tooltip } from '@/components/ui/tooltip';

export type ManualToolId = 'dsp' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'sample' | 'history';

export const DRAFT_KEYS_PREVIEW_ID = '__preview_keys__';
export const DRAFT_DRUMS_PREVIEW_ID = '__preview_drums__';
export const DRAFT_CODE_PREVIEW_ID = '__preview_code__';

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
  const stepSec = 60 / Math.max(20, bpm || 120) / BEAT_STEPS;

  const scheduleNotes = () => {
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
    dspHost.scheduleSynthNotes(targetId, scheduled, true);
    if (!trackId) {
      dspHost.setTrackMixer(targetId, { volume: 0.9, mute: false, solo: false });
    }
  };

  if (notes.length > 0) {
    scheduleNotes();
    void dawEngine.init().then(scheduleNotes).catch(() => {});
  } else {
    void dawEngine
      .init()
      .then(() => {
        const hasBackingAudio = useDawStore.getState().tracks.some((t) => t.clips.length > 0);
        if (!hasBackingAudio) {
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
      })
      .catch(() => {});
  }
}

export function previewDrumsLayer(opts: {
  trackId?: string;
  voices: readonly SequencerVoice[];
  bpm: number;
  durationSec?: number;
}): void {
  const { trackId, voices, bpm, durationSec = 60 } = opts;
  const targetId = trackId ?? DRAFT_DRUMS_PREVIEW_ID;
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

  const dispatch = () => {
    if (hits.length > 0) {
      dspHost.scheduleDrumHits(targetId, hits, true);
      if (!trackId) {
        dspHost.setTrackMixer(targetId, { volume: 0.95, mute: false, solo: false });
      }
    }
  };

  void dawEngine.init().then(dispatch).catch(() => {});
  dispatch();
}

export function previewCodeLayer(opts: {
  trackId?: string;
  code: string;
  bpm: number;
}): { ok: boolean; error?: string } {
  const trimmed = opts.code.trim();
  if (!trimmed) {
    void dawEngine.init().catch(() => {});
    return { ok: true };
  }
  const validation = validateStrudelPattern(trimmed);
  if (!validation.valid) {
    return { ok: false, error: validation.errors.join(' ') || 'Invalid pattern syntax' };
  }
  const targetId = opts.trackId ?? DRAFT_CODE_PREVIEW_ID;
  void dawEngine
    .init()
    .then(() => {
      dawEngine.scheduleStrudel(targetId, trimmed, opts.bpm);
      if (!opts.trackId) {
        dspHost.setTrackMixer(targetId, { volume: 0.9, mute: false, solo: false });
      }
    })
    .catch(() => {});
  dawEngine.scheduleStrudel(targetId, trimmed, opts.bpm);
  return { ok: true };
}

export function clearDraftPreview(previewTrackId: string): void {
  if (useDawStore.getState().tracks.some((t) => t.id === previewTrackId)) return;
  dspHost.scheduleSynthNotes(previewTrackId, [], true);
  dspHost.scheduleDrumHits(previewTrackId, [], true);
}

export interface PreviewProps {
  toolId: ManualToolId;
}

const SAMPLE_GLYPH_BARS = [0.3, 0.75, 0.5, 0.95, 0.4, 0.85, 0.6, 0.35, 0.7, 0.45];

export const Preview: React.FC<PreviewProps> = ({ toolId }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];

  if (toolId === 'mixer') {
    const visibleTracks = tracks.slice(0, 5);
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {visibleTracks.map((t, i) => {
          const x = 6 + i * 13;
          const vol = t.mixer?.volume ?? t.volume ?? VOLUME_BOUNDS.default;
          const norm = Math.max(0.28, Math.min(1, vol / VOLUME_BOUNDS.max));
          const h = Math.round(norm * 18);
          const y = 21 - h;
          return (
            <g key={t.id}>
              <line
                x1={x + 3}
                y1={3}
                x2={x + 3}
                y2={21}
                stroke="rgba(255,255,255,0.18)"
                strokeWidth="1.5"
              />
              <rect
                x={x}
                y={y}
                width={6}
                height={h}
                rx={1.5}
                fill={t.muted ? 'rgba(255,255,255,0.2)' : t.color || 'var(--primary)'}
                opacity={0.9}
              />
              <rect x={x - 1} y={Math.max(3, y - 1)} width={8} height={2.5} rx={1} fill="#ffffff" />
            </g>
          );
        })}
      </svg>
    );
  }

  if (toolId === 'dsp') {
    const sectionEdit =
      selectedTrack?.id === 'master' && selection
        ? findSectionEditForRegion(sectionEdits, selection)
        : null;
    const eq = sectionEdit?.fx?.eq ?? selectedTrack?.fx?.eq;
    const eqLow = eq?.low ?? 0;
    const eqMid = eq?.mid ?? 0;
    const eqHigh = eq?.high ?? 0;
    const y1 = 15 - Math.max(-7, Math.min(7, eqLow * 0.5));
    const y2 = 8 - Math.max(-7, Math.min(7, eqMid * 0.5));
    const y3 = 13 - Math.max(-7, Math.min(7, eqHigh * 0.5));
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        <line
          x1="2"
          y1="12"
          x2="66"
          y2="12"
          stroke="rgba(255,255,255,0.18)"
          strokeDasharray="2 2"
          strokeWidth="1"
        />
        <path
          d={`M 3 ${y1} Q 20 ${y1 - 3}, 34 ${y2} T 65 ${y3}`}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="14" cy={y1} r="2.5" fill="var(--primary)" />
        <circle cx="34" cy={y2} r="2.5" fill="#ffffff" />
        <circle cx="54" cy={y3} r="2.5" fill="var(--accent)" />
      </svg>
    );
  }

  if (toolId === 'keys') {
    const pianoTrack =
      (selectedTrack?.type === 'pianoroll' ? selectedTrack : null) ||
      tracks.find((t) => t.type === 'pianoroll');
    const notes = pianoTrack?.pianoRollNotes ?? [];
    if (notes.length > 0) {
      const midis = notes.map((n) => n.midi);
      const minMidi = Math.min(...midis);
      const maxMidi = Math.max(...midis);
      const pitchSpan = Math.max(1, maxMidi - minMidi);
      return (
        <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
          {notes.slice(0, 16).map((n, idx) => {
            const x = 3 + (Math.max(0, n.startTime) / PIANO_STEPS) * 60;
            const w = Math.max(3.5, Math.min(18, (n.duration / PIANO_STEPS) * 60));
            const normY = (maxMidi - n.midi) / pitchSpan;
            const y = 3 + normY * 14;
            return (
              <rect
                key={`${n.id}-${idx}`}
                x={x}
                y={y}
                width={w}
                height={3.2}
                rx={1.2}
                fill={idx % 2 === 0 ? 'var(--primary)' : 'var(--accent)'}
              />
            );
          })}
        </svg>
      );
    }
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        <rect x="5" y="14" width="11" height="3.2" rx="1.2" fill="var(--primary)" />
        <rect x="19" y="9" width="13" height="3.2" rx="1.2" fill="var(--accent)" />
        <rect x="35" y="6" width="10" height="3.2" rx="1.2" fill="var(--primary)" />
        <rect x="48" y="12" width="14" height="3.2" rx="1.2" fill="var(--accent)" />
      </svg>
    );
  }

  if (toolId === 'drums') {
    const drumTrack =
      (selectedTrack?.sequencerVoices?.some((v) => v.steps.some(Boolean)) ? selectedTrack : null) ||
      tracks.find(
        (t) =>
          (t.type === 'sequencer' || Boolean(t.sequencerVoices?.length)) &&
          Boolean(t.sequencerVoices?.some((v) => v.steps.some(Boolean))),
      );
    const voices = drumTrack?.sequencerVoices ?? [];
    const activeVoices = voices.filter((v) => v.steps.some(Boolean)).slice(0, 3);
    if (activeVoices.length > 0) {
      const stepCount = Math.min(DRUM_STEPS, Math.max(8, activeVoices[0]?.steps.length ?? DRUM_STEPS));
      const stepW = 62 / stepCount;
      return (
        <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
          {activeVoices.map((voice, row) =>
            Array.from({ length: stepCount }).map((_, col) => {
              const on = Boolean(voice.steps[col]);
              return (
                <rect
                  key={`${voice.name}-${col}`}
                  x={3 + col * stepW}
                  y={3.5 + row * 6.2}
                  width={Math.max(2, stepW - 1.2)}
                  height={4}
                  rx={0.8}
                  fill={
                    on
                      ? row === 0
                        ? 'var(--primary)'
                        : 'var(--accent)'
                      : 'rgba(255,255,255,0.12)'
                  }
                />
              );
            }),
          )}
        </svg>
      );
    }
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {[0, 1, 2].map((row) =>
          [0, 1, 2, 3, 4, 5, 6, 7].map((col) => {
            const active =
              (row === 0 && col % 4 === 0) ||
              (row === 1 && col % 4 === 2) ||
              (row === 2 && col % 2 === 1);
            return (
              <rect
                key={`${row}-${col}`}
                x={4 + col * 7.8}
                y={3.5 + row * 6.2}
                width={5.4}
                height={4.2}
                rx={1}
                fill={
                  active
                    ? row === 0
                      ? 'var(--primary)'
                      : 'var(--accent)'
                    : 'rgba(255,255,255,0.12)'
                }
              />
            );
          }),
        )}
      </svg>
    );
  }

  if (toolId === 'strudel') {
    const codeTrack =
      (selectedTrack?.type === 'strudel' ? selectedTrack : null) ||
      tracks.find((t) => t.type === 'strudel');
    const lines = (codeTrack?.strudelCode ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3);
    if (lines.length > 0) {
      return (
        <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
          <polyline
            points="5,7 10,12 5,17"
            fill="none"
            stroke="var(--primary)"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {lines.map((line, idx) => {
            const width = Math.max(10, Math.min(48, line.length * 1.1));
            return (
              <rect
                key={idx}
                x={15}
                y={5 + idx * 5.5}
                width={width}
                height={3}
                rx={1.2}
                fill={idx === 0 ? 'var(--primary)' : 'var(--accent)'}
                opacity={idx === 0 ? 0.9 : 0.65}
              />
            );
          })}
        </svg>
      );
    }
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        <polyline
          points="5,7 11,12 5,17"
          fill="none"
          stroke="var(--primary)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="15"
          y1="16"
          x2="26"
          y2="16"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <rect x="31" y="7" width="32" height="3" rx="1.5" fill="rgba(255,255,255,0.28)" />
        <rect x="31" y="13" width="22" height="3" rx="1.5" fill="var(--primary)" opacity="0.75" />
      </svg>
    );
  }

  if (toolId === 'sample') {
    const sampleClips = tracks
      .filter((t) => t.type === 'sample')
      .flatMap((t) => t.clips);
    const peakClip = sampleClips.find((c) => Array.isArray(c.peaks) && c.peaks.length > 0);
    if (peakClip?.peaks && peakClip.peaks.length > 0) {
      const bins = 10;
      const source = peakClip.peaks;
      const stride = Math.max(1, Math.floor(source.length / bins));
      const sampled = Array.from({ length: bins }, (_, i) => {
        const val = source[Math.min(source.length - 1, i * stride)] ?? 0;
        return Math.max(0.12, Math.min(1, val));
      });
      return (
        <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
          {sampled.map((amp, i) => {
            const h = Math.round(amp * 16);
            return (
              <rect
                key={i}
                x={5 + i * 5.8}
                y={12 - h / 2}
                width={3.2}
                height={h}
                rx={1}
                fill="var(--primary)"
                opacity={0.85}
              />
            );
          })}
        </svg>
      );
    }
    return (
      <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
        {SAMPLE_GLYPH_BARS.map((b, i) => {
          const h = Math.round(b * 16);
          return (
            <rect
              key={i}
              x={5 + i * 5.8}
              y={12 - h / 2}
              width={3.2}
              height={h}
              rx={1}
              fill={i >= 3 && i <= 6 ? 'var(--primary)' : 'rgba(255,255,255,0.35)'}
            />
          );
        })}
        <line x1="21" y1="2" x2="21" y2="22" stroke="#ffffff" strokeWidth="1.2" strokeDasharray="2 1" />
        <line x1="44" y1="2" x2="44" y2="22" stroke="#ffffff" strokeWidth="1.2" strokeDasharray="2 1" />
      </svg>
    );
  }

  // history
  const totalCount = takes.length + commits.length;
  return (
    <svg className="toolbox-micro-svg" viewBox="0 0 68 24" aria-hidden="true">
      <line
        x1="8"
        y1="12"
        x2="60"
        y2="12"
        stroke="rgba(255,255,255,0.25)"
        strokeWidth="1.8"
      />
      {[14, 30, 46, 58].map((cx, i) => (
        <circle
          key={cx}
          cx={cx}
          cy={12}
          r={i === 2 ? 4 : 3}
          fill={i < totalCount ? 'var(--primary)' : 'rgba(255,255,255,0.28)'}
          stroke="#0b0d12"
          strokeWidth="1.2"
        />
      ))}
    </svg>
  );
};
