import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Disc,
  Magnet,
  Maximize2,
  Trash2,
  createLucideIcon,
} from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack, PianoRollNote } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { PIANO_STEPS } from '@/lib/daw/notes';
import { getKeycapForPitch } from '@/lib/daw/keymap';
import { usePianoMusicalTyping } from '@/hooks/use-typing';
import { useMobile } from '@/hooks/use-viewport';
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

const EMPTY_NOTES: PianoRollNote[] = [];
const STEPS_PER_BAR = 16;
const BAR_COUNT = Math.max(1, Math.ceil(PIANO_STEPS / STEPS_PER_BAR));
const NOTE_NAMES = ['B', 'A#', 'A', 'G#', 'G', 'F#', 'F', 'E', 'D#', 'D', 'C#', 'C'];
const CHROMATIC = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const QUICK_PREVIEW_NOTES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];

const GRID_DIVISIONS = [
  { label: '1/4', steps: 4 },
  { label: '1/8', steps: 2 },
  { label: '1/16', steps: 1 },
  { label: '1/32', steps: 0.5 },
];

export const Key = createLucideIcon('Key', [
  ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 1, key: 'keys' }],
  ['path', { d: 'M9 3v18M15 3v18', key: 'white' }],
  ['path', { d: 'M7 3h4v10H7ZM13 3h4v10h-4Z', fill: 'currentColor', stroke: 'none', key: 'black' }],
]);

export interface KeysProps {
  track?: DAWTrack;
}

const pitchToMidi = (pitch: string): number => {
  const octave = parseInt(pitch.slice(-1), 10);
  const note = pitch.slice(0, -1);
  const noteIdx = CHROMATIC.indexOf(note);
  return (octave + 1) * 12 + (noteIdx >= 0 ? noteIdx : 0);
};

