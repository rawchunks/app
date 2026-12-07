import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Disc,
  Lock,
  Magnet,
  Maximize2,
  Sparkles,
  Trash2,
  Unlock,
  createLucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack, PianoRollNote } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { editingClient } from '@/lib/daw/client';
import { midiHost } from '@/lib/daw/midi';
import { transcribePolyphonicOnnx } from '@/lib/daw/neural';
import { PIANO_STEPS } from '@/lib/daw/notes';
import { getKeycapForPitch } from '@/lib/daw/keymap';
import { getScaleAndChordReference } from '@/lib/daw/strudel/parse';
import { NOTE_TO_SEMITONE, SCALE_INTERVALS, SHARP_NOTES } from '@/lib/audio/theory';
import { usePianoMusicalTyping } from '@/hooks/use-typing';
import { useMobile } from '@/hooks/use-viewport';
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
  DRAFT_KEYS_PREVIEW_ID,
  LayerPreviewButton,
  clearDraftPreview,
  previewKeysLayer,
} from './preview';

const EMPTY_NOTES: PianoRollNote[] = [];
const STEPS_PER_BAR = 16;
const BAR_COUNT = Math.max(1, Math.ceil(PIANO_STEPS / STEPS_PER_BAR));
const NOTE_NAMES = ['B', 'A#', 'A', 'G#', 'G', 'F#', 'F', 'E', 'D#', 'D', 'C#', 'C'];
const CHROMATIC = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NOTE_COLORS = ['#00ff41', '#00ccff', '#ff00a0', '#ffb700'] as const;

const GRID_DIVISIONS = [
  { label: '1/4', steps: 4 },
  { label: '1/8', steps: 2 },
  { label: '1/16', steps: 1 },
  { label: '1/32', steps: 0.5 },
];

const SYNTH_PATCHES = [
  { id: 'rhodes', label: 'WARM RHODES MK2', wave: 'rhodes' },
  { id: 'sawtooth', label: 'ANALOG SAW', wave: 'sawtooth' },
  { id: 'supersaw', label: 'SUPERSAW PAD', wave: 'supersaw' },
  { id: 'square', label: 'SQUARE LEAD', wave: 'square' },
  { id: 'sine', label: 'SUB SINE', wave: 'sine' },
] as const;

export const Key = createLucideIcon('Key', [
  ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 1, key: 'keys' }],
  ['path', { d: 'M9 3v18M15 3v18', key: 'white' }],
  ['path', { d: 'M7 3h4v10H7ZM13 3h4v10h-4Z', fill: 'currentColor', stroke: 'none', key: 'black' }],
]);

export interface KeysProps {
  track?: DAWTrack;
  inline?: boolean;
  scaleLocked?: boolean;
  onToggleScaleLock?: () => void;
}

const pitchToMidi = (pitch: string): number => {
  const octave = parseInt(pitch.slice(-1), 10);
  const note = pitch.slice(0, -1);
  const noteIdx = CHROMATIC.indexOf(note);
  return (octave + 1) * 12 + (noteIdx >= 0 ? noteIdx : 0);
};

