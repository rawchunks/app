import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Disc,
  Drum,
  Maximize2,
  Shuffle,
  Trash2,
  Volume2,
} from 'lucide-react';
import { toast } from 'sonner';
import { DEFAULT_SEQUENCER_VOICES, useDawStore } from '@/lib/daw/store';
import {
  isTrackSynthModified,
  type DAWTrack,
  type SequencerVoice,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { DRUM_STEPS } from '@/lib/daw/notes';
import { getDrumKeycap } from '@/lib/daw/keymap';
import { useDrumMusicalTyping } from '@/hooks/use-typing';
import { useMobile } from '@/hooks/use-viewport';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
} from './shared';
import {
  DRAFT_DRUMS_PREVIEW_ID,
  LayerPreviewButton,
  clearDraftPreview,
  previewDrumsLayer,
} from './preview';

const EMPTY_VOICES: SequencerVoice[] = DEFAULT_SEQUENCER_VOICES;

export interface DrumsProps {
  track?: DAWTrack;
  inline?: boolean;
}

const GROOVE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  pattern: Record<string, number[]>;
}> = [
  {
    id: 'house',
    label: 'HOUSE',
    pattern: {
      KICK: [0, 4, 8, 12],
      SNARE: [],
      CLAP: [4, 12],
      'HI-HAT': [2, 6, 10, 14],
      PERC: [7, 15],
    },
  },
  {
    id: 'boombap',
    label: 'BOOM BAP',
    pattern: {
      KICK: [0, 7, 10],
      SNARE: [4, 12],
      CLAP: [],
      'HI-HAT': [0, 2, 4, 6, 8, 10, 12, 14],
      PERC: [15],
    },
  },
  {
    id: 'trap',
    label: 'TRAP',
    pattern: {
      KICK: [0, 6, 10],
      SNARE: [8],
      CLAP: [8],
      'HI-HAT': [0, 2, 3, 4, 6, 8, 10, 11, 12, 14, 15],
      PERC: [5, 13],
    },
  },
  {
    id: 'breaks',
    label: 'BREAKS',
    pattern: {
      KICK: [0, 10],
      SNARE: [4, 7, 12, 15],
      CLAP: [],
      'HI-HAT': [0, 2, 4, 6, 8, 10, 12, 14],
      PERC: [3, 9],
    },
  },
  {
    id: 'afro',
    label: 'AFRO',
    pattern: {
      KICK: [0, 6, 10, 14],
      SNARE: [4, 12],
      CLAP: [3, 11],
      'HI-HAT': [0, 3, 6, 8, 11, 14],
      PERC: [2, 5, 9, 13],
    },
  },
];

const PAD_16_VOICES: ReadonlyArray<{ id: string; label: string; color: string }> = [
  { id: 'kick', label: 'KICK', color: '#ff5500' },
  { id: 'snare', label: 'SNARE', color: '#ffb700' },
  { id: 'hat', label: 'CL HAT', color: '#00ccff' },
  { id: 'oh', label: 'OP HAT', color: '#38bdf8' },
  { id: 'clap', label: 'CLAP', color: '#ff00a0' },
  { id: 'rim', label: 'RIM', color: '#f43f5e' },
  { id: 'lt', label: 'LO TOM', color: '#fb923c' },
  { id: 'mt', label: 'MD TOM', color: '#f59e0b' },
  { id: 'ht', label: 'HI TOM', color: '#facc15' },
  { id: 'ride', label: 'RIDE', color: '#2dd4bf' },
  { id: 'crash', label: 'CRASH', color: '#a855f7' },
  { id: 'cb', label: 'COWBELL', color: '#00e676' },
  { id: 'cl', label: 'CLAVE', color: '#00ff41' },
  { id: 'sh', label: 'SHAKER', color: '#00ccff' },
  { id: 'perc', label: 'PERC', color: '#ec4899' },
  { id: '808', label: '808 SUB', color: '#ff2a6d' },
];

