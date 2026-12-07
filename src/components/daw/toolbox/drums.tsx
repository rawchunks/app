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
import { DEFAULT_SEQUENCER_VOICES, useDawStore } from '@/lib/daw/store';
import {
  isTrackSynthModified,
  type DAWTrack,
  type SequencerVoice,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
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
  EmptyInstrumentCard,
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
} from './shared';

const EMPTY_VOICES: SequencerVoice[] = DEFAULT_SEQUENCER_VOICES;

export interface DrumsProps {
  track?: DAWTrack;
}

const isExplicitDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' || Boolean(t.sequencerVoices && t.sequencerVoices.length > 0);

const isPopulatedStoreDrumTrack = (t: DAWTrack) =>
  t.type === 'sequencer' ||
  (Boolean(t.sequencerVoices && t.sequencerVoices.length > 0) && isTrackSynthModified(t));

export const Drums: React.FC<DrumsProps> = ({ track }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const toggleSequencerStep = useDawStore((s) => s.toggleSequencerStep);
  const clearSequencerSteps = useDawStore((s) => s.clearSequencerSteps);
  const randomizeSequencerSteps = useDawStore((s) => s.randomizeSequencerSteps);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const sequencerSteps = useDawStore((s) => s.sequencerSteps);

  const isMobile = useMobile();

  const [previewVoiceIdx, setPreviewVoiceIdx] = useState<number>(0);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);
  const [stepPage, setStepPage] = useState<number>(0);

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
    enabled: isModalOpen,
    stepCursor,
    setStepCursor,
    maxSteps: totalSteps,
    recordEnabled: isKeyRecEnabled,
    onTriggerVoice: handleDrumTypingTrigger,
  });

  const hasActiveSteps = voices.some((v) => v.steps.some(Boolean));

  const renderToolbar = (showVoiceSelect: boolean) => (
    <div className="sequencer-toolbar daw-ui-toolbar">
      <div className="sequencer-meta">
        <SynthVersionPills
          track={sequencerTrack}
          variant="instrument"
          guideId="drums.versions"
          label="Drums"
          showOriginal
        />
        <Badge variant="muted">{totalSteps} STEPS</Badge>
        {stepPageCount > 1 && (
          <div className="pianoroll-octave-picker">
            <Tooltip title="Previous Steps">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={safePage <= 0}
                onClick={() => setStepPage((p) => Math.max(0, p - 1))}
                aria-label="Previous steps"
              >
                <ChevronLeft size={12} />
              </button>
            </Tooltip>
            <span className="pianoroll-octave-val">
              {pageStart + 1}–{pageEnd}
            </span>
            <Tooltip title="Next Steps">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={safePage >= stepPageCount - 1}
                onClick={() => setStepPage((p) => Math.min(stepPageCount - 1, p + 1))}
                aria-label="Next steps"
              >
                <ChevronRight size={12} />
              </button>
            </Tooltip>
          </div>
        )}
        {showVoiceSelect && voices.length > 0 && (
          <Tooltip title="Quick Lane Selector" description="Select drum voice lane for inline step editing">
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
          </Tooltip>
        )}
      </div>

      <div data-guide="drums.edit-actions" className="sequencer-controls-cluster">
        {!showVoiceSelect && (
          <Tooltip
            title="Computer Keyboard Pad Recording"
            description="When active, pressing laptop keys [1–5] or [Q–T] triggers and toggles drum steps at the cursor/playhead"
          >
            <button
              type="button"
              data-guide="drums.pad-record"
              className={`daw-ui-btn daw-keyrec-btn ${isKeyRecEnabled ? 'active' : ''}`}
              onClick={() => setIsKeyRecEnabled((v) => !v)}
            >
              <Disc size={11} />
              <span>PAD REC {isKeyRecEnabled ? `• S${(isPlaying ? activeStep : stepCursor) + 1}` : 'OFF'}</span>
            </button>
          </Tooltip>
        )}

        <Tooltip title="Randomize Drum Pattern">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn"
            onClick={() => {
              const target = ensureDrumTrack();
              randomizeSequencerSteps(target.id, 0.25);
            }}
          >
            <Shuffle size={11} />
            <span className="daw-btn-label">RANDOMIZE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear All Steps">
          <Button
            size="sm"
            variant="ghost"
            className="sequencer-action-btn daw-ui-btn danger"
            disabled={!sequencerTrack || !hasActiveSteps}
            onClick={() => sequencerTrack && clearSequencerSteps(sequencerTrack.id)}
            aria-label="Clear all steps"
          >
            <Trash2 size={11} />
          </Button>
        </Tooltip>
      </div>
    </div>
  );

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      dawEngine.pauseTransport();
      return;
    }
    if (sequencerTrack) {
      dawEngine.scheduleTrack(sequencerTrack);
    }
    void dawEngine.startTransport(false);
  }, [isPlaying, sequencerTrack]);

  const renderModal = () => (
    <Modal
      guideOwner="drums"
      guideAnchor="drums.matrix"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`16-STEP DRUM MATRIX • ${(sequencerTrack?.name || 'DRUMS').toUpperCase()}`}
      headerMeta={
        <InstrumentPlayButton
          isPlaying={isPlaying}
          onToggle={handleTogglePlay}
          shortcut="Space"
        />
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        {renderToolbar(false)}

        <div data-guide="drums.steps" className="sequencer-grid">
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
                  <Tooltip
                    key={stepIdx}
                    title={`Set step cursor to step ${stepIdx + 1}`}
                    className="sequencer-cell-wrap"
                  >
                    <div
                      className={`sequencer-step-num ${isBarBeat ? 'bar-beat' : ''} ${isCurrent ? 'current' : ''}`}
                      onClick={() => setStepCursor(stepIdx)}
                    >
                      {stepIdx + 1}
                    </div>
                  </Tooltip>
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
                  <Tooltip
                    title={keycap ? `Audition ${voice.name} (Keys: [${keycap}])` : `Audition ${voice.name}`}
                    className="sequencer-voice-wrap"
                  >
                    <div
                      className={`sequencer-voice-strip ${isHeld ? 'active' : ''}`}
                      onClick={() => handleVoiceAudition(voiceIdx)}
                    >
                      <div className="sequencer-voice-badge-wrap">
                        {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                        <span className="sequencer-voice-badge">{voice.name}</span>
                      </div>
                      <Volume2 size={11} className="sequencer-voice-icon" />
                    </div>
                  </Tooltip>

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
                        <Tooltip
                          key={stepIdx}
                          title={`${voice.name} • Step ${stepIdx + 1} ${isActive ? '(Active)' : '(Empty)'}`}
                          className="sequencer-pad-wrap"
                        >
                          <button
                            type="button"
                            className={`sequencer-step-pad ${isActive ? 'active' : ''} ${isMeasureStart ? 'measure-start' : ''} ${isAlternatingMeasure ? 'alt-measure' : ''} ${isCurrent || isCursor ? 'playhead-active' : ''}`}
                            onClick={() => handleStepClick(voiceIdx, stepIdx)}
                            aria-pressed={isActive}
                            aria-label={`${voice.name} step ${stepIdx + 1}`}
                          >
                            <div className="sequencer-pad-led" />
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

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
      <div className="sequencer-wrap">
        <EmptyInstrumentCard
          classPrefix="sequencer"
          icon={<Drum size={22} />}
          title="Drum Machine"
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

  return (
    <div className="sequencer-wrap daw-compact-instrument-deck">
      {renderToolbar(true)}

      <div className="daw-instrument-preview-row">
        <Tooltip
          title="Click steps to toggle active voice or click Open Drum Matrix for all voices"
          className="daw-preview-grow-wrap"
        >
          <div className="daw-instrument-preview-viz">
            {activePreviewVoice && (
              <Tooltip title={`Audition ${activePreviewVoice.name}`}>
                <button
                  type="button"
                  className="daw-instrument-preview-badge"
                  onClick={() => handleVoiceAudition(safeVoiceIdx)}
                >
                  {activePreviewVoice.name.toUpperCase()}
                </button>
              </Tooltip>
            )}

            <div className="daw-instrument-preview-steps">
              {activePreviewVoice
                ? Array.from({ length: visibleStepCount }).map((_, offset) => {
                    const stepIdx = pageStart + offset;
                    const isActive = Boolean(activePreviewVoice.steps[stepIdx]);
                    const isCurrent = isPlaying && activeStep === stepIdx;
                    const isMeasureStart = stepIdx % 4 === 0;
                    return (
                      <Tooltip
                        key={stepIdx}
                        title={`${activePreviewVoice.name} • Step ${stepIdx + 1}`}
                        className="sequencer-pad-wrap"
                      >
                        <button
                          type="button"
                          className={`sequencer-step-pad ${isActive ? 'active' : ''} ${isMeasureStart ? 'measure-start' : ''} ${isCurrent ? 'playhead-active' : ''}`}
                          onClick={() => handleStepClick(safeVoiceIdx, stepIdx)}
                          aria-pressed={isActive}
                          aria-label={`${activePreviewVoice.name} step ${stepIdx + 1}`}
                        >
                          <div className="sequencer-pad-led" />
                        </button>
                      </Tooltip>
                    );
                  })
                : null}
            </div>
          </div>
        </Tooltip>

        <button
          type="button"
          className="daw-expand-modal-btn"
          onClick={() => setIsModalOpen(true)}
        >
          <Maximize2 size={12} />
          <span>OPEN DRUM MATRIX</span>
        </button>
      </div>

      {renderModal()}
    </div>
  );
};