const midiToPitch = (midi: number): string => {
  const clamped = Math.max(24, Math.min(96, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
};

function parseKeyScaleSemitones(keyScale = 'C minor'): {
  label: string;
  rootSemi: number;
  intervals: number[];
  semitoneSet: Set<number>;
} {
  const ref = getScaleAndChordReference(keyScale);
  const rootSemi = NOTE_TO_SEMITONE[ref.root.toUpperCase()] ?? 0;
  const intervals = SCALE_INTERVALS[ref.mode] ?? SCALE_INTERVALS.minor;
  const semitoneSet = new Set(intervals.map((iv) => (rootSemi + iv) % 12));
  const label = `${ref.root.toUpperCase()} ${ref.mode === 'minor' ? 'MIN' : 'MAJ'}`;
  return { label, rootSemi, intervals, semitoneSet };
}

function buildStarterNotes(
  kind: 'chords' | 'arp' | 'bass' | 'melody',
  keyScale: string,
  baseOctave: number,
): Array<Omit<PianoRollNote, 'id'>> {
  const { rootSemi, intervals } = parseKeyScaleSemitones(keyScale);
  const deg = (d: number, octOffset = 0) => {
    const wrapped = ((d % intervals.length) + intervals.length) % intervals.length;
    const extraOct = Math.floor(d / intervals.length);
    const midi = (baseOctave + octOffset + extraOct + 1) * 12 + rootSemi + intervals[wrapped];
    return { midi, pitch: midiToPitch(midi) };
  };

  if (kind === 'chords') {
    const roots = [0, 5, 2, 6];
    const out: Array<Omit<PianoRollNote, 'id'>> = [];
    roots.forEach((r, idx) => {
      const start = idx * 4;
      for (const offset of [0, 2, 4, 6]) {
        const n = deg(r + offset, 0);
        out.push({ pitch: n.pitch, midi: n.midi, startTime: start, duration: 4, velocity: 0.78 });
      }
    });
    return out;
  }

  if (kind === 'arp') {
    const pattern = [0, 2, 4, 6, 4, 2, 5, 4, 0, 2, 4, 7, 6, 4, 2, 1];
    return pattern.map((d, idx) => {
      const n = deg(d, 0);
      return { pitch: n.pitch, midi: n.midi, startTime: idx, duration: 1, velocity: idx % 4 === 0 ? 0.92 : 0.72 };
    });
  }

  if (kind === 'bass') {
    const steps = [
      { s: 0, d: 0, len: 3 },
      { s: 3, d: 0, len: 1 },
      { s: 4, d: 5, len: 3 },
      { s: 7, d: 4, len: 1 },
      { s: 8, d: 2, len: 3 },
      { s: 11, d: 2, len: 1 },
      { s: 12, d: 6, len: 2 },
      { s: 14, d: 4, len: 2 },
    ];
    return steps.map((st) => {
      const n = deg(st.d, -1);
      return { pitch: n.pitch, midi: n.midi, startTime: st.s, duration: st.len, velocity: 0.9 };
    });
  }

  // melody
  const phrase = [
    { s: 0, d: 4, len: 2 },
    { s: 2, d: 5, len: 2 },
    { s: 4, d: 6, len: 3 },
    { s: 7, d: 4, len: 1 },
    { s: 8, d: 2, len: 2 },
    { s: 10, d: 4, len: 2 },
    { s: 12, d: 7, len: 2 },
    { s: 14, d: 6, len: 2 },
  ];
  return phrase.map((ph) => {
    const n = deg(ph.d, 1);
    return { pitch: n.pitch, midi: n.midi, startTime: ph.s, duration: ph.len, velocity: 0.85 };
  });
}

export const Keys: React.FC<KeysProps> = ({
  track,
  inline = false,
  scaleLocked: controlledScaleLock,
  onToggleScaleLock,
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const bpm = useDawStore((s) => s.bpm);
  const duration = useDawStore((s) => s.duration);
  const keyScale = useDawStore((s) => s.songScore?.key || s.keyScale || 'C minor');
  const timeSignature = useDawStore((s) => s.timeSignature);
  const addTrack = useDawStore((s) => s.addTrack);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const addPianoRollNote = useDawStore((s) => s.addPianoRollNote);
  const removePianoRollNote = useDawStore((s) => s.removePianoRollNote);
  const clearPianoRollNotes = useDawStore((s) => s.clearPianoRollNotes);
  const quantizePianoRoll = useDawStore((s) => s.quantizePianoRoll);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const isMobile = useMobile();

  const pianoTrack =
    (track && track.type === 'pianoroll' ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && t.type === 'pianoroll') ||
    tracks.find((t) => t.type === 'pianoroll');

  const [baseOctave, setBaseOctave] = useState<number>(3);
  const [singleOctave, setSingleOctave] = useState<number>(4);
  const [barPage, setBarPage] = useState<number>(0);
  const [selectedGrid, setSelectedGrid] = useState<number>(1);
  const [velocity, setVelocity] = useState<number>(0.85);
  const [activeAuditionPitch, setActiveAuditionPitch] = useState<string | null>(null);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);
  const [localScaleLock, setLocalScaleLock] = useState<boolean>(true);
  const [patchId, setPatchId] = useState<string>('rhodes');
  const [transcribing, setTranscribing] = useState<boolean>(false);

  const playheadBarRef = useRef<HTMLDivElement | null>(null);
  const scaleLocked = controlledScaleLock !== undefined ? controlledScaleLock : localScaleLock;
  const toggleScaleLock = onToggleScaleLock ?? (() => setLocalScaleLock((v) => !v));

  const scaleInfo = useMemo(() => parseKeyScaleSemitones(keyScale), [keyScale]);
  const chordRef = useMemo(() => getScaleAndChordReference(keyScale), [keyScale]);

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'pianoroll',
    ownerId: 'keys',
    trackId: pianoTrack?.id,
    createGuideTarget: 'keys.create',
    createDescription: 'Use CREATE KEYS TRACK to add a Keys lane.',
    modalStepIds: ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'],
    focusForStep: (step) => (step.id === 'J1' ? '[data-guide="keys.note-grid"] button' : undefined),
  });

  const isSingleOctaveView = isMobile || (inline && !isModalOpen);

  useEffect(() => {
    const cursorBar = Math.min(BAR_COUNT - 1, Math.floor(stepCursor / STEPS_PER_BAR));
    setBarPage((prev) => (prev === cursorBar ? prev : cursorBar));
  }, [stepCursor]);

  // 120Hz zero-re-render playhead sweep inside inline piano roll
  useEffect(() => {
    if (!inline) return;
    const stepSec = 60 / Math.max(30, bpm) / 4;
    const loopDur = PIANO_STEPS * stepSec;
    return dspHost.subscribeTime((sec) => {
      const el = playheadBarRef.current;
      if (!el) return;
      const loopPos = ((sec % loopDur) + loopDur) % loopDur;
      const curStep = loopPos / stepSec;
      const barStart = barPage * STEPS_PER_BAR;
      const rel = (curStep - barStart) / STEPS_PER_BAR;
      if (rel >= 0 && rel <= 1) {
        el.style.opacity = '1';
        el.style.left = `${(rel * 100).toFixed(2)}%`;
      } else {
        el.style.opacity = '0';
      }
    });
  }, [inline, bpm, barPage]);

  const pitches = useMemo(() => {
    const list: string[] = [];
    const highOct = isSingleOctaveView ? singleOctave : baseOctave + 1;
    const lowOct = isSingleOctaveView ? singleOctave : baseOctave;
    for (let oct = highOct; oct >= lowOct; oct--) {
      for (const name of NOTE_NAMES) {
        list.push(`${name}${oct}`);
      }
    }
    return list;
  }, [isSingleOctaveView, singleOctave, baseOctave]);

  const barStart = barPage * STEPS_PER_BAR;
  const barEnd = Math.min(PIANO_STEPS, barStart + STEPS_PER_BAR);
  const visibleStepCount = Math.max(1, barEnd - barStart);
  const notes = pianoTrack?.pianoRollNotes ?? EMPTY_NOTES;

  const visibleNotes = useMemo(
    () => notes.filter((n) => n.startTime + n.duration > barStart && n.startTime < barEnd),
    [notes, barStart, barEnd],
  );

  const ensurePianoTrack = useCallback(
    () => pianoTrack ?? addTrack('pianoroll', 'Keys', { openModal: false }),
    [pianoTrack, addTrack],
  );

  const activeWave = useMemo(
    () => SYNTH_PATCHES.find((p) => p.id === patchId)?.wave ?? 'rhodes',
    [patchId],
  );

  const handlePatchChange = useCallback(
    (nextPatchId: string) => {
      setPatchId(nextPatchId);
      const wave = SYNTH_PATCHES.find((p) => p.id === nextPatchId)?.wave ?? 'rhodes';
      // Sync synth waveform onto existing track only (never eagerly create a ghost track!)
      if (pianoTrack) {
        const existingSynth = (pianoTrack.devices ?? []).find((d) => d.kind === 'synth');
        if (existingSynth) {
          updateTrackDevice(pianoTrack.id, existingSynth.id, { params: { waveform: wave } });
        } else {
          const created = addTrackDevice(pianoTrack.id, 'synth');
          updateTrackDevice(pianoTrack.id, created.id, { params: { waveform: wave } });
        }
        previewKeysLayer({
          trackId: pianoTrack.id,
          notes: pianoTrack.pianoRollNotes ?? EMPTY_NOTES,
          wave,
          bpm,
          keyScale,
          durationSec: duration || 60,
        });
      }
    },
    [pianoTrack, addTrackDevice, updateTrackDevice, bpm, keyScale, duration],
  );

  useEffect(() => () => clearDraftPreview(DRAFT_KEYS_PREVIEW_ID), []);

  const handleKeyAudition = useCallback(
    (pitch: string) => {
      setActiveAuditionPitch(pitch);
      const targetId = pianoTrack?.id ?? DRAFT_KEYS_PREVIEW_ID;
      void dawEngine
        .init()
        .then(() => {
          dspHost.triggerSynthNote(targetId, {
            midi: pitchToMidi(pitch),
            velocity,
            durationSec: 0.32,
            wave: activeWave,
          });
        })
        .catch(() => {});
      setTimeout(() => setActiveAuditionPitch(null), 220);
    },
    [pianoTrack?.id, velocity, activeWave],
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

  const handleUpdateNoteVelocity = useCallback(
    (noteId: string, nextVel: number) => {
      if (!pianoTrack) return;
      const clamped = Math.max(0.1, Math.min(1, Number(nextVel.toFixed(2))));
      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === pianoTrack.id && t.pianoRollNotes
            ? {
                ...t,
                isWip: true,
                pianoRollNotes: t.pianoRollNotes.map((n) =>
                  n.id === noteId ? { ...n, velocity: clamped } : n,
                ),
              }
            : t,
        ),
      }));
      const updated = useDawStore.getState().tracks.find((t) => t.id === pianoTrack.id);
      if (updated) dawEngine.scheduleTrack(updated);
    },
    [pianoTrack],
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

  // WebMIDI hardware input support when inline or modal is active
  useEffect(() => {
    if (!inline && !isModalOpen) return;
    return midiHost.onEvent((pkt) => {
      if (pkt.kind === 'note_on' && pkt.note !== undefined) {
        const pitch = midiToPitch(pkt.note);
        handleMusicalTypingTrigger(pitch, isKeyRecEnabled);
      }
    });
  }, [inline, isModalOpen, isKeyRecEnabled, handleMusicalTypingTrigger]);

  const { heldPitches } = usePianoMusicalTyping({
    enabled: isModalOpen || inline,
    baseOctave: isSingleOctaveView ? singleOctave : baseOctave,
    setBaseOctave: isSingleOctaveView ? setSingleOctave : setBaseOctave,
    velocity,
    setVelocity,
    stepCursor,
    setStepCursor,
    maxSteps: PIANO_STEPS,
    stepSize: Math.max(1, Math.round(selectedGrid)),
    onTriggerPitch: handleMusicalTypingTrigger,
    recordEnabled: isKeyRecEnabled,
  });

  const handleLoadStarter = (kind: 'chords' | 'arp' | 'bass' | 'melody') => {
    pushHistory();
    const target = ensurePianoTrack();
    clearPianoRollNotes(target.id);
    const activeOct = isSingleOctaveView ? singleOctave : baseOctave;
    const starter = buildStarterNotes(kind, keyScale, activeOct);
    if (isSingleOctaveView) {
      if (kind === 'bass') setSingleOctave(Math.max(1, activeOct - 1));
      else if (kind === 'melody') setSingleOctave(Math.min(7, activeOct + 1));
    }
    for (const n of starter) {
      addPianoRollNote(target.id, n);
    }
    toast.success(`Loaded ${scaleInfo.label} ${kind} pattern`);
  };

  const handleTranscribeToNotes = async () => {
    if (transcribing) return;
    setTranscribing(true);
    try {
      const sourceTrack =
        tracks.find((t) => t.id === selectedTrackId && t.clips.length > 0) ||
        tracks.find((t) => t.id === 'master' && t.clips.length > 0) ||
        tracks.find((t) => t.clips.length > 0);
      const audioUrl = sourceTrack?.clips[0]?.url;

      let imported: Array<Omit<PianoRollNote, 'id'>> = [];
      if (songId || audioUrl) {
        try {
          const res = (await editingClient.transcribe({
            ...(songId ? { songId } : {}),
            ...(audioUrl ? { audioUrl } : {}),
            bpm,
            keyScale,
            meter: timeSignature[0] || 4,
            preferWorker: true,
          })) as {
            notes?: Array<{
              midi: number;
              pitchName?: string;
              startSec: number;
              durationSec: number;
              velocity?: number;
            }>;
          };
          const stepsPerSec = (bpm / 60) * 4;
          imported = (res.notes ?? [])
            .filter((n) => Number.isFinite(n.midi) && n.startSec * stepsPerSec < PIANO_STEPS)
            .slice(0, 64)
            .map((n) => ({
              midi: Math.round(n.midi),
              pitch: n.pitchName || midiToPitch(n.midi),
              startTime: Number((n.startSec * stepsPerSec).toFixed(2)),
              duration: Math.max(0.5, Number((n.durationSec * stepsPerSec).toFixed(2))),
              velocity: Number((n.velocity ?? 0.8).toFixed(2)),
            }));
        } catch {
          // Real local polyphonic neural transcription (Basic Pitch ONNX WebGPU/WASM)
          const buf = sourceTrack?.clips[0]
            ? dawEngine.getClipAudioBuffer(sourceTrack.id, sourceTrack.clips[0].id)
            : undefined;
          if (buf) {
            const { notes: localNotes } = await transcribePolyphonicOnnx(buf, bpm, 12);
            imported = localNotes
              .filter((n) => n.startTime < PIANO_STEPS)
              .slice(0, 64)
              .map(({ id: _id, ...rest }) => rest);
          } else {
            throw new Error('Could not transcribe audio to MIDI notes');
          }
        }
      }

      if (imported.length === 0) {
        toast.info('No clear pitched notes detected in selection');
        return;
      }

      pushHistory();
      const target = ensurePianoTrack();
      clearPianoRollNotes(target.id);
      for (const n of imported) {
        addPianoRollNote(target.id, n);
      }
      toast.success(`Transcribed ${imported.length} notes to Keys`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Audio-to-MIDI transcription failed');
    } finally {
      setTranscribing(false);
    }
  };

  const handleOctaveDown = () => {
    if (isSingleOctaveView) setSingleOctave((o) => Math.max(1, o - 1));
    else setBaseOctave((o) => Math.max(1, o - 1));
  };

  const handleOctaveUp = () => {
    if (isSingleOctaveView) setSingleOctave((o) => Math.min(7, o + 1));
    else setBaseOctave((o) => Math.min(6, o + 1));
  };

  const octaveDownDisabled = isSingleOctaveView ? singleOctave <= 1 : baseOctave <= 1;
  const octaveUpDisabled = isSingleOctaveView ? singleOctave >= 7 : baseOctave >= 6;
  const octaveLabel = isSingleOctaveView ? `C${singleOctave}–B${singleOctave}` : `C${baseOctave}–B${baseOctave + 1}`;

  const renderVelocityLane = () => (
    <div className="wb-vel-lane" aria-label="Note velocity lane">
      <div className="wb-vel-gutter">
        <span>VEL</span>
        <span>127</span>
      </div>
      <div className="wb-vel-stage">
        {visibleNotes.map((n, idx) => {
          const leftPct = ((Math.max(n.startTime, barStart) - barStart) / visibleStepCount) * 100;
          const velPct = Math.max(10, Math.min(100, (n.velocity || 0.8) * 100));
          const color = NOTE_COLORS[idx % NOTE_COLORS.length];

          const updateFromPointer = (e: React.PointerEvent<HTMLDivElement>) => {
            const parent = e.currentTarget.parentElement;
            if (!parent) return;
            const rect = parent.getBoundingClientRect();
            const norm = 1 - Math.max(0.08, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
            handleUpdateNoteVelocity(n.id, norm);
          };

          return (
            <div
              key={n.id}
              className="wb-vel-stalk-hit"
              style={{ left: `${leftPct}%`, '--stalk-color': color } as React.CSSProperties}
              title={`${n.pitch} velocity ${Math.round((n.velocity || 0.8) * 127)} — drag vertically`}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                updateFromPointer(e);
              }}
              onPointerMove={(e) => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                updateFromPointer(e);
              }}
            >
              <div className="wb-vel-stalk" style={{ height: `${velPct}%` }}>
                <span className="wb-vel-head" />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  const renderRollGrid = (showKeycaps: boolean) => (
    <div className="pianoroll-body wb-roll-body">
      <div className="pianoroll-keys-gutter" data-keys-gutter="true">
        {pitches.map((pitch) => {
          const isAccidental = pitch.includes('#');
          const midi = pitchToMidi(pitch);
          const inScale = !scaleLocked || scaleInfo.semitoneSet.has(midi % 12);
          const isAuditioning = activeAuditionPitch === pitch || heldPitches.has(pitch);
          const keycap = showKeycaps ? getKeycapForPitch(pitch, baseOctave) : null;
          return (
            <Tooltip
              key={pitch}
              title={keycap ? `Play ${pitch} (Key: [${keycap}])` : `Play ${pitch}`}
              className="pianoroll-key-wrap"
            >
              <div
                className={`pianoroll-key ${isAccidental ? 'accidental' : 'natural'} ${!inScale ? 'out-scale' : ''} ${isAuditioning ? 'active' : ''}`}
                onClick={() => handleKeyAudition(pitch)}
              >
                {keycap && <kbd className="daw-keycap-badge">{keycap}</kbd>}
                <span className="pianoroll-key-label">{pitch}</span>
              </div>
            </Tooltip>
          );
        })}
      </div>

      <div className="pianoroll-grid-scroll wb-roll-grid-wrap">
        <div data-guide="keys.note-grid" className="pianoroll-grid-content">
          {pitches.map((pitch) => {
            const isAccidental = pitch.includes('#');
            const midi = pitchToMidi(pitch);
            const inScale = !scaleLocked || scaleInfo.semitoneSet.has(midi % 12);
            return (
              <div
                key={pitch}
                className={`pianoroll-pitch-row ${isAccidental ? 'accidental' : 'natural'} ${!inScale ? 'out-scale' : ''}`}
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

          {visibleNotes.map((n, idx) => {
            const pitchIdx = pitches.indexOf(n.pitch);
            if (pitchIdx === -1) return null;

            const rowHeightPct = 100 / pitches.length;
            const topPct = pitchIdx * rowHeightPct;
            const clampedStart = Math.max(n.startTime, barStart);
            const clampedEnd = Math.min(n.startTime + n.duration, barEnd);
            const leftPct = ((clampedStart - barStart) / visibleStepCount) * 100;
            const widthPct = Math.max(3, ((clampedEnd - clampedStart) / visibleStepCount) * 100);
            const color = NOTE_COLORS[idx % NOTE_COLORS.length];

            return (
              <Tooltip
                key={n.id}
                title={`${n.pitch} (Step ${n.startTime + 1}, Len ${n.duration}) · Click to delete`}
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
                    '--note-opacity': 0.45 + (n.velocity || 0.8) * 0.55,
                    '--note-color': color,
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

          {inline && <div ref={playheadBarRef} className="wb-roll-playhead" />}
        </div>
      </div>
    </div>
  );

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      clearDraftPreview(DRAFT_KEYS_PREVIEW_ID);
      dawEngine.pauseTransport();
      return;
    }
    if (pianoTrack) {
      dawEngine.scheduleTrack(pianoTrack);
    }
    previewKeysLayer({
      trackId: pianoTrack?.id,
      notes,
      wave: activeWave,
      bpm,
      keyScale,
      durationSec: duration || 60,
    });
    void dawEngine.startTransport(false);
  }, [isPlaying, pianoTrack, notes, activeWave, bpm, keyScale, duration]);

  const renderToolbar = (inModal = false) => (
    <div className={`pianoroll-toolbar daw-ui-toolbar wb-keys-toolbar ${inModal ? 'is-modal-toolbar' : ''}`}>
      <div className="wb-toolbar-lead">
        {!inModal && (
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact={isMobile}
            label="PLAY"
            tooltip="Preview layer"
            className="wb-keys-play-btn"
          />
        )}
        <SynthVersionPills track={pianoTrack} variant="instrument" guideId="keys.versions" label="Keys" />

        <div className="pianoroll-octave-picker">
          <Tooltip title="Octave Down (Key: Z)">
            <button
              type="button"
              className="pianoroll-mini-btn wb-keys-step-btn"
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
              className="pianoroll-mini-btn wb-keys-step-btn"
              disabled={octaveUpDisabled}
              onClick={handleOctaveUp}
              aria-label="Octave up"
            >
              <ChevronUp size={12} />
            </button>
          </Tooltip>
        </div>

        {(inModal || inline) && BAR_COUNT > 1 && (
          <div className="pianoroll-octave-picker" title={`Bar ${barPage + 1} of ${BAR_COUNT}`}>
            <button
              type="button"
              className="pianoroll-mini-btn wb-keys-step-btn"
              disabled={barPage <= 0}
              onClick={() => setBarPage((p) => Math.max(0, p - 1))}
              aria-label="Previous bar"
            >
              <ChevronLeft size={12} />
            </button>
            <span className="pianoroll-octave-val wb-keys-bar-val">
              {barPage + 1}/{BAR_COUNT}
            </span>
            <button
              type="button"
              className="pianoroll-mini-btn wb-keys-step-btn"
              disabled={barPage >= BAR_COUNT - 1}
              onClick={() => setBarPage((p) => Math.min(BAR_COUNT - 1, p + 1))}
              aria-label="Next bar"
            >
              <ChevronRight size={12} />
            </button>
          </div>
        )}
      </div>

      <div className="pianoroll-controls-cluster wb-keys-actions">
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

        {!inline && (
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
        )}

        {(inModal || inline) && (
          <>
            <Tooltip title={`Scale lock: ${scaleInfo.label}`}>
              <button
                type="button"
                className={`wb-btn-xs wb-keys-icon-action ${scaleLocked ? 'is-green' : ''}`}
                aria-pressed={scaleLocked}
                aria-label={`Scale lock ${scaleInfo.label}`}
                onClick={toggleScaleLock}
              >
                {scaleLocked ? <Lock size={11} /> : <Unlock size={11} />}
                <span className="wb-keys-lbl-wide">{scaleInfo.label}</span>
              </button>
            </Tooltip>

            <Tooltip title="Transcribe active audio track into MIDI notes">
              <button
                type="button"
                className="wb-btn-xs is-cyan wb-keys-transcribe-btn"
                disabled={transcribing}
                aria-label="Transcribe audio to notes"
                onClick={() => void handleTranscribeToNotes()}
              >
                <Sparkles size={11} />
                <span className="wb-keys-lbl-med">{transcribing ? '...' : 'TO NOTES'}</span>
              </button>
            </Tooltip>

            <Tooltip title={isKeyRecEnabled ? 'Keyboard step recording ON' : 'Keyboard step recording OFF'}>
              <button
                type="button"
                data-guide="keys.keyboard-record"
                className={`daw-ui-btn daw-keyrec-btn ${isKeyRecEnabled ? 'active' : ''}`}
                onClick={() => setIsKeyRecEnabled((v) => !v)}
              >
                <Disc size={11} />
                <span>{inline ? 'REC' : `KEY ${isKeyRecEnabled ? `S${stepCursor + 1}` : 'OFF'}`}</span>
              </button>
            </Tooltip>
          </>
        )}

        <Tooltip title="Quantize notes to grid">
          <Button
            size="sm"
            variant="ghost"
            data-guide="keys.edit-actions"
            className="pianoroll-action-btn daw-ui-btn wb-keys-icon-action"
            disabled={!pianoTrack || notes.length === 0}
            aria-label="Quantize notes"
            onClick={() => pianoTrack && quantizePianoRoll(pianoTrack.id, selectedGrid)}
          >
            <Magnet size={12} />
            <span className="daw-btn-label wb-keys-lbl-wide">QUANTIZE</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear all notes">
          <Button
            size="sm"
            variant="ghost"
            className="pianoroll-action-btn daw-ui-btn danger wb-keys-icon-action"
            disabled={!pianoTrack || notes.length === 0}
            onClick={() => pianoTrack && clearPianoRollNotes(pianoTrack.id)}
            aria-label="Clear notes"
          >
            <Trash2 size={12} />
          </Button>
        </Tooltip>

        {inline && (
          <Tooltip title="Expand Piano Roll">
            <button
              type="button"
              className="wb-btn-xs wb-keys-icon-action"
              aria-label="Expand Piano Roll"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={11} />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const renderModal = () => (
    <Modal
      guideOwner="keys"
      guideAnchor="keys.roll"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`PIANO ROLL • ${(pianoTrack?.name || 'KEYS').toUpperCase()}`}
      headerMeta={
        <InstrumentPlayButton isPlaying={isPlaying} onToggle={handleTogglePlay} shortcut="Space" />
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        {renderToolbar(true)}
        <div className="wb-modal-starter-strip">
          <div className="wb-pill-strip">
            <span className="wb-muted-tag">{scaleInfo.label} · {chordRef.defaultProgression.join(' → ')}</span>
            <button type="button" className="wb-btn-xs is-green" onClick={() => handleLoadStarter('chords')}>
              + CHORDS
            </button>
            <button type="button" className="wb-btn-xs is-cyan" onClick={() => handleLoadStarter('arp')}>
              + ARP
            </button>
            <button type="button" className="wb-btn-xs is-amber" onClick={() => handleLoadStarter('bass')}>
              + BASS
            </button>
            <button type="button" className="wb-btn-xs" onClick={() => handleLoadStarter('melody')}>
              + MELODY
            </button>
          </div>
          <select
            className="wb-mini-select"
            aria-label="Synth patch"
            value={patchId}
            onChange={(e) => handlePatchChange(e.target.value)}
          >
            {SYNTH_PATCHES.map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.label}
              </option>
            ))}
          </select>
        </div>
        {renderRollGrid(true)}
        {renderVelocityLane()}
        <div className="pianoroll-footer daw-qwerty-hint">
          <span className="pianoroll-hint">
            <strong>QWERTY SYNTH:</strong> Home Row <kbd>A</kbd>–<kbd>&apos;</kbd> White • Top Row <kbd>W</kbd> <kbd>E</kbd> <kbd>T</kbd> <kbd>Y</kbd> <kbd>U</kbd> <kbd>O</kbd> <kbd>P</kbd> Black
          </span>
          <span className="pianoroll-hint">
            <kbd>Z</kbd>/<kbd>X</kbd> Octave • <kbd>C</kbd>/<kbd>V</kbd> Velocity • <kbd>←</kbd>/<kbd>→</kbd> Step ({stepCursor + 1}/{PIANO_STEPS})
          </span>
        </div>
      </div>
    </Modal>
  );

  if (!pianoTrack) {
    return (
      <div className="pianoroll-wrap wb-inst-item">
        <EmptyInstrumentCard
          classPrefix="pianoroll"
          icon={<Key size={16} />}
          title="Keys"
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

  const activePatchLabel = SYNTH_PATCHES.find((sp) => sp.id === patchId)?.label ?? 'SYNTH';
  return (
    <div className="pianoroll-wrap wb-launcher-item">
      <ActiveInstrumentRow
        classPrefix="pianoroll"
        icon={<Key size={16} />}
        title="Keys"
        summary={`${notes.length} ${notes.length === 1 ? 'note' : 'notes'} · ${activePatchLabel} · ${scaleInfo.label}`}
        ctaFull="OPEN KEYS"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills track={pianoTrack} variant="instrument" guideId="keys.versions" label="Keys" />
        }
        previewAction={
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact
            tooltip="Preview Keys layer"
          />
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};