function computeEuclidean(hits: number, steps: number, rotation = 0): boolean[] {
  const n = Math.max(1, steps);
  const k = Math.max(0, Math.min(n, hits));
  const out = new Array<boolean>(n).fill(false);
  if (k === 0) return out;
  for (let i = 0; i < n; i++) {
    const cur = Math.floor(((i + 1) * k) / n);
    const prev = Math.floor((i * k) / n);
    if (cur > prev) {
      out[(i + rotation) % n] = true;
    }
  }
  return out;
}

const isExplicitDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' || Boolean(t.sequencerVoices && t.sequencerVoices.length > 0);

const isPopulatedStoreDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' ||
  (Boolean(t.sequencerVoices && t.sequencerVoices.length > 0) && isTrackSynthModified(t));

export const Drums: React.FC<DrumsProps> = ({ track, inline = false }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const toggleSequencerStep = useDawStore((s) => s.toggleSequencerStep);
  const clearSequencerSteps = useDawStore((s) => s.clearSequencerSteps);
  const randomizeSequencerSteps = useDawStore((s) => s.randomizeSequencerSteps);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const bpm = useDawStore((s) => s.bpm);
  const duration = useDawStore((s) => s.duration);
  const sequencerSteps = useDawStore((s) => s.sequencerSteps);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const isMobile = useMobile();

  const [previewVoiceIdx, setPreviewVoiceIdx] = useState<number>(0);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);
  const [stepPage, setStepPage] = useState<number>(0);
  const [subMode, setSubMode] = useState<'matrix' | 'pads' | 'euclid'>('matrix');
  const [activePadId, setActivePadId] = useState<string | null>(null);
  const [euclidHits, setEuclidHits] = useState<number>(5);
  const [euclidRot, setEuclidRot] = useState<number>(0);

  const sequencerTrack =
    (track && isExplicitDrumTrack(track) ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && isPopulatedStoreDrumTrack(t)) ||
    tracks.find((t) => isPopulatedStoreDrumTrack(t));

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'sequencer',
    ownerId: 'drums',
    trackId: sequencerTrack?.id,
    createGuideTarget: 'drums.create',
    createDescription: 'Use CREATE DRUMS TRACK to add a drum lane.',
    focusForStep: (step) => (step.id === 'D1' ? '[data-guide="drums.steps"] button' : undefined),
  });

  const voices = sequencerTrack?.sequencerVoices ?? EMPTY_VOICES;
  const totalSteps = Math.max(DRUM_STEPS, ...voices.map((v) => v.steps.length));
  const stepsPerPage = isMobile ? 8 : 16;
  const stepPageCount = Math.max(1, Math.ceil(totalSteps / stepsPerPage));
  const safePage = Math.max(0, Math.min(stepPage, stepPageCount - 1));
  const pageStart = safePage * stepsPerPage;
  const pageEnd = Math.min(totalSteps, pageStart + stepsPerPage);
  const visibleStepCount = Math.max(1, pageEnd - pageStart);

  useEffect(() => {
    const cursorPage = Math.min(stepPageCount - 1, Math.floor(stepCursor / stepsPerPage));
    setStepPage((prev) => (prev === cursorPage ? prev : cursorPage));
  }, [stepCursor, stepsPerPage, stepPageCount]);

  const activeStep =
    sequencerTrack && sequencerSteps && typeof sequencerSteps[sequencerTrack.id] === 'number'
      ? (sequencerSteps[sequencerTrack.id] as number)
      : 0;

  const safeVoiceIdx = Math.min(previewVoiceIdx, Math.max(0, voices.length - 1));
  const activePreviewVoice = voices[safeVoiceIdx];

  const ensureDrumTrack = useCallback(
    () => sequencerTrack ?? addTrack('sequencer', 'Drums', { openModal: false }),
    [sequencerTrack, addTrack],
  );

  const handleVoiceAudition = useCallback(
    (voiceIdx: number) => {
      const voice = voices[voiceIdx];
      if (!voice) return;
      dawEngine.triggerDrum(sequencerTrack?.id ?? 'synth-sequencer', voice.name.toLowerCase(), 0.9);
    },
    [sequencerTrack?.id, voices],
  );

  const handleStepClick = useCallback(
    (voiceIdx: number, stepIdx: number) => {
      const voice = voices[voiceIdx];
      if (!voice) return;
      setStepCursor(stepIdx);
      const target = ensureDrumTrack();
      toggleSequencerStep(target.id, voiceIdx, stepIdx);
      const willBeActive = !voice.steps[stepIdx];
      if (willBeActive) {
        dawEngine.triggerDrum(target.id, voice.name.toLowerCase(), voice.velocity[stepIdx] || 0.85);
      }
    },
    [ensureDrumTrack, voices, toggleSequencerStep],
  );

  const handleApplyGroove = (grooveId: string) => {
    const preset = GROOVE_PRESETS.find((g) => g.id === grooveId);
    if (!preset) return;
    pushHistory();
    const target = ensureDrumTrack();
    const nextVoices = (target.sequencerVoices ?? DEFAULT_SEQUENCER_VOICES).map((v) => {
      const hitIndices = new Set(preset.pattern[v.name] ?? []);
      return {
        ...v,
        steps: v.steps.map((_, idx) => hitIndices.has(idx)),
      };
    });
    useDawStore.setState((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === target.id
          ? {
              ...t,
              isWip: true,
              mounted: true,
              muted: false,
              sequencerVoices: nextVoices,
            }
          : t,
      ),
    }));
    const updated = useDawStore.getState().tracks.find((t) => t.id === target.id);
    if (updated) dawEngine.scheduleTrack(updated);
    toast.success(`Loaded ${preset.label} groove`);
  };

  const handleApplyEuclidean = (voiceIdx: number, hits: number, rot: number) => {
    const target = ensureDrumTrack();
    const pattern = computeEuclidean(hits, totalSteps, rot);
    const nextVoices = (target.sequencerVoices ?? DEFAULT_SEQUENCER_VOICES).map((v, idx) =>
      idx === voiceIdx ? { ...v, steps: pattern } : v,
    );
    useDawStore.setState((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === target.id ? { ...t, isWip: true, mounted: true, muted: false, sequencerVoices: nextVoices } : t,
      ),
    }));
    const updated = useDawStore.getState().tracks.find((t) => t.id === target.id);
    if (updated) dawEngine.scheduleTrack(updated);
  };

  const handleTriggerPad = (padId: string) => {
    setActivePadId(padId);
    const targetId = sequencerTrack?.id ?? DRAFT_DRUMS_PREVIEW_ID;
    void dawEngine
      .init()
      .then(() => {
        dspHost.triggerDrum(targetId, { voice: padId, velocity: 0.92 });
      })
      .catch(() => {});
    setTimeout(() => setActivePadId(null), 160);
  };

  useEffect(() => () => clearDraftPreview(DRAFT_DRUMS_PREVIEW_ID), []);

  const handleDrumTypingTrigger = useCallback(
    (voiceIdx: number, shouldRecord: boolean) => {
      if (voiceIdx >= voices.length) return;
      setPreviewVoiceIdx(voiceIdx);
      handleVoiceAudition(voiceIdx);
      if (shouldRecord) {
        const target = ensureDrumTrack();
        const targetStep = isPlaying ? activeStep : stepCursor;
        toggleSequencerStep(target.id, voiceIdx, targetStep);
        if (!isPlaying) {
          setStepCursor((prev) => (prev + 1) % totalSteps);
        }
      }
    },
    [ensureDrumTrack, voices.length, handleVoiceAudition, isPlaying, activeStep, stepCursor, toggleSequencerStep, totalSteps],
  );

  const { heldVoices } = useDrumMusicalTyping({
    enabled: isModalOpen || inline,
    stepCursor,
    setStepCursor,
    maxSteps: totalSteps,
    recordEnabled: isKeyRecEnabled,
    onTriggerVoice: handleDrumTypingTrigger,
  });

  const hasActiveSteps = voices.some((v) => v.steps.some(Boolean));

  const renderGrooveStrip = () => (
    <div className="wb-drums-grooves">
      <div className="wb-pill-strip">
        {GROOVE_PRESETS.map((g) => (
          <button
            key={g.id}
            type="button"
            className="wb-preset-pill"
            onClick={() => handleApplyGroove(g.id)}
          >
            {g.label}
          </button>
        ))}
      </div>
      <div className="wb-pill-strip">
        {(['matrix', 'pads', 'euclid'] as const).map((m) => (
          <button
            key={m}
            type="button"
            className={`wb-btn-xs ${subMode === m ? 'is-cyan' : ''}`}
            onClick={() => setSubMode(m)}
          >
            {m === 'matrix' ? '16-STEP' : m === 'pads' ? '16 PADS' : 'EUCLID'}
          </button>
        ))}
      </div>
    </div>
  );

  const renderMatrixBody = () => (
    <div data-guide="drums.steps" className="sequencer-grid wb-seq-grid">
      <div className="sequencer-scale-row">
        <div className="sequencer-scale-spacer">VOICE / PAD</div>
        <div className="sequencer-steps-scale">
          {Array.from({ length: visibleStepCount }).map((_, offset) => {
            const stepIdx = pageStart + offset;
            const isBarBeat = stepIdx % 4 === 0;
            const isCurrent =
              (isPlaying && activeStep === stepIdx) ||
              (!isPlaying && isKeyRecEnabled && stepCursor === stepIdx);
            return (
              <div
                key={stepIdx}
                className={`sequencer-step-num ${isBarBeat ? 'bar-beat' : ''} ${isCurrent ? 'current' : ''}`}
                onClick={() => setStepCursor(stepIdx)}
              >
                {stepIdx + 1}
              </div>
            );
          })}
        </div>
      </div>

      <div className="sequencer-lanes-list">
        {voices.map((voice, voiceIdx) => {
          const keycap = getDrumKeycap(voiceIdx);
          const isHeld = heldVoices.has(voiceIdx);
          return (
            <div key={voice.name} className="sequencer-voice-row">
              <div
                className={`sequencer-voice-strip ${isHeld ? 'active' : ''}`}
                onClick={() => {
                  setPreviewVoiceIdx(voiceIdx);
                  handleVoiceAudition(voiceIdx);
                }}
              >
                <div className="sequencer-voice-badge-wrap">
                  {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                  <span className="sequencer-voice-badge">{voice.name}</span>
                </div>
                <Volume2 size={11} className="sequencer-voice-icon" />
              </div>

              <div className="sequencer-steps-row">
                {Array.from({ length: visibleStepCount }).map((_, offset) => {
                  const stepIdx = pageStart + offset;
                  const isActive = Boolean(voice.steps[stepIdx]);
                  const isMeasureStart = stepIdx % 4 === 0;
                  const isCurrent = isPlaying && activeStep === stepIdx;
                  const isCursor = !isPlaying && isKeyRecEnabled && stepCursor === stepIdx;
                  const measureIdx = Math.floor(stepIdx / 4);
                  const isAlternatingMeasure = measureIdx % 2 === 1;

                  return (
                    <button
                      key={stepIdx}
                      type="button"
                      className={`sequencer-step-pad ${isActive ? 'active' : ''} ${isMeasureStart ? 'measure-start' : ''} ${isAlternatingMeasure ? 'alt-measure' : ''} ${isCurrent || isCursor ? 'playhead-active' : ''}`}
                      onClick={() => handleStepClick(voiceIdx, stepIdx)}
                      aria-pressed={isActive}
                      aria-label={`${voice.name} step ${stepIdx + 1}`}
                    >
                      <div className="sequencer-pad-led" />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  const render16Pads = () => (
    <div className="wb-pads-16-grid">
      {PAD_16_VOICES.map((pad, idx) => (
        <button
          key={pad.id}
          type="button"
          className={`wb-drum-pad-16 ${activePadId === pad.id ? 'is-hit' : ''}`}
          style={{ '--pad-color': pad.color } as React.CSSProperties}
          onPointerDown={() => handleTriggerPad(pad.id)}
        >
          <span className="wb-pad-idx">{idx + 1}</span>
          <span className="wb-pad-lbl">{pad.label}</span>
        </button>
      ))}
    </div>
  );

  const renderEuclidRing = () => {
    const pattern = computeEuclidean(euclidHits, totalSteps, euclidRot);
    const radius = 56;
    const cx = 74;
    const cy = 74;
    const activeCoords: Array<{ x: number; y: number }> = [];

    return (
      <div className="wb-euclid-view">
        <svg className="wb-euclid-svg" viewBox="0 0 148 148" aria-label="Euclidean rhythm ring">
          <circle cx={cx} cy={cy} r={radius} fill="none" stroke="#1e2d26" strokeWidth="1.5" />
          {pattern.map((on, i) => {
            const angle = (i / totalSteps) * Math.PI * 2 - Math.PI / 2;
            const x = cx + Math.cos(angle) * radius;
            const y = cy + Math.sin(angle) * radius;
            if (on) activeCoords.push({ x, y });
            const isNow = isPlaying && activeStep === i;
            return (
              <circle
                key={i}
                cx={x}
                cy={y}
                r={on ? 5.5 : 3}
                fill={isNow ? '#ffb700' : on ? '#00ff41' : '#1b2620'}
                stroke={on ? '#00ccff' : '#2c3d34'}
                strokeWidth="1"
              />
            );
          })}
          {activeCoords.length > 1 && (
            <polygon
              points={activeCoords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
              fill="rgba(0, 255, 65, 0.12)"
              stroke="#00ff41"
              strokeWidth="1.5"
            />
          )}
          <text x={cx} y={cy - 4} textAnchor="middle" fill="#00ff41" fontSize="13" fontWeight="900">
            E({euclidHits},{totalSteps})
          </text>
          <text x={cx} y={cy + 12} textAnchor="middle" fill="#86998f" fontSize="12" fontWeight="700">
            {activePreviewVoice?.name || 'KICK'}
          </text>
        </svg>

        <div className="wb-euclid-controls">
          <div className="wb-pill-strip">
            {voices.map((v, idx) => (
              <button
                key={v.name}
                type="button"
                className={`wb-preset-pill ${idx === safeVoiceIdx ? 'active' : ''}`}
                onClick={() => setPreviewVoiceIdx(idx)}
              >
                {v.name}
              </button>
            ))}
          </div>
          <label className="wb-euclid-slider-row">
            <span>HITS ({euclidHits})</span>
            <input
              type="range"
              min={0}
              max={totalSteps}
              step={1}
              value={euclidHits}
              onChange={(e) => {
                const next = parseInt(e.target.value, 10);
                setEuclidHits(next);
                if (sequencerTrack) {
                  handleApplyEuclidean(safeVoiceIdx, next, euclidRot);
                }
              }}
            />
          </label>
          <label className="wb-euclid-slider-row">
            <span>ROTATE ({euclidRot})</span>
            <input
              type="range"
              min={0}
              max={totalSteps - 1}
              step={1}
              value={euclidRot}
              onChange={(e) => {
                const next = parseInt(e.target.value, 10);
                setEuclidRot(next);
                if (sequencerTrack) {
                  handleApplyEuclidean(safeVoiceIdx, euclidHits, next);
                }
              }}
            />
          </label>
          <button
            type="button"
            className="wb-btn-xs is-green"
            onClick={() => handleApplyEuclidean(safeVoiceIdx, euclidHits, euclidRot)}
          >
            APPLY TO {activePreviewVoice?.name || 'KICK'}
          </button>
        </div>
      </div>
    );
  };

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      clearDraftPreview(DRAFT_DRUMS_PREVIEW_ID);
      dawEngine.pauseTransport();
      return;
    }
    if (sequencerTrack) {
      dawEngine.scheduleTrack(sequencerTrack);
      previewDrumsLayer({
        trackId: sequencerTrack.id,
        voices,
        bpm,
        durationSec: duration || 60,
      });
    } else if (subMode === 'euclid') {
      const draftEuclid = computeEuclidean(euclidHits, totalSteps, euclidRot);
      const draftVoices = voices.map((v, idx) => (idx === safeVoiceIdx ? { ...v, steps: draftEuclid } : v));
      previewDrumsLayer({
        voices: draftVoices,
        bpm,
        durationSec: duration || 60,
      });
    } else {
      void dawEngine.init().catch(() => {});
    }
    void dawEngine.startTransport(false);
  }, [isPlaying, sequencerTrack, voices, bpm, duration, subMode, euclidHits, totalSteps, euclidRot, safeVoiceIdx]);

  const renderToolbar = (showVoiceSelect: boolean, inModal = false) => (
    <div className="sequencer-toolbar daw-ui-toolbar">
      <div className="sequencer-meta">
        {!inModal && (
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact={isMobile}
            tooltip="Preview layer"
          />
        )}
        <SynthVersionPills
          track={sequencerTrack}
          variant="instrument"
          guideId="drums.versions"
          label="Drums"
          showOriginal
        />
        <Badge variant="muted" className="wb-drums-lbl-wide">{totalSteps} STEPS</Badge>
        {stepPageCount > 1 && (
          <div className="pianoroll-octave-picker">
            <button
              type="button"
              className="pianoroll-mini-btn"
              disabled={safePage <= 0}
              onClick={() => setStepPage((p) => Math.max(0, p - 1))}
              aria-label="Previous steps"
            >
              <ChevronLeft size={12} />
            </button>
            <span className="pianoroll-octave-val">
              {pageStart + 1}–{pageEnd}
            </span>
            <button
              type="button"
              className="pianoroll-mini-btn"
              disabled={safePage >= stepPageCount - 1}
              onClick={() => setStepPage((p) => Math.min(stepPageCount - 1, p + 1))}
              aria-label="Next steps"
            >
              <ChevronRight size={12} />
            </button>
          </div>
        )}
        {showVoiceSelect && voices.length > 0 && (
          <Select
            value={String(safeVoiceIdx)}
            onValueChange={(v) => {
              const idx = parseInt(v, 10);
              setPreviewVoiceIdx(idx);
              handleVoiceAudition(idx);
            }}
          >
            <SelectTrigger
              className="toolbox-text-input toolbox-select-compact daw-select daw-ui-select select-field-trigger"
              aria-label="Drum voice lane"
            >
              <span>
                {voices[safeVoiceIdx]?.name.toUpperCase()} ({voices[safeVoiceIdx]?.steps.filter(Boolean).length ?? 0})
              </span>
              <ChevronDown size={11} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent sheetTitle="DRUM VOICE LANE">
              {voices.map((v, idx) => (
                <SelectItem key={v.name} value={String(idx)}>
                  {v.name.toUpperCase()} ({v.steps.filter(Boolean).length})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      <div data-guide="drums.edit-actions" className="sequencer-controls-cluster">
        {!showVoiceSelect && (
          <button
            type="button"
            data-guide="drums.pad-record"
            className={`daw-ui-btn daw-keyrec-btn ${isKeyRecEnabled ? 'active' : ''}`}
            onClick={() => setIsKeyRecEnabled((v) => !v)}
          >
            <Disc size={11} />
            <span>
              {inline && !inModal
                ? `REC ${isKeyRecEnabled ? `S${(isPlaying ? activeStep : stepCursor) + 1}` : 'OFF'}`
                : `PAD REC ${isKeyRecEnabled ? `• S${(isPlaying ? activeStep : stepCursor) + 1}` : 'OFF'}`}
            </span>
          </button>
        )}

        <Tooltip title="Randomize drum steps">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn wb-drums-icon-action"
            aria-label="Randomize drum steps"
            onClick={() => {
              const target = ensureDrumTrack();
              randomizeSequencerSteps(target.id, 0.25);
            }}
          >
            <Shuffle size={11} />
            <span className="daw-btn-label wb-drums-lbl-wide">RANDOMIZE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear all steps">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn danger wb-drums-icon-action"
            disabled={!sequencerTrack || !hasActiveSteps}
            onClick={() => sequencerTrack && clearSequencerSteps(sequencerTrack.id)}
            aria-label="Clear all steps"
          >
            <Trash2 size={11} />
          </Button>
        </Tooltip>

        {inline && (
          <Tooltip title="Expand Drum Matrix">
            <button
              type="button"
              className="wb-btn-xs wb-drums-icon-action"
              aria-label="Expand Drum Matrix"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={10} />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const renderModal = () => (
    <Modal
      guideOwner="drums"
      guideAnchor="drums.matrix"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`16-STEP DRUM MATRIX • ${(sequencerTrack?.name || 'DRUMS').toUpperCase()}`}
      headerMeta={
        <InstrumentPlayButton isPlaying={isPlaying} onToggle={handleTogglePlay} shortcut="Space" />
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        {renderToolbar(false, true)}
        {renderGrooveStrip()}
        {subMode === 'matrix' ? renderMatrixBody() : subMode === 'pads' ? render16Pads() : renderEuclidRing()}
        <div className="sequencer-footer daw-qwerty-hint">
          <span className="sequencer-hint">
            <strong>QWERTY PADS:</strong> Keys <kbd>1</kbd>–<kbd>5</kbd> or <kbd>Q</kbd> <kbd>W</kbd> <kbd>E</kbd> <kbd>R</kbd> <kbd>T</kbd> Trigger &amp; Record Voices
          </span>
          <span className="sequencer-hint">
            <kbd>←</kbd>/<kbd>→</kbd> Move Step Cursor ({stepCursor + 1}/{totalSteps})
          </span>
        </div>
      </div>
    </Modal>
  );

  if (!sequencerTrack) {
    return (
      <div className="sequencer-wrap wb-inst-item">
        <EmptyInstrumentCard
          classPrefix="sequencer"
          icon={<Drum size={16} />}
          title="Drums"
          description="Create a 16-step drum track to program kicks, snares & percussion."
          qwertyHint="with pads or keyboard"
          fullLabel="CREATE DRUMS TRACK"
          shortLabel="CREATE"
          guideId="drums.create"
          onCreate={() => setIsModalOpen(true)}
        />
        {renderModal()}
      </div>
    );
  }

  const activeHits = voices.reduce((acc, v) => acc + v.steps.filter(Boolean).length, 0);
  return (
    <div className="sequencer-wrap wb-inst-item">
      <ActiveInstrumentRow
        classPrefix="sequencer"
        icon={<Drum size={16} />}
        title="Drums"
        summary={`${activeHits} ${activeHits === 1 ? 'hit' : 'hits'} · ${voices.length} voices · ${totalSteps} steps`}
        ctaFull="OPEN DRUMS"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills
            track={sequencerTrack}
            variant="instrument"
            guideId="drums.versions"
            label="Drums"
            showOriginal
          />
        }
        previewAction={
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact
            tooltip="Preview Drums layer"
          />
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};