export const Keys: React.FC<KeysProps> = ({ track }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const addTrack = useDawStore((s) => s.addTrack);
  const addPianoRollNote = useDawStore((s) => s.addPianoRollNote);
  const removePianoRollNote = useDawStore((s) => s.removePianoRollNote);
  const clearPianoRollNotes = useDawStore((s) => s.clearPianoRollNotes);
  const quantizePianoRoll = useDawStore((s) => s.quantizePianoRoll);

  const isMobile = useMobile();

  const pianoTrack =
    (track && track.type === 'pianoroll' ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && t.type === 'pianoroll') ||
    tracks.find((t) => t.type === 'pianoroll');

  const [baseOctave, setBaseOctave] = useState<number>(3);
  const [mobileOctave, setMobileOctave] = useState<number>(4);
  const [barPage, setBarPage] = useState<number>(0);
  const [selectedGrid, setSelectedGrid] = useState<number>(1);
  const [velocity, setVelocity] = useState<number>(0.85);
  const [activeAuditionPitch, setActiveAuditionPitch] = useState<string | null>(null);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'pianoroll',
    ownerId: 'keys',
    trackId: pianoTrack?.id,
    createGuideTarget: 'keys.create',
    createDescription: 'Use CREATE KEYS TRACK to add a Keys lane.',
    modalStepIds: ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'],
    focusForStep: (step) => (step.id === 'J1' ? '[data-guide="keys.note-grid"] button' : undefined),
  });

  useEffect(() => {
    const cursorBar = Math.min(BAR_COUNT - 1, Math.floor(stepCursor / STEPS_PER_BAR));
    setBarPage((prev) => (prev === cursorBar ? prev : cursorBar));
  }, [stepCursor]);

  const pitches = useMemo(() => {
    const list: string[] = [];
    const highOct = isMobile ? mobileOctave : baseOctave + 1;
    const lowOct = isMobile ? mobileOctave : baseOctave;
    for (let oct = highOct; oct >= lowOct; oct--) {
      for (const name of NOTE_NAMES) {
        list.push(`${name}${oct}`);
      }
    }
    return list;
  }, [isMobile, mobileOctave, baseOctave]);

  const barStart = barPage * STEPS_PER_BAR;
  const barEnd = Math.min(PIANO_STEPS, barStart + STEPS_PER_BAR);
  const visibleStepCount = Math.max(1, barEnd - barStart);
  const notes = pianoTrack?.pianoRollNotes ?? EMPTY_NOTES;

  const visibleNotes = useMemo(
    () =>
      notes.filter((n) => n.startTime + n.duration > barStart && n.startTime < barEnd),
    [notes, barStart, barEnd],
  );

  const ensurePianoTrack = useCallback(
    () => pianoTrack ?? addTrack('pianoroll', 'Keys', { openModal: false }),
    [pianoTrack, addTrack],
  );

  const handleKeyAudition = useCallback(
    (pitch: string) => {
      setActiveAuditionPitch(pitch);
      void dawEngine.playNote(pitch, '8n', velocity, pianoTrack?.id ?? 'synth-pianoroll');
      setTimeout(() => setActiveAuditionPitch(null), 220);
    },
    [pianoTrack?.id, velocity],
  );

  const handleCellClick = useCallback(
    (pitch: string, timeStep: number) => {
      setStepCursor(timeStep);
      const existing = notes.find(
        (n) => n.pitch === pitch && Math.floor(n.startTime) === timeStep,
      );

      if (existing && pianoTrack) {
        removePianoRollNote(pianoTrack.id, existing.id);
      } else {
        const target = ensurePianoTrack();
        void dawEngine.playNote(pitch, '8n', velocity, target.id);
        addPianoRollNote(target.id, {
          pitch,
          midi: pitchToMidi(pitch),
          startTime: timeStep,
          duration: selectedGrid,
          velocity,
        });
      }
    },
    [pianoTrack, ensurePianoTrack, notes, removePianoRollNote, velocity, addPianoRollNote, selectedGrid],
  );

  const handleMusicalTypingTrigger = useCallback(
    (pitch: string, shouldRecord: boolean) => {
      handleKeyAudition(pitch);
      if (shouldRecord) {
        const step = Math.min(PIANO_STEPS - 1, Math.max(0, Math.floor(stepCursor)));
        const existing = notes.find(
          (n) => n.pitch === pitch && Math.floor(n.startTime) === step,
        );
        if (!existing) {
          const target = ensurePianoTrack();
          addPianoRollNote(target.id, {
            pitch,
            midi: pitchToMidi(pitch),
            startTime: step,
            duration: selectedGrid,
            velocity,
          });
        }
        const advance = Math.max(1, Math.round(selectedGrid));
        setStepCursor((prev) => (prev + advance) % PIANO_STEPS);
      }
    },
    [ensurePianoTrack, handleKeyAudition, stepCursor, notes, addPianoRollNote, selectedGrid, velocity],
  );

  const { heldPitches } = usePianoMusicalTyping({
    enabled: isModalOpen,
    baseOctave,
    setBaseOctave,
    velocity,
    setVelocity,
    stepCursor,
    setStepCursor,
    maxSteps: PIANO_STEPS,
    stepSize: Math.max(1, Math.round(selectedGrid)),
    onTriggerPitch: handleMusicalTypingTrigger,
    recordEnabled: isKeyRecEnabled,
  });

  const handleOctaveDown = () => {
    if (isMobile) {
      setMobileOctave((o) => Math.max(1, o - 1));
    } else {
      setBaseOctave((o) => Math.max(1, o - 1));
    }
  };

  const handleOctaveUp = () => {
    if (isMobile) {
      setMobileOctave((o) => Math.min(7, o + 1));
    } else {
      setBaseOctave((o) => Math.min(6, o + 1));
    }
  };

  const octaveDownDisabled = isMobile ? mobileOctave <= 1 : baseOctave <= 1;
  const octaveUpDisabled = isMobile ? mobileOctave >= 7 : baseOctave >= 6;
  const octaveLabel = isMobile
    ? `C${mobileOctave}–B${mobileOctave}`
    : `C${baseOctave}–B${baseOctave + 1}`;
  const previewOctave = isMobile ? mobileOctave : baseOctave;

  const renderToolbar = (inModal = false) => (
    <div className={`pianoroll-toolbar daw-ui-toolbar ${inModal ? 'is-modal-toolbar' : ''}`}>
      <SynthVersionPills
        track={pianoTrack}
        variant="instrument"
        guideId="keys.versions"
        label="Keys"
      />

      <div className="pianoroll-controls-cluster">
        <div className="pianoroll-octave-picker">
          <Tooltip title="Octave Down (Key: Z)">
            <button
              type="button"
              className="pianoroll-mini-btn"
              disabled={octaveDownDisabled}
              onClick={handleOctaveDown}
              aria-label="Octave down"
            >
              <ChevronDown size={12} />
            </button>
          </Tooltip>
          <span className="pianoroll-octave-val">{octaveLabel}</span>
          <Tooltip title="Octave Up (Key: X)">
            <button
              type="button"
              className="pianoroll-mini-btn"
              disabled={octaveUpDisabled}
              onClick={handleOctaveUp}
              aria-label="Octave up"
            >
              <ChevronUp size={12} />
            </button>
          </Tooltip>
        </div>

        {inModal && BAR_COUNT > 1 && (
          <div className="pianoroll-octave-picker">
            <Tooltip title="Previous Bar">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={barPage <= 0}
                onClick={() => setBarPage((p) => Math.max(0, p - 1))}
                aria-label="Previous bar"
              >
                <ChevronLeft size={12} />
              </button>
            </Tooltip>
            <span className="pianoroll-octave-val">
              BAR {barPage + 1}/{BAR_COUNT}
            </span>
            <Tooltip title="Next Bar">
              <button
                type="button"
                className="pianoroll-mini-btn"
                disabled={barPage >= BAR_COUNT - 1}
                onClick={() => setBarPage((p) => Math.min(BAR_COUNT - 1, p + 1))}
                aria-label="Next bar"
              >
                <ChevronRight size={12} />
              </button>
            </Tooltip>
          </div>
        )}

        <Tooltip title="Step Division" description="Grid note length and quantization division">
          <Select value={String(selectedGrid)} onValueChange={(v) => setSelectedGrid(parseFloat(v))}>
            <SelectTrigger
              className="toolbox-text-input toolbox-select-compact pianoroll-grid-select daw-select daw-ui-select select-field-trigger"
              data-guide="keys.note-options"
              aria-label="Note division"
            >
              <span>{GRID_DIVISIONS.find((g) => g.steps === selectedGrid)?.label ?? '1/16'}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent sheetTitle="NOTE DIVISION">
              {GRID_DIVISIONS.map((g) => (
                <SelectItem key={g.label} value={String(g.steps)}>
                  {g.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Tooltip>

        <Tooltip title="Note Velocity (Keys: C / V)" description="Default velocity for newly placed notes">
          <Select value={String(velocity)} onValueChange={(v) => setVelocity(parseFloat(v))}>
            <SelectTrigger
              className="toolbox-text-input toolbox-select-compact pianoroll-vel-select daw-select daw-ui-select select-field-trigger"
              aria-label="Note velocity"
            >
              <span>VEL {Math.round(velocity * 100)}%</span>
              <ChevronDown size={11} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent sheetTitle="NOTE VELOCITY">
              {[0.25, 0.5, 0.75, 0.85, 0.9, 1.0].map((v) => (
                <SelectItem key={v} value={String(v)}>
                  VEL {Math.round(v * 100)}%
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Tooltip>

        {inModal && (
          <Tooltip
            title="Computer Keyboard Step Recording"
            description="When active, typing laptop keys [A–'] records notes at the step cursor and advances automatically"
          >
            <button
              type="button"
              data-guide="keys.keyboard-record"
              className={`daw-ui-btn daw-keyrec-btn ${isKeyRecEnabled ? 'active' : ''}`}
              onClick={() => setIsKeyRecEnabled((v) => !v)}
            >
              <Disc size={11} />
              <span>KEY {isKeyRecEnabled ? `S${stepCursor + 1}` : 'OFF'}</span>
            </button>
          </Tooltip>
        )}

        <Tooltip title="Quantize Notes to Selected Division">
          <Button
            size="sm"
            variant="ghost"
            data-guide="keys.edit-actions"
            className="pianoroll-action-btn daw-ui-btn"
            disabled={!pianoTrack || notes.length === 0}
            onClick={() => pianoTrack && quantizePianoRoll(pianoTrack.id, selectedGrid)}
          >
            <Magnet size={12} />
            <span className="daw-btn-label">QUANTIZE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear All Notes">
          <Button
            size="sm"
            variant="ghost"
            className="pianoroll-action-btn daw-ui-btn danger"
            disabled={!pianoTrack || notes.length === 0}
            onClick={() => pianoTrack && clearPianoRollNotes(pianoTrack.id)}
            aria-label="Clear notes"
          >
            <Trash2 size={12} />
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
    if (pianoTrack) {
      dawEngine.scheduleTrack(pianoTrack);
    }
    void dawEngine.startTransport(false);
  }, [isPlaying, pianoTrack]);

  const renderModal = () => (
    <Modal
      guideOwner="keys"
      guideAnchor="keys.roll"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`PIANO ROLL • ${(pianoTrack?.name || 'KEYS').toUpperCase()}`}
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
        {renderToolbar(true)}

        <div className="pianoroll-body">
          <div className="pianoroll-keys-gutter" data-keys-gutter="true">
            {pitches.map((pitch) => {
              const isAccidental = pitch.includes('#');
              const isAuditioning = activeAuditionPitch === pitch || heldPitches.has(pitch);
              const keycap = getKeycapForPitch(pitch, baseOctave);
              return (
                <Tooltip
                  key={pitch}
                  title={keycap ? `Play ${pitch} (Laptop Key: [${keycap}])` : `Play ${pitch}`}
                  className="pianoroll-key-wrap"
                >
                  <div
                    className={`pianoroll-key ${isAccidental ? 'accidental' : 'natural'} ${isAuditioning ? 'active' : ''}`}
                    onClick={() => handleKeyAudition(pitch)}
                  >
                    {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                    <span className="pianoroll-key-label">{pitch}</span>
                  </div>
                </Tooltip>
              );
            })}
          </div>

          <div className="pianoroll-grid-scroll">
            <div data-guide="keys.note-grid" className="pianoroll-grid-content">
              {pitches.map((pitch) => {
                const isAccidental = pitch.includes('#');
                return (
                  <div
                    key={pitch}
                    className={`pianoroll-pitch-row ${isAccidental ? 'accidental' : 'natural'}`}
                  >
                    {Array.from({ length: visibleStepCount }).map((_, offset) => {
                      const stepIdx = barStart + offset;
                      const isQuarter = stepIdx % 4 === 0;
                      const isCursorStep = isKeyRecEnabled && stepIdx === stepCursor;
                      return (
                        <button
                          type="button"
                          aria-label={`Add ${pitch} at step ${stepIdx + 1}`}
                          key={stepIdx}
                          className={`pianoroll-grid-cell ${isQuarter ? 'quarter-beat' : ''} ${isCursorStep ? 'cursor-step' : ''}`}
                          onClick={() => handleCellClick(pitch, stepIdx)}
                        />
                      );
                    })}
                  </div>
                );
              })}

              {visibleNotes.map((n) => {
                const pitchIdx = pitches.indexOf(n.pitch);
                if (pitchIdx === -1) return null;

                const rowHeightPct = 100 / pitches.length;
                const topPct = pitchIdx * rowHeightPct;
                const clampedStart = Math.max(n.startTime, barStart);
                const clampedEnd = Math.min(n.startTime + n.duration, barEnd);
                const leftPct = ((clampedStart - barStart) / visibleStepCount) * 100;
                const widthPct = Math.max(
                  3,
                  ((clampedEnd - clampedStart) / visibleStepCount) * 100,
                );

                return (
                  <Tooltip
                    key={n.id}
                    title={`${n.pitch} (Step ${n.startTime + 1}, Length ${n.duration}) - Click to delete`}
                    className="pianoroll-note-wrap"
                    style={{
                      '--note-top': `${topPct}%`,
                      '--note-left': `${leftPct}%`,
                      '--note-w': `${widthPct}%`,
                      '--note-h': `${rowHeightPct}%`,
                    } as React.CSSProperties}
                  >
                    <button
                      type="button"
                      aria-label={`Remove ${n.pitch} at step ${n.startTime + 1}`}
                      className="pianoroll-note-item"
                      style={{
                        '--note-opacity': 0.4 + (n.velocity || 0.8) * 0.6,
                      } as React.CSSProperties}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (pianoTrack) removePianoRollNote(pianoTrack.id, n.id);
                      }}
                    >
                      <span className="pianoroll-note-label">{n.pitch}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        </div>

        <div className="pianoroll-footer daw-qwerty-hint">
          <span className="pianoroll-hint">
            <strong>QWERTY SYNTH:</strong> Home Row <kbd>A</kbd>–<kbd>&apos;</kbd> White Keys • Top Row <kbd>W</kbd> <kbd>E</kbd> <kbd>T</kbd> <kbd>Y</kbd> <kbd>U</kbd> <kbd>O</kbd> <kbd>P</kbd> Black Keys
          </span>
          <span className="pianoroll-hint">
            <kbd>Z</kbd>/<kbd>X</kbd> Octave • <kbd>C</kbd>/<kbd>V</kbd> Velocity • <kbd>←</kbd>/<kbd>→</kbd> Step Cursor ({stepCursor + 1}/{PIANO_STEPS})
          </span>
        </div>
      </div>
    </Modal>
  );

  if (!pianoTrack) {
    return (
      <div className="pianoroll-wrap">
        <EmptyInstrumentCard
          classPrefix="pianoroll"
          icon={<Key size={22} />}
          title="Keys Synth"
          description="Create a polyphonic synth track to compose melodies & chords."
          qwertyHint="with mouse or keyboard"
          fullLabel="CREATE KEYS TRACK"
          shortLabel="CREATE"
          guideId="keys.create"
          onCreate={() => setIsModalOpen(true)}
        />
        {renderModal()}
      </div>
    );
  }

  return (
    <div className="pianoroll-wrap daw-compact-instrument-deck">
      {renderToolbar(false)}

      <div className="daw-instrument-preview-row">
        <Tooltip
          title="Click to open full Piano Roll"
          className="daw-preview-grow-wrap"
        >
          <div
            className="daw-instrument-preview-viz"
            onClick={() => setIsModalOpen(true)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setIsModalOpen(true);
              }
            }}
          >
            <span className="daw-instrument-preview-badge">
              {notes.length} {notes.length === 1 ? 'NOTE' : 'NOTES'}
            </span>

            <div className="daw-instrument-preview-steps" onClick={(e) => e.stopPropagation()}>
              {QUICK_PREVIEW_NOTES.map((noteName) => {
                const pitch = `${noteName}${previewOctave}`;
                const hasNote = notes.some((n) => n.pitch === pitch);
                const isAuditioning = activeAuditionPitch === pitch || heldPitches.has(pitch);
                return (
                  <Tooltip key={pitch} title={`Audition ${pitch}`}>
                    <button
                      type="button"
                      className={`pianoroll-mini-btn ${hasNote || isAuditioning ? 'active' : ''}`}
                      onClick={() => handleKeyAudition(pitch)}
                    >
                      {pitch}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        </Tooltip>

        <button
          type="button"
          className="daw-expand-modal-btn"
          onClick={() => setIsModalOpen(true)}
        >
          <Maximize2 size={12} />
          <span>OPEN KEYS EDITOR</span>
        </button>
      </div>

      {renderModal()}
    </div>
  );
};
