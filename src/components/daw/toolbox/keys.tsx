import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Disc,
  Download,
  Lock,
  Magnet,
  Maximize2,
  Plus,
  Radio,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  createLucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_SYNTH_PLUGIN_PARAMS,
  MIDIFX_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  SYNTH_WAVE_PRESETS,
  isSynthPluginDevice,
  resolveSynthWaveParams,
  type DAWTrack,
  type MidiDeviceInfo,
  type PianoRollNote,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { wclapHost } from '@/lib/daw/wclap';
import { editingClient } from '@/lib/daw/client';
import { getCachedDecodedAudioBuffer, getDecodedAudioBuffer } from '@/lib/audio/fetch';
import { submitEdit, uploadWav } from '@/lib/api/editing';
import { watch } from '@/lib/api/stream';
import { collectReturnedTakes, mountBatchTakesIntoLanes } from '@/components/daw/editor/jobs';
import * as midiMod from '@/lib/daw/midi';
import { transcribePolyphonicOnnx } from '@/lib/daw/neural';
import { PIANO_STEPS } from '@/lib/daw/notes';
import { getScaleAndChordReference } from '@/lib/daw/strudel/parse';
import { NOTE_TO_SEMITONE, SCALE_INTERVALS, SHARP_NOTES } from '@/lib/audio/theory';
import { usePianoMusicalTyping } from '@/hooks/use-typing';
import { useMobile } from '@/hooks/use-viewport';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentInstanceSwitcher,
  InstrumentModalTabs,
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
  useModalTabSwitch,
} from './shared';
import {
  arpeggiateNotes,
  buildChordGuide,
  humanizeNotes,
  invertChordNotes,
  legatoNotes,
  snapNotesToScale,
  strumNotes,
  transposeNotes,
  type Scale,
} from './transform';
import {
  DRAFT_KEYS_PREVIEW_ID,
  LayerPreviewButton,
  clearDraftPreview,
  previewKeysLayer,
} from './preview';

const { midiHost } = midiMod;

const EMPTY_NOTES: PianoRollNote[] = [];
const STEPS_PER_BAR = 16;
const MAX_BARS = 8;
const MAX_TOTAL_STEPS = MAX_BARS * STEPS_PER_BAR;
const NOTE_NAMES = ['B', 'A#', 'A', 'G#', 'G', 'F#', 'F', 'E', 'D#', 'D', 'C#', 'C'];
const CHROMATIC = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BAR_ZOOM_OPTIONS = [1, 2, 4, 8] as const;

const GRID_DIVISIONS = [
  { label: '1/4', steps: 4 },
  { label: '1/8', steps: 2 },
  { label: '1/16', steps: 1 },
  { label: '1/32', steps: 0.5 },
];

const CHORD_STAMPS = [
  { id: 'off', label: 'NOTE', intervals: [0] },
  { id: 'maj', label: 'Maj', intervals: [0, 4, 7] },
  { id: 'min', label: 'Min', intervals: [0, 3, 7] },
  { id: '7th', label: '7th', intervals: [0, 4, 7, 10] },
  { id: 'maj7', label: 'Maj7', intervals: [0, 4, 7, 11] },
  { id: 'm9', label: 'm9', intervals: [0, 3, 7, 10, 14] },
  { id: 'min11', label: 'm11', intervals: [0, 3, 7, 10, 14, 17] },
  { id: 'sus2', label: 'Sus2', intervals: [0, 2, 7] },
] as const;

type ChordStampId = (typeof CHORD_STAMPS)[number]['id'];
export type ExpressionLaneMode = 'velocity' | 'slide' | 'pitch' | 'mod';

const MOD_PARAM_TARGETS = [
  { id: 7, label: 'CUTOFF', scale: 4000 },
  { id: 1, label: 'SHAPE', scale: 0.5 },
  { id: 8, label: 'RES', scale: 0.45 },
  { id: 41, label: 'MORPH', scale: 0.5 },
  { id: 37, label: 'FM', scale: 0.5 },
  { id: 19, label: 'DRIVE', scale: 0.5 },
] as const;

const STRETCH_FACTORS = [0.5, 0.75, 1.25, 1.5, 2] as const;

const SYNTH_PATCHES = [
  { id: 'rhodes', label: 'WARM TINE FM', wave: 'rhodes' },
  { id: 'supersaw', label: 'SUPERSAW PAD', wave: 'supersaw' },
  { id: 'tzfm', label: 'TZFM BELLS', wave: 'tzfm' },
  { id: 'wavetable', label: 'WAVETABLE MORPH', wave: 'wavetable' },
  { id: 'acid', label: 'ACID BASS', wave: 'acid' },
  { id: 'delta', label: 'DELTA COMB', wave: 'delta' },
  { id: 'foldfm', label: 'FOLD FM', wave: 'foldfm' },
  { id: 'sawtooth', label: 'ANALOG SAW', wave: 'sawtooth' },
  { id: 'square', label: 'SQUARE LEAD', wave: 'square' },
  { id: 'sine', label: 'SUB SINE', wave: 'sine' },
] as const;

const SYNTH_ENGINE_MODES = [
  { id: 0, label: 'VA DUAL', patchId: 'sawtooth' },
  { id: 1, label: 'TZFM', patchId: 'tzfm' },
  { id: 2, label: 'WAVETABLE', patchId: 'wavetable' },
  { id: 3, label: 'SUPERSAW', patchId: 'supersaw' },
  { id: 4, label: 'WARM TINE FM', patchId: 'rhodes' },
  { id: 5, label: 'ACID', patchId: 'acid' },
  { id: 6, label: 'DELTA', patchId: 'delta' },
  { id: 7, label: 'FOLDFM', patchId: 'foldfm' },
] as const;

const SYNTH_MORPH_KEYS = ['1', '2', '3', '4', '7', '8', '9', '19', '20', '33', '35', '37', '39'] as const;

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

export interface NoteMpeData {
  slide: number; // 0..1 (CC74)
  pitch: number; // -12..+12 semitones
  mod?: number; // -1..+1 per-note parameter modulator offset
}

type PersistedPianoNote = PianoRollNote & {
  slide?: number;
  pitchBend?: number;
  mod?: number;
};

export function readPersistedMpeMap(
  track: DAWTrack | undefined,
  notes: readonly PianoRollNote[],
): Record<string, NoteMpeData> {
  const out: Record<string, NoteMpeData> = {};
  const synthDev = (track?.devices ?? []).find((d) => isSynthPluginDevice(d));
  const rawMap = synthDev?.params?.mpeMap;
  if (typeof rawMap === 'string' && rawMap.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMap) as Record<
        string,
        { slide?: number; pitch?: number; mod?: number }
      >;
      for (const [id, v] of Object.entries(parsed)) {
        if (!v || typeof v !== 'object') continue;
        out[id] = {
          slide: typeof v.slide === 'number' && Number.isFinite(v.slide) ? v.slide : 0.5,
          pitch: typeof v.pitch === 'number' && Number.isFinite(v.pitch) ? v.pitch : 0,
          mod: typeof v.mod === 'number' && Number.isFinite(v.mod) ? v.mod : 0,
        };
      }
    } catch (err) {
      console.warn('[Keys] Failed to parse saved MPE expression map:', err);
    }
  }
  for (const n of notes as readonly PersistedPianoNote[]) {
    if (
      typeof n.slide === 'number' ||
      typeof n.pitchBend === 'number' ||
      typeof n.mod === 'number'
    ) {
      out[n.id] = {
        slide: typeof n.slide === 'number' && Number.isFinite(n.slide) ? n.slide : out[n.id]?.slide ?? 0.5,
        pitch: typeof n.pitchBend === 'number' && Number.isFinite(n.pitchBend) ? n.pitchBend : out[n.id]?.pitch ?? 0,
        mod: typeof n.mod === 'number' && Number.isFinite(n.mod) ? n.mod : out[n.id]?.mod ?? 0,
      };
    }
  }
  return out;
}

export function resolveTrackPatchId(track: DAWTrack | undefined): string {
  const synthDev = (track?.devices ?? []).find((d) => isSynthPluginDevice(d));
  const persisted = synthDev?.params?.patchId;
  if (typeof persisted === 'string' && SYNTH_PATCHES.some((p) => p.id === persisted)) {
    return persisted;
  }
  const engine = synthDev?.params?.['0'];
  if (engine === 7) return 'foldfm';
  if (engine === 6) return 'delta';
  if (engine === 5) return 'acid';
  if (engine === 4) return 'rhodes';
  if (engine === 3) return 'supersaw';
  if (engine === 2) return 'wavetable';
  if (engine === 1) return 'tzfm';
  if (engine === 0) return 'sawtooth';
  return 'rhodes';
}

const isKeysTrack = (t?: DAWTrack | null): t is DAWTrack =>
  Boolean(t && (t.type === 'pianoroll' || t.instrumentKind === 'keys'));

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

export function stretchMidiNotes(
  list: readonly PianoRollNote[],
  factor: number,
  maxSteps = MAX_TOTAL_STEPS,
): PianoRollNote[] {
  if (list.length === 0 || !Number.isFinite(factor) || factor <= 0) return list.map((n) => ({ ...n }));
  const anchor = Math.min(...list.map((n) => n.startTime));
  return list
    .map((n) => {
      const rel = n.startTime - anchor;
      const nextStart = Number(Math.max(0, Math.min(maxSteps - 0.25, anchor + rel * factor)).toFixed(3));
      const nextDur = Number(
        Math.max(0.25, Math.min(maxSteps - nextStart, n.duration * factor)).toFixed(3),
      );
      return {
        ...n,
        startTime: nextStart,
        duration: nextDur,
      };
    })
    .filter((n) => n.startTime < maxSteps);
}

export function mutateMidiNotes(
  list: readonly PianoRollNote[],
  rootSemi: number,
  scaleIntervals: readonly number[],
  seed: number,
): PianoRollNote[] {
  if (list.length === 0) return [];
  let rng = (seed >>> 0) || 1;
  const nextRand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const scaleMidiPool: number[] = [];
  for (let oct = 2; oct <= 6; oct++) {
    for (const iv of scaleIntervals) {
      scaleMidiPool.push((oct + 1) * 12 + rootSemi + iv);
    }
  }
  const snapDegree = (midi: number, degreeShift: number): number => {
    let bestIdx = 0;
    let bestDiff = 999;
    for (let i = 0; i < scaleMidiPool.length; i++) {
      const d = Math.abs(scaleMidiPool[i] - midi);
      if (d < bestDiff) {
        bestDiff = d;
        bestIdx = i;
      }
    }
    const targetIdx = Math.max(0, Math.min(scaleMidiPool.length - 1, bestIdx + degreeShift));
    return Math.max(24, Math.min(96, scaleMidiPool[targetIdx]));
  };

  return list.map((n) => {
    const isDownbeatAnchor = Math.abs(n.startTime % STEPS_PER_BAR) < 0.05;
    const roll = nextRand();
    if (isDownbeatAnchor || roll > 0.38) {
      return { ...n };
    }
    const degStep = nextRand() < 0.5 ? -1 : 1;
    const nextMidi = snapDegree(n.midi, nextRand() < 0.25 ? degStep * 2 : degStep);
    const velDelta = (nextRand() * 2 - 1) * 0.14;
    const nextVel = Math.max(0.25, Math.min(1, Number(((n.velocity ?? 0.8) + velDelta).toFixed(2))));
    return {
      ...n,
      midi: nextMidi,
      pitch: midiToPitch(nextMidi),
      velocity: nextVel,
      accent: nextVel >= 0.9 ? true : n.accent,
    };
  });
}

export function buildMidiFxBurnNotes(
  sourceNotes: readonly PianoRollNote[],
  params: Record<string, number | string | boolean> | undefined,
  viewStartStep: number,
  visibleSteps: number,
  scaleInfo: { rootSemi: number; intervals: number[] },
  baseOctave: number,
): PianoRollNote[] {
  const num = (key: string, fallback: number) =>
    typeof params?.[key] === 'number' && Number.isFinite(params[key] as number)
      ? (params[key] as number)
      : fallback;

  const mode = Math.max(0, Math.min(6, Math.round(num('0', sourceNotes.length > 0 ? 0 : 3))));
  const rateIdx = Math.max(0, Math.min(14, Math.round(num('1', 11))));
  const rootPc = Math.max(0, Math.min(11, Math.round(num('2', scaleInfo.rootSemi))));
  const pattern = Math.max(0, Math.min(7, Math.round(num('4', 0))));
  const octaves = Math.max(1, Math.min(4, Math.round(num('5', 2))));
  const gate = Math.max(0.15, Math.min(1.2, num('6', 0.72)));
  const pitchLen = Math.max(1, Math.min(8, Math.round(num('10', 8))));
  const rhythmLen = Math.max(1, Math.min(8, Math.round(num('11', 8))));
  const dir = Math.max(0, Math.min(3, Math.round(num('12', 0))));
  const euclidSteps = Math.max(1, Math.min(32, Math.round(num('13', 16))));
  const euclidPulses = Math.max(1, Math.min(euclidSteps, Math.round(num('14', 9))));
  const seed = Math.max(1, Math.round(num('18', 42)));

  const divSteps = [16, 12, 8, 5.333, 6, 4, 2.667, 3, 2, 1.333, 1.5, 1, 0.667, 0.5, 0.333][rateIdx] ?? 1;
  const intervals = scaleInfo.intervals.length > 0 ? scaleInfo.intervals : [0, 2, 3, 5, 7, 8, 10];
  let rng = (seed * 2654435761) >>> 0;
  const nextR = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const scaleMidi = (deg: number, octOff = 0): number => {
    const len = intervals.length;
    const wrapped = ((deg % len) + len) % len;
    const extraOct = Math.floor(deg / len);
    return Math.max(24, Math.min(96, (baseOctave + octOff + extraOct + 1) * 12 + rootPc + intervals[wrapped]));
  };

  const out: PianoRollNote[] = [];
  const totalSlots = Math.max(1, Math.min(64, Math.floor(visibleSteps / Math.max(0.5, divSteps))));
  const stampId = `burn-${Date.now().toString(36)}`;

  if (mode === 3) {
    const basePool = [0, 0, 4, 2, 5, 6, 3, 7];
    for (let i = 0; i < totalSlots; i++) {
      const r = nextR();
      if (i % 4 !== 0 && r < 0.24) continue;
      const deg = basePool[(i + Math.floor(r * 5)) % basePool.length];
      const octJump = r > 0.78 ? 1 : 0;
      const midi = scaleMidi(deg, octJump - 1);
      const isAccent = i % 4 === 0 || r > 0.72;
      const isGlide = r > 0.58 && r <= 0.78;
      const startTime = Number((viewStartStep + i * divSteps).toFixed(3));
      const dur = Number((divSteps * (isGlide ? 1.15 : Math.min(0.92, gate))).toFixed(3));
      out.push({
        id: `${stampId}-${i}`,
        pitch: midiToPitch(midi),
        midi,
        startTime,
        duration: Math.max(0.25, dur),
        velocity: isAccent ? 0.96 : 0.72,
        accent: isAccent,
        glide: isGlide,
      });
    }
    return out;
  }

  if (mode === 4) {
    const pitchSeq = Array.from({ length: pitchLen }, (_, idx) => {
      const rawDeg = (idx * 2 + Math.floor(nextR() * 3)) % intervals.length;
      return dir === 2 || dir === 3 ? intervals.length - 1 - rawDeg : rawDeg;
    });
    if (dir === 1 || dir === 3) pitchSeq.reverse();
    const rhythmMask = Array.from({ length: euclidSteps }, (_, i) =>
      Math.floor(((i + 1) * euclidPulses) / euclidSteps) > Math.floor((i * euclidPulses) / euclidSteps),
    );
    for (let i = 0; i < totalSlots; i++) {
      const rIdx = i % Math.min(rhythmLen, euclidSteps);
      if (!rhythmMask[rIdx]) continue;
      const pDeg = pitchSeq[i % pitchSeq.length];
      const midi = scaleMidi(pDeg, 0);
      out.push({
        id: `${stampId}-${i}`,
        pitch: midiToPitch(midi),
        midi,
        startTime: Number((viewStartStep + i * divSteps).toFixed(3)),
        duration: Math.max(0.25, Number((divSteps * gate).toFixed(3))),
        velocity: i % 4 === 0 ? 0.9 : 0.76,
      });
    }
    return out;
  }

  if (mode === 1 || mode === 5) {
    const houseIntervals =
      pattern === 6 ? [0, 3, 7, 10, 14] : pattern === 7 ? [0, 4, 7, 11] : [0, 3, 7, 10];
    const seeds =
      sourceNotes.length > 0
        ? sourceNotes
        : [0, 4, 8, 12].map((s, idx) => {
            const m = scaleMidi([0, 3, 5, 4][idx], 0);
            return {
              id: `seed-${idx}`,
              pitch: midiToPitch(m),
              midi: m,
              startTime: viewStartStep + s,
              duration: 4,
              velocity: 0.82,
            };
          });
    let seq = 0;
    for (const base of seeds) {
      for (const iv of houseIntervals) {
        const m = Math.max(24, Math.min(96, base.midi + iv));
        out.push({
          id: `${stampId}-${seq++}`,
          pitch: midiToPitch(m),
          midi: m,
          startTime: base.startTime,
          duration: base.duration,
          velocity: base.velocity,
        });
      }
      if (mode === 5) {
        const bassMidi = Math.max(24, base.midi - 12);
        out.push({
          id: `${stampId}-b-${seq++}`,
          pitch: midiToPitch(bassMidi),
          midi: bassMidi,
          startTime: base.startTime,
          duration: base.duration,
          velocity: 0.9,
        });
      }
    }
    return out;
  }

  if (mode === 6 && sourceNotes.length > 0) {
    return mutateMidiNotes(sourceNotes, rootPc, intervals, seed);
  }

  const pool =
    sourceNotes.length > 0
      ? Array.from(new Set(sourceNotes.map((n) => n.midi))).sort((a, b) => a - b)
      : [0, 2, 4, 6].map((d) => scaleMidi(d, 0));
  const expanded: number[] = [];
  for (let oct = 0; oct < Math.min(2, octaves); oct++) {
    for (const m of pool) {
      expanded.push(Math.max(24, Math.min(96, m + oct * 12)));
    }
  }
  const ordered =
    pattern === 1
      ? [...expanded].reverse()
      : pattern === 2 && expanded.length > 2
        ? [...expanded, ...expanded.slice(1, -1).reverse()]
        : expanded;

  for (let i = 0; i < totalSlots; i++) {
    const pick =
      pattern === 3 ? ordered[Math.floor(nextR() * ordered.length)] : ordered[i % ordered.length];
    out.push({
      id: `${stampId}-${i}`,
      pitch: midiToPitch(pick),
      midi: pick,
      startTime: Number((viewStartStep + i * divSteps).toFixed(3)),
      duration: Math.max(0.25, Number((divSteps * gate).toFixed(3))),
      velocity: i % 4 === 0 ? 0.9 : 0.76,
    });
  }
  return out;
}

type DragMode =
  | { kind: 'none' }
  | { kind: 'create'; noteId: string; pitchIdx: number; anchorStep: number }
  | {
      kind: 'move';
      anchorStep: number;
      anchorPitchIdx: number;
      originals: Map<string, { startTime: number; midi: number; pitch: string }>;
    }
  | { kind: 'resize'; noteId: string; startTime: number }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number };

/**
 * Computes the active piano-roll loop length in 16th-note steps, covering the current
 * scrolled bar viewport (`viewEndStep`, up to 8 bars / 128 steps) and any notes beyond bar 2.
 */
export function computePianoLoopSteps(
  notes: readonly Pick<PianoRollNote, 'startTime' | 'duration'>[],
  viewEndStep: number,
): number {
  let maxNoteEnd = 0;
  for (const n of notes) {
    const end = (n.startTime || 0) + Math.max(0.25, n.duration || 0);
    if (end > maxNoteEnd) maxNoteEnd = end;
  }
  const noteBarsSteps = maxNoteEnd > 0 ? Math.ceil(maxNoteEnd / STEPS_PER_BAR) * STEPS_PER_BAR : PIANO_STEPS;
  const clampedView = Math.max(PIANO_STEPS, Math.ceil(viewEndStep / STEPS_PER_BAR) * STEPS_PER_BAR);
  return Math.min(MAX_TOTAL_STEPS, Math.max(PIANO_STEPS, noteBarsSteps, clampedView));
}

/**
 * Advances the step-record cursor inside the active visible bar window `[viewStartStep, viewEndStep)`
 * so recording on Bars 3–8 stays aligned with the visible bars instead of snapping back to Bars 1–2.
 */
export function advancePianoStepCursor(
  prevStep: number,
  advanceSteps: number,
  viewStartStep: number,
  viewEndStep: number,
): number {
  const start = Math.max(0, Math.min(MAX_TOTAL_STEPS - 1, Math.floor(viewStartStep)));
  const span = Math.max(1, Math.min(MAX_TOTAL_STEPS - start, Math.floor(viewEndStep - start)));
  const relative = prevStep >= start && prevStep < start + span ? prevStep - start : 0;
  return start + ((relative + Math.max(1, Math.round(advanceSteps))) % span);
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
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const bpm = useDawStore((s) => s.bpm);
  const duration = useDawStore((s) => s.duration);
  const keyScale = useDawStore((s) => s.songScore?.key || s.keyScale || 'C minor');
  const timeSignature = useDawStore((s) => s.timeSignature);
  const addTrack = useDawStore((s) => s.addTrack);
  const addInstrumentTrack = useDawStore((s) => s.addInstrumentTrack);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const addPianoRollNote = useDawStore((s) => s.addPianoRollNote);
  const removePianoRollNote = useDawStore((s) => s.removePianoRollNote);
  const clearPianoRollNotes = useDawStore((s) => s.clearPianoRollNotes);
  const quantizePianoRoll = useDawStore((s) => s.quantizePianoRoll);
  const midiConnectedDevices = useDawStore((s) => s.midiConnectedDevices);
  const setMidiConnectedDevices = useDawStore((s) => s.setMidiConnectedDevices);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const isMobile = useMobile();

  const pianoTrack =
    (isKeysTrack(track) ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && isKeysTrack(t)) ||
    tracks.find((t) => isKeysTrack(t));

  const [baseOctave, setBaseOctave] = useState<number>(3);
  const [singleOctave, setSingleOctave] = useState<number>(4);
  const [visibleBars, setVisibleBars] = useState<(typeof BAR_ZOOM_OPTIONS)[number]>(2);
  const [barOffset, setBarOffset] = useState<number>(0);
  const [selectedGrid, setSelectedGrid] = useState<number>(1);
  const [velocity, setVelocity] = useState<number>(0.85);
  const [activeAuditionPitch, setActiveAuditionPitch] = useState<string | null>(null);
  const [isKeyRecEnabled, setIsKeyRecEnabled] = useState<boolean>(true);
  const [stepCursor, setStepCursor] = useState<number>(0);
  const [localScaleLock, setLocalScaleLock] = useState<boolean>(true);
  const [patchId, setPatchId] = useState<string>(() => resolveTrackPatchId(pianoTrack));
  const [sceneBPatchId, setSceneBPatchId] = useState<string>('acid');
  const [synthBank, setSynthBank] = useState<'quick' | 'osc' | 'filt' | 'amp' | 'fenv' | 'fx' | 'mod'>('quick');
  const [chordStamp, setChordStamp] = useState<ChordStampId>('off');
  const [laneMode, setLaneMode] = useState<ExpressionLaneMode>('velocity');
  const [modParamIdx, setModParamIdx] = useState<number>(0);
  const [drawAccent, setDrawAccent] = useState<boolean>(false);
  const [drawGlide, setDrawGlide] = useState<boolean>(false);
  const [mutateSeq, setMutateSeq] = useState<number>(1);
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(() => new Set());
  const [mpeData, setMpeData] = useState<Record<string, NoteMpeData>>(() =>
    readPersistedMpeMap(pianoTrack, pianoTrack?.midiNotes ?? pianoTrack?.pianoRollNotes ?? EMPTY_NOTES),
  );
  const [selectedMidiDeviceId, setSelectedMidiDeviceId] = useState<string>('');
  const [midiReady, setMidiReady] = useState<boolean>(false);
  const [transcribing, setTranscribing] = useState<boolean>(false);
  const [aiBusy, setAiBusy] = useState<'reimagine' | 'arrange' | null>(null);

  const rollCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const laneCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const midiFileInputRef = useRef<HTMLInputElement | null>(null);
  const rollSizeRef = useRef({ w: 600, h: 240, dpr: 1 });
  const laneSizeRef = useRef({ w: 600, h: 42, dpr: 1 });
  const playheadStepRef = useRef<number>(-1);
  const dragRef = useRef<DragMode>({ kind: 'none' });
  const laneDragNoteIdRef = useRef<string | null>(null);
  const aiWatchAbortRef = useRef<AbortController | null>(null);

  const scaleLocked = controlledScaleLock !== undefined ? controlledScaleLock : localScaleLock;
  const toggleScaleLock = onToggleScaleLock ?? (() => setLocalScaleLock((v) => !v));

  const scaleInfo = useMemo(() => parseKeyScaleSemitones(keyScale), [keyScale]);
  const chordRef = useMemo(() => getScaleAndChordReference(keyScale), [keyScale]);
  const transformScaleId: Scale = useMemo(
    () => (chordRef.mode === 'major' ? 'major' : 'minor'),
    [chordRef.mode],
  );

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'pianoroll',
    ownerId: 'keys',
    trackId: pianoTrack?.id,
    createGuideTarget: 'keys.create',
    createDescription: 'Use CREATE KEYS TRACK to add a Keys lane.',
    modalStepIds: ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'],
    focusForStep: (step) => (step.id === 'J1' ? '[data-guide="keys.note-grid"] button' : undefined),
  });
  useModalTabSwitch('keys', setIsModalOpen);

  const isSingleOctaveView = isMobile || (inline && !isModalOpen);

  const chordGuide = useMemo(
    () => buildChordGuide(scaleInfo.rootSemi, transformScaleId, isSingleOctaveView ? singleOctave : baseOctave),
    [scaleInfo.rootSemi, transformScaleId, isSingleOctaveView, singleOctave, baseOctave],
  );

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

  const maxBarOffset = Math.max(0, MAX_BARS - visibleBars);
  const safeBarOffset = Math.max(0, Math.min(barOffset, maxBarOffset));
  const viewStartStep = safeBarOffset * STEPS_PER_BAR;
  const visibleSteps = visibleBars * STEPS_PER_BAR;
  const viewEndStep = viewStartStep + visibleSteps;

  const notes = pianoTrack?.midiNotes ?? pianoTrack?.pianoRollNotes ?? EMPTY_NOTES;
  const pianoLoopSteps = useMemo(
    () => computePianoLoopSteps(notes, viewEndStep),
    [notes, viewEndStep],
  );

  useEffect(() => {
    setStepCursor((prev) => {
      if (prev >= viewStartStep && prev < viewEndStep) return prev;
      return viewStartStep;
    });
  }, [viewStartStep, viewEndStep]);

  const ensurePianoTrack = useCallback(
    () => pianoTrack ?? addTrack('pianoroll', 'Keys', { openModal: false }),
    [pianoTrack, addTrack],
  );

  const replaceTrackNotes = useCallback(
    (trackId: string, nextNotes: PianoRollNote[]) => {
      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                isWip: true,
                mounted: true,
                muted: false,
                pianoRollNotes: nextNotes,
                midiNotes: nextNotes,
              }
            : t,
        ),
      }));
      const updated = useDawStore.getState().tracks.find((t) => t.id === trackId);
      if (updated) dawEngine.scheduleTrack(updated);
    },
    [],
  );

  // Re-hydrate persisted patchId & per-note MPE when switching tracks or restoring snapshots
  const synthDevice = useMemo(
    () => (pianoTrack?.devices ?? []).find((d) => isSynthPluginDevice(d)) ?? null,
    [pianoTrack?.devices],
  );
  const synthMpeSig = typeof synthDevice?.params?.mpeMap === 'string' ? synthDevice.params.mpeMap : '';
  const synthPatchSig = `${String(synthDevice?.params?.patchId ?? '')}:${String(synthDevice?.params?.['0'] ?? '')}`;

  useEffect(() => {
    setPatchId(resolveTrackPatchId(pianoTrack));
  }, [pianoTrack?.id, synthPatchSig]);

  useEffect(() => {
    setMpeData(readPersistedMpeMap(pianoTrack, notes));
  }, [pianoTrack?.id, synthMpeSig, notes]);

  const updateSynthParams = useCallback(
    (patch: Record<string, number | string | boolean>) => {
      const target = pianoTrack ?? ensurePianoTrack();
      const existing = (target.devices ?? []).find((d) => isSynthPluginDevice(d));
      if (existing) {
        for (const [k, v] of Object.entries(patch)) {
          if (typeof v === 'number' && Number.isFinite(v) && k.length > 0 && Number.isFinite(Number(k))) {
            wclapHost.setParam(existing.id, Number(k), v);
          }
        }
        updateTrackDevice(target.id, existing.id, { params: { ...existing.params, ...patch } });
      } else {
        const created = addTrackDevice(target.id, 'wclap', 'Synth');
        updateTrackDevice(target.id, created.id, {
          pluginId: SYNTH_PLUGIN_ID,
          name: 'Synth',
          enabled: true,
          bypassed: false,
          params: { ...DEFAULT_SYNTH_PLUGIN_PARAMS, ...patch },
        });
      }
    },
    [pianoTrack, ensurePianoTrack, updateTrackDevice, addTrackDevice],
  );

  const activeWave = useMemo(
    () => SYNTH_PATCHES.find((p) => p.id === patchId)?.wave ?? 'rhodes',
    [patchId],
  );

  const handlePatchChange = useCallback(
    (nextPatchId: string) => {
      setPatchId(nextPatchId);
      const wave = SYNTH_PATCHES.find((p) => p.id === nextPatchId)?.wave ?? 'rhodes';
      if (pianoTrack) {
        updateSynthParams({ ...resolveSynthWaveParams(wave), patchId: nextPatchId });
        previewKeysLayer({
          trackId: pianoTrack.id,
          notes,
          wave,
          bpm,
          keyScale,
          durationSec: duration || 60,
        });
      }
    },
    [pianoTrack, notes, updateSynthParams, bpm, keyScale, duration],
  );

  useEffect(
    () => () => {
      clearDraftPreview(DRAFT_KEYS_PREVIEW_ID);
      aiWatchAbortRef.current?.abort();
      aiWatchAbortRef.current = null;
    },
    [],
  );

  // Hardware Web MIDI initialization & hot-plug sync
  const syncMidiDevices = useCallback(() => {
    const hostAny = midiHost as unknown as {
      getDevices?: () => MidiDeviceInfo[];
      listInputs?: () => MidiDeviceInfo[];
      getSelectedDeviceId?: () => string | null;
    };
    const devs = typeof hostAny.getDevices === 'function'
      ? hostAny.getDevices()
      : typeof hostAny.listInputs === 'function'
        ? hostAny.listInputs()
        : [];
    setMidiConnectedDevices(devs.map((d) => ({ id: d.id, name: d.name })));
    const sel = hostAny.getSelectedDeviceId?.() ?? '';
    if (sel) setSelectedMidiDeviceId(sel);
  }, [setMidiConnectedDevices]);

  const handleConnectMidi = useCallback(async () => {
    const ok = await midiHost.init().catch((err) => {
      console.warn('[Keys] MIDI host init failed:', err);
      return false;
    });
    setMidiReady(ok);
    syncMidiDevices();
    const hostAny = midiHost as unknown as { setMpeEnabled?: (on: boolean) => void };
    hostAny.setMpeEnabled?.(true);
    if (ok) {
      toast.success('Hardware MIDI listening');
    } else {
      toast.info('No MIDI hardware detected in this browser');
    }
  }, [syncMidiDevices]);

  useEffect(() => {
    if (!inline && !isModalOpen) return;
    const hostAny = midiHost as unknown as {
      onDevicesChange?: (cb: (devs: MidiDeviceInfo[]) => void) => () => void;
      setTargetTrack?: (id: string) => void;
    };
    if (pianoTrack) {
      hostAny.setTargetTrack?.(pianoTrack.id);
    }
    syncMidiDevices();
    return hostAny.onDevicesChange?.((devs) => {
      setMidiConnectedDevices(devs.map((d) => ({ id: d.id, name: d.name })));
    });
  }, [inline, isModalOpen, pianoTrack, setMidiConnectedDevices, syncMidiDevices]);

  const handleSelectMidiDevice = (deviceId: string) => {
    setSelectedMidiDeviceId(deviceId);
    const hostAny = midiHost as unknown as { selectDevice?: (id: string | null) => void };
    hostAny.selectDevice?.(deviceId || null);
  };

  const handleKeyAudition = useCallback(
    (pitch: string, vel = velocity) => {
      setActiveAuditionPitch(pitch);
      const targetId = pianoTrack?.id ?? DRAFT_KEYS_PREVIEW_ID;
      const midi = pitchToMidi(pitch);
      void dawEngine
        .init()
        .then(() => dspHost.ensureSynthPlugin(targetId, activeWave))
        .then(() => {
          const pushFn = (
            dspHost as unknown as {
              pushNote?: (
                id: string,
                n: { pitch: number; velocity?: number; isOn?: boolean | 0 | 1 | 2; kind?: 'synth' },
              ) => void;
            }
          ).pushNote;
          if (typeof pushFn === 'function') {
            pushFn.call(dspHost, targetId, { pitch: midi, velocity: vel, isOn: 1, kind: 'synth' });
            setTimeout(() => {
              pushFn.call(dspHost, targetId, { pitch: midi, velocity: 0, isOn: 0, kind: 'synth' });
            }, 260);
          } else {
            dspHost.triggerSynthNote(targetId, {
              midi,
              velocity: vel,
              durationSec: 0.32,
              wave: activeWave,
            });
          }
        })
        .catch((err) => {
          console.warn('[Keys] Audition note failed:', err);
        });
      setTimeout(() => setActiveAuditionPitch(null), 220);
    },
    [pianoTrack?.id, velocity, activeWave],
  );

  const handleQuickAddCell = useCallback(
    (pitch: string, timeStep: number) => {
      setStepCursor(timeStep);
      const existing = notes.find((n) => n.pitch === pitch && Math.floor(n.startTime) === timeStep);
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
        const step = Math.min(MAX_TOTAL_STEPS - 1, Math.max(0, Math.floor(stepCursor)));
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
        setStepCursor((prev) => advancePianoStepCursor(prev, advance, viewStartStep, viewEndStep));
      }
    },
    [ensurePianoTrack, handleKeyAudition, stepCursor, notes, addPianoRollNote, selectedGrid, velocity, viewStartStep, viewEndStep],
  );

  // WebMIDI hardware input support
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
    maxSteps: pianoLoopSteps,
    stepSize: Math.max(1, Math.round(selectedGrid)),
    onTriggerPitch: handleMusicalTypingTrigger,
    recordEnabled: isKeyRecEnabled,
  });

  // Delete selected notes on Delete/Backspace when modal open
  useEffect(() => {
    if (!isModalOpen && !inline) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNoteIds.size > 0 && pianoTrack) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault();
        pushHistory();
        const remaining = notes.filter((n) => !selectedNoteIds.has(n.id));
        replaceTrackNotes(pianoTrack.id, remaining);
        setSelectedNoteIds(new Set());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isModalOpen, inline, selectedNoteIds, pianoTrack, notes, pushHistory, replaceTrackNotes]);

  // ── HIGH-DPI CANVAS2D PIANO ROLL RENDERER (< 1ms paint, ResizeObserver DPR) ──
  const GUTTER_W = 54;
  const RULER_H = 18;

  const paintRoll = useCallback(() => {
    const canvas = rollCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { w, h, dpr } = rollSizeRef.current;
    const gridX = GUTTER_W;
    const gridY = RULER_H;
    const gridW = Math.max(40, w - gridX);
    const gridH = Math.max(40, h - gridY);
    const rowCount = Math.max(1, pitches.length);
    const rowH = gridH / rowCount;
    const stepW = gridW / visibleSteps;

    const pal = readPluginPalette();
    const noteColors = [pal.primary, pal.accent, pal.secondary, pal.amber] as const;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Top Ruler (Bars & Beats)
    ctx.fillStyle = pal.surface1;
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(w, RULER_H - 0.5);
    ctx.stroke();

    ctx.font = 'bold 10px "Courier New", monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = pal.inkDim;
    ctx.textAlign = 'center';
    ctx.fillText('KEY', GUTTER_W * 0.5, RULER_H * 0.5);

    for (let s = 0; s <= visibleSteps; s++) {
      const absStep = viewStartStep + s;
      const x = Math.round(gridX + s * stepW) + 0.5;
      const isBar = absStep % STEPS_PER_BAR === 0;
      const isBeat = absStep % 4 === 0;
      if (isBar && s < visibleSteps) {
        const barNum = Math.floor(absStep / STEPS_PER_BAR) + 1;
        ctx.fillStyle = pal.accent;
        ctx.textAlign = 'left';
        ctx.fillText(`BAR ${barNum}`, x + 4, RULER_H * 0.5);
      } else if (isBeat && visibleBars <= 4 && s < visibleSteps) {
        const beatNum = (Math.floor(absStep / 4) % 4) + 1;
        ctx.fillStyle = pal.inkMuted;
        ctx.textAlign = 'left';
        ctx.fillText(`.${beatNum}`, x + 3, RULER_H * 0.5);
      }
    }

    // Rows (Scale Lock Tinting + Piano Gutter)
    for (let r = 0; r < rowCount; r++) {
      const pitch = pitches[r];
      const isSharp = pitch.includes('#');
      const midi = pitchToMidi(pitch);
      const inScale = !scaleLocked || scaleInfo.semitoneSet.has(midi % 12);
      const isRoot = midi % 12 === scaleInfo.rootSemi;
      const y = gridY + r * rowH;

      // Grid row fill
      if (!inScale) {
        ctx.fillStyle = colorAlpha(pal.surface0, 0.85);
      } else if (isRoot) {
        ctx.fillStyle = colorAlpha(pal.primary, 0.08);
      } else if (isSharp) {
        ctx.fillStyle = colorAlpha(pal.surface1, 0.72);
      } else {
        ctx.fillStyle = pal.surface0;
      }
      ctx.fillRect(gridX, y, gridW, rowH);

      // Horizontal row divider
      ctx.fillStyle = isRoot ? colorAlpha(pal.primary, 0.2) : colorAlpha(pal.ink, 0.05);
      ctx.fillRect(gridX, y + rowH - 1, gridW, 1);

      // Piano Key Gutter
      const isLit = activeAuditionPitch === pitch || heldPitches.has(pitch);
      ctx.fillStyle = isLit
        ? colorAlpha(pal.primary, 0.34)
        : isSharp
          ? pal.surface0
          : inScale
            ? pal.surface2
            : pal.surface1;
      ctx.fillRect(0, y, GUTTER_W - 1, rowH - 1);

      // Root dot indicator in gutter
      if (isRoot && scaleLocked) {
        ctx.fillStyle = pal.primary;
        ctx.fillRect(2, y + 2, 3, Math.max(2, rowH - 4));
      }

      if (rowH >= 9 || pitch.startsWith('C') || isRoot) {
        ctx.font = rowH >= 13 ? 'bold 10px "Courier New", monospace' : 'bold 8px "Courier New", monospace';
        ctx.fillStyle = isLit ? pal.primary : !inScale ? pal.inkMuted : isSharp ? pal.inkDim : pal.ink;
        ctx.textAlign = 'right';
        ctx.fillText(pitch, GUTTER_W - 5, y + rowH * 0.5);
      }
    }

    // Gutter border
    ctx.fillStyle = pal.borderHi;
    ctx.fillRect(GUTTER_W - 1, 0, 1, h);

    // Vertical step/beat/bar lines
    for (let s = 0; s <= visibleSteps; s++) {
      const absStep = viewStartStep + s;
      const x = Math.round(gridX + s * stepW) + 0.5;
      const isBar = absStep % STEPS_PER_BAR === 0;
      const isBeat = absStep % 4 === 0;
      if (visibleBars >= 8 && !isBeat && !isBar) continue;
      ctx.strokeStyle = isBar
        ? colorAlpha(pal.accent, 0.28)
        : isBeat
          ? colorAlpha(pal.ink, 0.14)
          : colorAlpha(pal.ink, 0.05);
      ctx.lineWidth = isBar ? 1.2 : 1;
      ctx.beginPath();
      ctx.moveTo(x, gridY);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Active Step Recording Cursor column highlight
    if (isKeyRecEnabled && stepCursor >= viewStartStep && stepCursor < viewEndStep) {
      const cx = gridX + (stepCursor - viewStartStep) * stepW;
      ctx.fillStyle = colorAlpha(pal.accent, 0.1);
      ctx.fillRect(cx, gridY, Math.max(2, stepW * selectedGrid), gridH);
    }

    // Render Notes
    notes.forEach((n, idx) => {
      if (n.startTime + n.duration <= viewStartStep || n.startTime >= viewEndStep) return;
      const rowIdx = pitches.indexOf(n.pitch);
      if (rowIdx === -1) return;

      const x0 = gridX + Math.max(0, n.startTime - viewStartStep) * stepW;
      const x1 = gridX + Math.min(visibleSteps, n.startTime + n.duration - viewStartStep) * stepW;
      const nw = Math.max(6, x1 - x0 - 1);
      const ny = gridY + rowIdx * rowH + 1;
      const nh = Math.max(4, rowH - 2);
      const isSel = selectedNoteIds.has(n.id);
      const color = noteColors[idx % noteColors.length];
      const alpha = 0.4 + Math.max(0.05, Math.min(1, n.velocity || 0.8)) * 0.55;

      ctx.fillStyle = isSel ? colorAlpha(pal.ink, 0.26) : color;
      ctx.globalAlpha = isSel ? 0.92 : alpha * 0.42;
      ctx.fillRect(x0 + 0.5, ny, nw, nh);

      ctx.globalAlpha = 1;
      ctx.strokeStyle = isSel ? pal.ink : color;
      ctx.lineWidth = isSel ? 1.6 : 1;
      ctx.strokeRect(x0 + 0.5, ny + 0.5, Math.max(4, nw - 1), Math.max(3, nh - 1));

      // Right-edge resize handle accent
      ctx.fillStyle = isSel ? pal.ink : n.accent ? pal.amber : color;
      ctx.fillRect(x0 + nw - 3, ny + 1, 2.5, Math.max(2, nh - 2));

      // Acid / MPE Accent & Glide markers
      if (n.accent) {
        ctx.fillStyle = pal.amber;
        ctx.fillRect(x0 + 1, ny + 1, 3, Math.max(2, nh - 2));
      }
      if (n.glide) {
        ctx.fillStyle = pal.accent;
        ctx.fillRect(x0 + 1, ny + nh - 2, Math.max(4, nw - 2), 2);
      }

      if (nw >= 24 && nh >= 10) {
        ctx.font = 'bold 9px "Courier New", monospace';
        ctx.fillStyle = pal.ink;
        ctx.textAlign = 'left';
        const tag = `${n.accent ? '>' : ''}${n.pitch}${n.glide ? '~' : ''}`;
        ctx.fillText(tag, x0 + (n.accent ? 6 : 4), ny + nh * 0.5);
      }
    });

    // Marquee Selection Box
    if (dragRef.current.kind === 'marquee') {
      const m = dragRef.current;
      const mx = Math.min(m.x0, m.x1);
      const my = Math.min(m.y0, m.y1);
      const mw = Math.abs(m.x1 - m.x0);
      const mh = Math.abs(m.y1 - m.y0);
      ctx.fillStyle = colorAlpha(pal.accent, 0.14);
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(mx + 0.5, my + 0.5, mw, mh);
      ctx.setLineDash([]);
    }

    // Live Playhead Sweep
    const phStep = playheadStepRef.current;
    if (phStep >= viewStartStep && phStep <= viewEndStep) {
      const px = gridX + (phStep - viewStartStep) * stepW;
      ctx.fillStyle = pal.primary;
      ctx.fillRect(px - 0.75, 0, 1.5, h);
    }

    ctx.restore();
  }, [
    pitches,
    visibleSteps,
    viewStartStep,
    viewEndStep,
    visibleBars,
    scaleLocked,
    scaleInfo,
    activeAuditionPitch,
    heldPitches,
    isKeyRecEnabled,
    stepCursor,
    selectedGrid,
    notes,
    selectedNoteIds,
  ]);

  const paintLane = useCallback(() => {
    const canvas = laneCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { w, h, dpr } = laneSizeRef.current;
    const stepW = Math.max(1, w) / visibleSteps;

    const pal = readPluginPalette();
    const noteColors = [pal.primary, pal.accent, pal.secondary, pal.amber] as const;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Subtle beat lines
    for (let s = 0; s <= visibleSteps; s += 4) {
      const x = Math.round(s * stepW) + 0.5;
      ctx.fillStyle = s % 16 === 0 ? colorAlpha(pal.accent, 0.22) : colorAlpha(pal.ink, 0.07);
      ctx.fillRect(x, 0, 1, h);
    }

    // Center zero line for bipolar MPE pitch bend and per-note Event Modulators
    if (laneMode === 'pitch' || laneMode === 'mod') {
      ctx.fillStyle = colorAlpha(pal.ink, 0.16);
      ctx.fillRect(0, Math.round(h * 0.5), w, 1);
    }

    notes.forEach((n, idx) => {
      if (n.startTime < viewStartStep || n.startTime >= viewEndStep) return;
      const x = (n.startTime - viewStartStep) * stepW + 4;
      const color =
        laneMode === 'velocity'
          ? noteColors[idx % noteColors.length]
          : laneMode === 'slide'
            ? pal.accent
            : laneMode === 'mod'
              ? pal.amber
              : pal.secondary;
      const mpe = mpeData[n.id] ?? { slide: 0.5, pitch: 0, mod: 0 };

      if (laneMode === 'pitch' || laneMode === 'mod') {
        const midY = h * 0.5;
        const norm =
          laneMode === 'pitch'
            ? Math.max(-1, Math.min(1, mpe.pitch / 12))
            : Math.max(-1, Math.min(1, mpe.mod ?? n.mod ?? 0));
        const tipY = midY - norm * (midY - 5);
        ctx.fillStyle = color;
        ctx.fillRect(x - 1, Math.min(midY, tipY), 2.5, Math.max(2, Math.abs(tipY - midY)));
        ctx.beginPath();
        ctx.arc(x, tipY, 3.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const val = laneMode === 'velocity' ? Math.max(0.05, Math.min(1, n.velocity || 0.8)) : mpe.slide;
        const stalkH = Math.max(4, val * (h - 8));
        const topY = h - stalkH;
        ctx.fillStyle = color;
        ctx.fillRect(x - 1, topY, 2.5, stalkH);
        ctx.beginPath();
        ctx.arc(x, topY, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    ctx.restore();
  }, [notes, viewStartStep, viewEndStep, visibleSteps, laneMode, mpeData]);

  useEffect(() => {
    paintRoll();
    paintLane();
  }, [paintRoll, paintLane]);

  // ResizeObserver for DPR-cached zero-layout-thrash Canvas2D sizing
  useEffect(() => {
    if (!isModalOpen && !inline) return;
    const roll = rollCanvasRef.current;
    const lane = laneCanvasRef.current;

    const syncCanvas = (
      canvas: HTMLCanvasElement | null,
      ref: React.MutableRefObject<{ w: number; h: number; dpr: number }>,
      fallbackW: number,
      fallbackH: number,
    ) => {
      if (!canvas) return;
      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const w = Math.max(120, Math.round(canvas.clientWidth || fallbackW));
      const h = Math.max(32, Math.round(canvas.clientHeight || fallbackH));
      ref.current = { w, h, dpr };
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
    };

    syncCanvas(roll, rollSizeRef, 600, 240);
    syncCanvas(lane, laneSizeRef, 600, 42);
    paintRoll();
    paintLane();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        syncCanvas(roll, rollSizeRef, 600, 240);
        syncCanvas(lane, laneSizeRef, 600, 42);
        paintRoll();
        paintLane();
      });
      if (roll) observer.observe(roll);
      if (lane) observer.observe(lane);
    }
    return () => observer?.disconnect();
  }, [isModalOpen, inline, paintRoll, paintLane]);

  // 120Hz zero-re-render playhead sweep directly on Canvas2D (aligned across all bars 1–8)
  useEffect(() => {
    if (!isModalOpen && !inline) return;
    const stepSec = 60 / Math.max(30, bpm) / 4;
    const loopDur = pianoLoopSteps * stepSec;
    return dspHost.subscribeTime((sec) => {
      const loopPos = ((sec % loopDur) + loopDur) % loopDur;
      playheadStepRef.current = loopPos / stepSec;
      paintRoll();
    });
  }, [isModalOpen, inline, bpm, pianoLoopSteps, paintRoll]);

  // ── POINTER INTERACTIONS ON CANVAS2D PIANO ROLL ────────────────────────────
  const hitTestRoll = (x: number, y: number) => {
    const { w, h } = rollSizeRef.current;
    const gridW = Math.max(40, w - GUTTER_W);
    const gridH = Math.max(40, h - RULER_H);
    const rowH = gridH / Math.max(1, pitches.length);
    const stepW = gridW / visibleSteps;

    const rowIdx = Math.max(0, Math.min(pitches.length - 1, Math.floor((y - RULER_H) / rowH)));
    const rawStep = viewStartStep + (x - GUTTER_W) / stepW;
    const snappedStep = Math.max(0, Math.min(MAX_TOTAL_STEPS - selectedGrid, Math.floor(rawStep / selectedGrid) * selectedGrid));

    if (x < GUTTER_W && y >= RULER_H) {
      return { region: 'gutter' as const, rowIdx, rawStep, snappedStep, note: null, edge: false };
    }
    if (y < RULER_H) {
      return { region: 'ruler' as const, rowIdx, rawStep, snappedStep, note: null, edge: false };
    }

    for (let i = notes.length - 1; i >= 0; i--) {
      const n = notes[i];
      const nRow = pitches.indexOf(n.pitch);
      if (nRow === -1) continue;
      const ny0 = RULER_H + nRow * rowH;
      const ny1 = ny0 + rowH;
      const nx0 = GUTTER_W + (n.startTime - viewStartStep) * stepW;
      const nx1 = GUTTER_W + (n.startTime + n.duration - viewStartStep) * stepW;
      if (y >= ny0 && y <= ny1 && x >= nx0 && x <= Math.max(nx0 + 8, nx1)) {
        const edge = x >= Math.max(nx0 + 6, nx1 - 8);
        return { region: 'note' as const, rowIdx: nRow, rawStep, snappedStep, note: n, edge };
      }
    }

    return { region: 'grid' as const, rowIdx, rawStep, snappedStep, note: null, edge: false };
  };

  const handleRollPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 2) return; // handled by onContextMenu
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestRoll(x, y);

    if (hit.region === 'gutter') {
      const p = pitches[hit.rowIdx];
      if (p) handleKeyAudition(p);
      return;
    }
    if (hit.region === 'ruler') {
      setStepCursor(Math.floor(hit.snappedStep));
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);

    if (hit.region === 'note' && hit.note) {
      pushHistory();
      if (hit.edge) {
        setSelectedNoteIds(new Set([hit.note.id]));
        dragRef.current = { kind: 'resize', noteId: hit.note.id, startTime: hit.note.startTime };
      } else {
        const nextSel = selectedNoteIds.has(hit.note.id) ? new Set(selectedNoteIds) : new Set([hit.note.id]);
        if (e.shiftKey) {
          for (const id of selectedNoteIds) nextSel.add(id);
        }
        setSelectedNoteIds(nextSel);
        const originals = new Map<string, { startTime: number; midi: number; pitch: string }>();
        for (const n of notes) {
          if (nextSel.has(n.id)) {
            originals.set(n.id, { startTime: n.startTime, midi: n.midi, pitch: n.pitch });
          }
        }
        dragRef.current = {
          kind: 'move',
          anchorStep: hit.rawStep,
          anchorPitchIdx: hit.rowIdx,
          originals,
        };
      }
      return;
    }

    // Shift+drag on empty space -> Marquee Selection!
    if (e.shiftKey) {
      dragRef.current = { kind: 'marquee', x0: x, y0: y, x1: x, y1: y };
      paintRoll();
      return;
    }

    // Create Note or Stamp Chord!
    const rootPitch = pitches[hit.rowIdx];
    if (!rootPitch) return;
    const rootMidi = pitchToMidi(rootPitch);
    const stampSpec = CHORD_STAMPS.find((c) => c.id === chordStamp) ?? CHORD_STAMPS[0];

    pushHistory();
    const target = ensurePianoTrack();
    setStepCursor(Math.floor(hit.snappedStep));
    const currentNotes = target.midiNotes ?? target.pianoRollNotes ?? [];
    const created: PianoRollNote[] = stampSpec.intervals.map((iv, i) => {
      const m = Math.max(24, Math.min(96, rootMidi + iv));
      return {
        id: `note-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        pitch: midiToPitch(m),
        midi: m,
        startTime: hit.snappedStep,
        duration: drawGlide ? Number((selectedGrid + 0.12).toFixed(2)) : selectedGrid,
        velocity: drawAccent ? Math.max(0.94, velocity) : velocity,
        ...(drawAccent ? { accent: true } : {}),
        ...(drawGlide ? { glide: true } : {}),
      };
    });

    for (const c of created) {
      handleKeyAudition(c.pitch, velocity);
    }

    const nextNotes = [...currentNotes, ...created];
    replaceTrackNotes(target.id, nextNotes);
    setSelectedNoteIds(new Set(created.map((c) => c.id)));

    if (created.length === 1) {
      dragRef.current = {
        kind: 'create',
        noteId: created[0].id,
        pitchIdx: hit.rowIdx,
        anchorStep: hit.snappedStep,
      };
    }
  };

  const handleRollPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (drag.kind === 'none') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { w, h } = rollSizeRef.current;
    const gridW = Math.max(40, w - GUTTER_W);
    const gridH = Math.max(40, h - RULER_H);
    const rowH = gridH / Math.max(1, pitches.length);
    const stepW = gridW / visibleSteps;

    if (drag.kind === 'marquee') {
      drag.x1 = x;
      drag.y1 = y;
      const minX = Math.min(drag.x0, drag.x1);
      const maxX = Math.max(drag.x0, drag.x1);
      const minY = Math.min(drag.y0, drag.y1);
      const maxY = Math.max(drag.y0, drag.y1);
      const nextSel = new Set<string>();
      for (const n of notes) {
        const r = pitches.indexOf(n.pitch);
        if (r === -1) continue;
        const nx0 = GUTTER_W + (n.startTime - viewStartStep) * stepW;
        const nx1 = GUTTER_W + (n.startTime + n.duration - viewStartStep) * stepW;
        const ny0 = RULER_H + r * rowH;
        const ny1 = ny0 + rowH;
        if (nx1 >= minX && nx0 <= maxX && ny1 >= minY && ny0 <= maxY) {
          nextSel.add(n.id);
        }
      }
      setSelectedNoteIds(nextSel);
      paintRoll();
      return;
    }

    if (!pianoTrack) return;
    const rawStep = viewStartStep + (x - GUTTER_W) / stepW;

    if (drag.kind === 'create' || drag.kind === 'resize') {
      const start = drag.kind === 'create' ? drag.anchorStep : drag.startTime;
      const newDur = Math.max(
        selectedGrid,
        Math.round(Math.max(selectedGrid, rawStep - start) / selectedGrid) * selectedGrid,
      );
      const nextNotes = notes.map((n) => (n.id === drag.noteId ? { ...n, duration: newDur } : n));
      replaceTrackNotes(pianoTrack.id, nextNotes);
      return;
    }

    if (drag.kind === 'move') {
      const deltaSteps = Math.round((rawStep - drag.anchorStep) / selectedGrid) * selectedGrid;
      const curRow = Math.max(0, Math.min(pitches.length - 1, Math.floor((y - RULER_H) / rowH)));
      const deltaSemi = drag.anchorPitchIdx - curRow; // moving up rows = higher pitch
      const nextNotes = notes.map((n) => {
        const orig = drag.originals.get(n.id);
        if (!orig) return n;
        const nextMidi = Math.max(24, Math.min(96, orig.midi + deltaSemi));
        const nextStart = Math.max(0, Math.min(MAX_TOTAL_STEPS - n.duration, orig.startTime + deltaSteps));
        return {
          ...n,
          midi: nextMidi,
          pitch: midiToPitch(nextMidi),
          startTime: nextStart,
        };
      });
      replaceTrackNotes(pianoTrack.id, nextNotes);
    }
  };

  const handleRollPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current.kind === 'none') return;
    dragRef.current = { kind: 'none' };
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (err) {
      console.warn('[Keys] releasePointerCapture warning:', err);
    }
    paintRoll();
  };

  const handleRollContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (!pianoTrack) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestRoll(e.clientX - rect.left, e.clientY - rect.top);
    if (hit.region === 'note' && hit.note) {
      pushHistory();
      removePianoRollNote(pianoTrack.id, hit.note.id);
    }
  };

  const handleRollDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!pianoTrack) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestRoll(e.clientX - rect.left, e.clientY - rect.top);
    if (hit.region === 'note' && hit.note) {
      pushHistory();
      removePianoRollNote(pianoTrack.id, hit.note.id);
    }
  };

  // Bottom Expression Lane pointer editing (Velocity / MPE Slide / MPE Pitch)
  const applyLanePointer = (clientX: number, clientY: number, rect: DOMRect, lockNote: boolean) => {
    if (!pianoTrack || notes.length === 0) return;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const normY = 1 - Math.max(0, Math.min(1, y / Math.max(1, rect.height)));
    const stepW = Math.max(1, rect.width) / visibleSteps;

    let targetId = laneDragNoteIdRef.current;
    if (lockNote || !targetId) {
      let bestDist = 18;
      let best: PianoRollNote | null = null;
      for (const n of notes) {
        if (n.startTime < viewStartStep || n.startTime >= viewEndStep) continue;
        const nx = (n.startTime - viewStartStep) * stepW + 4;
        const d = Math.abs(x - nx);
        if (d < bestDist) {
          bestDist = d;
          best = n;
        }
      }
      targetId = best?.id ?? null;
      laneDragNoteIdRef.current = targetId;
    }

    if (!targetId) return;
    const targetNote = notes.find((n) => n.id === targetId);
    if (!targetNote) return;

    if (laneMode === 'velocity') {
      const nextVel = Math.max(0.08, Math.min(1, Number(normY.toFixed(2))));
      replaceTrackNotes(
        pianoTrack.id,
        notes.map((n) => (n.id === targetId ? { ...n, velocity: nextVel } : n)),
      );
    } else if (laneMode === 'mod') {
      const prev = mpeData[targetId] ?? { slide: 0.5, pitch: 0, mod: 0 };
      const modVal = Number((normY * 2 - 1).toFixed(2));
      const nextMpe: NoteMpeData = { ...prev, mod: modVal };
      const mergedMpe = { ...mpeData, [targetId]: nextMpe };
      setMpeData(mergedMpe);
      const nextNotes = notes.map((n) =>
        n.id === targetId ? ({ ...n, mod: modVal } as PianoRollNote) : n,
      );
      replaceTrackNotes(pianoTrack.id, nextNotes);
      updateSynthParams({ mpeMap: JSON.stringify(mergedMpe) });
      const activeModTarget = MOD_PARAM_TARGETS[modParamIdx] ?? MOD_PARAM_TARGETS[0];
      const activeSynthDev = (pianoTrack.devices ?? []).find((d) => isSynthPluginDevice(d));
      if (activeSynthDev && typeof dawEngine?.pushWclapNoteMod === 'function') {
        dawEngine.pushWclapNoteMod(
          pianoTrack.id,
          activeSynthDev.id,
          activeModTarget.id,
          modVal * activeModTarget.scale,
          { key: targetNote.midi, channel: 0, noteId: -1 },
        );
      }
    } else {
      const prev = mpeData[targetId] ?? { slide: 0.5, pitch: 0, mod: 0 };
      const nextMpe: NoteMpeData =
        laneMode === 'slide'
          ? { ...prev, slide: Number(normY.toFixed(2)) }
          : { ...prev, pitch: Number(((normY * 2 - 1) * 12).toFixed(1)) };
      const mergedMpe = { ...mpeData, [targetId]: nextMpe };
      setMpeData(mergedMpe);
      const nextNotes = notes.map((n) =>
        n.id === targetId
          ? ({ ...n, slide: nextMpe.slide, pitchBend: nextMpe.pitch } as PianoRollNote)
          : n,
      );
      replaceTrackNotes(pianoTrack.id, nextNotes);
      updateSynthParams({ mpeMap: JSON.stringify(mergedMpe) });
      dspHost.pushNote(pianoTrack.id, {
        pitch: targetNote.midi,
        isOn: 2,
        slide: nextMpe.slide,
        pitchBend: nextMpe.pitch,
        kind: 'synth',
      });
    }
  };

  // ── .MID IMPORT / EXPORT ──────────────────────────────────────────────────
  const handleImportMidiFile = async (file: File) => {
    try {
      const bytes = await file.arrayBuffer();
      const parseFn = (
        midiMod as unknown as {
          parseMidiFile?: (b: Uint8Array | ArrayBuffer) => { notes: PianoRollNote[]; bpm: number };
        }
      ).parseMidiFile;
      if (typeof parseFn !== 'function') {
        toast.error('MIDI file importer unavailable');
        return;
      }
      const parsed = parseFn(bytes);
      if (!parsed.notes || parsed.notes.length === 0) {
        toast.info('No notes found in MIDI file');
        return;
      }
      pushHistory();
      const target = ensurePianoTrack();
      replaceTrackNotes(target.id, parsed.notes);
      const maxEnd = Math.max(32, ...parsed.notes.map((n) => n.startTime + n.duration));
      const neededBars = Math.min(8, Math.max(1, Math.ceil(maxEnd / STEPS_PER_BAR)));
      const fitZoom = BAR_ZOOM_OPTIONS.find((b) => b >= neededBars) ?? 8;
      setVisibleBars(fitZoom);
      setBarOffset(0);
      toast.success(`Imported ${parsed.notes.length} notes from ${file.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not import .mid file'));
    }
  };

  const handleExportMidiFile = () => {
    if (notes.length === 0) {
      toast.info('Add notes before exporting .mid');
      return;
    }
    try {
      const exportFn = (
        midiMod as unknown as {
          exportMidiFile?: (
            list: ReadonlyArray<Pick<PianoRollNote, 'midi' | 'startTime' | 'duration' | 'velocity'>>,
            bpm?: number,
          ) => Uint8Array;
        }
      ).exportMidiFile;
      if (typeof exportFn !== 'function') {
        toast.error('MIDI exporter unavailable');
        return;
      }
      const smfBytes = exportFn(notes, bpm);
      const copy = new Uint8Array(smfBytes.byteLength);
      copy.set(smfBytes);
      const blob = new Blob([copy.buffer], { type: 'audio/midi' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const cleanStem = (pianoTrack?.name || 'keys')
        .toLowerCase()
        .split(' ')
        .filter(Boolean)
        .join('-');
      a.download = `${cleanStem}.mid`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Exported ${notes.length} notes to .mid`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'MIDI export failed'));
    }
  };

  const handleLoadStarter = (kind: 'chords' | 'arp' | 'bass' | 'melody') => {
    pushHistory();
    const target = ensurePianoTrack();
    const activeOct = isSingleOctaveView ? singleOctave : baseOctave;
    const starter = buildStarterNotes(kind, keyScale, activeOct);
    if (isSingleOctaveView) {
      if (kind === 'bass') setSingleOctave(Math.max(1, activeOct - 1));
      else if (kind === 'melody') setSingleOctave(Math.min(7, activeOct + 1));
    }
    replaceTrackNotes(
      target.id,
      starter.map((n, idx) => ({ ...n, id: `starter-${Date.now()}-${idx}` })),
    );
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
      const sourceClip = sourceTrack?.clips[0];
      const audioUrl = sourceClip?.url;

      let imported: Array<Omit<PianoRollNote, 'id'>> = [];
      let localSucceeded = false;

      if (sourceTrack && sourceClip) {
        let localBuf: AudioBuffer | undefined =
          sourceClip.buffer ?? dawEngine.getClipAudioBuffer(sourceTrack.id, sourceClip.id);
        if (!localBuf && audioUrl) {
          try {
            localBuf = getCachedDecodedAudioBuffer(audioUrl) ?? (await getDecodedAudioBuffer(audioUrl, 'high'));
          } catch (decodeErr) {
            console.warn('[Keys] Local audio decode unavailable for transcription:', decodeErr);
          }
        }
        if (localBuf) {
          try {
            const instrumentHint = sourceTrack.stemType || sourceTrack.instrumentKind;
            const { notes: localNotes } = await transcribePolyphonicOnnx(
              localBuf,
              bpm,
              instrumentHint ? { instrument: instrumentHint } : undefined,
            );
            imported = localNotes
              .filter((n) => n.startTime < MAX_TOTAL_STEPS)
              .slice(0, 128)
              .map(({ id: _id, ...rest }) => rest);
            localSucceeded = true;
          } catch (localErr) {
            console.warn('[Keys] Local note transcription failed; falling back to remote:', localErr);
          }
        }
      }

      if (!localSucceeded && (songId || audioUrl)) {
        toast.info('Local note detection unavailable; using remote transcription');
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
          .filter((n) => Number.isFinite(n.midi) && n.startSec * stepsPerSec < MAX_TOTAL_STEPS)
          .slice(0, 128)
          .map((n) => ({
            midi: Math.round(n.midi),
            pitch: n.pitchName || midiToPitch(n.midi),
            startTime: Number((n.startSec * stepsPerSec).toFixed(2)),
            duration: Math.max(0.5, Number((n.durationSec * stepsPerSec).toFixed(2))),
            velocity: Number((n.velocity ?? 0.8).toFixed(2)),
          }));
      }

      if (imported.length === 0) {
        toast.info('No clear pitched notes detected in selection');
        return;
      }

      pushHistory();
      const target = ensurePianoTrack();
      replaceTrackNotes(
        target.id,
        imported.map((n, idx) => ({ ...n, id: `tx-${Date.now()}-${idx}` })),
      );
      toast.success(`Transcribed ${imported.length} notes to ${target.name}`);
    } catch (err) {
      console.warn('[Keys] Audio-to-MIDI transcription failed:', err);
      toast.error('Audio-to-MIDI transcription failed');
    } finally {
      setTranscribing(false);
    }
  };

  const applyMidiTransform = useCallback(
    (
      label: string,
      fn: (subset: readonly PianoRollNote[]) => PianoRollNote[],
    ) => {
      if (!pianoTrack || notes.length === 0) {
        toast.info('Add notes first before applying MIDI FX');
        return;
      }
      pushHistory();
      const hasSel = selectedNoteIds.size > 0;
      const targetSubset = hasSel ? notes.filter((n) => selectedNoteIds.has(n.id)) : notes;
      const transformed = fn(targetSubset);
      const nextNotes = hasSel
        ? [...notes.filter((n) => !selectedNoteIds.has(n.id)), ...transformed]
        : transformed;
      replaceTrackNotes(pianoTrack.id, nextNotes);
      toast.success(`Applied ${label}`);
    },
    [notes, pianoTrack, pushHistory, replaceTrackNotes, selectedNoteIds],
  );

  const handleStampGuideChord = useCallback(
    (name: string, midis: readonly number[]) => {
      pushHistory();
      const target = ensurePianoTrack();
      const currentNotes = target.midiNotes ?? target.pianoRollNotes ?? [];
      const created: PianoRollNote[] = midis.map((m, idx) => ({
        id: `chord-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        pitch: midiToPitch(m),
        midi: m,
        startTime: stepCursor,
        duration: Math.max(selectedGrid, 2),
        velocity,
      }));
      for (const n of created) handleKeyAudition(n.pitch, velocity);
      replaceTrackNotes(target.id, [...currentNotes, ...created]);
      setSelectedNoteIds(new Set(created.map((n) => n.id)));
      setStepCursor((prev) =>
        advancePianoStepCursor(prev, Math.max(2, Math.round(selectedGrid)), viewStartStep, viewEndStep),
      );
      toast.success(`Stamped ${name} chord`);
    },
    [ensurePianoTrack, handleKeyAudition, pushHistory, replaceTrackNotes, selectedGrid, stepCursor, velocity, viewStartStep, viewEndStep],
  );

  const handleCaptureRetrospectiveMidi = useCallback(() => {
    const captured = midiHost.captureRetrospectiveMidi(bpm, 30);
    if (captured.length === 0) {
      toast.info('Play your MIDI keyboard first to capture recent notes');
      return;
    }
    pushHistory();
    const target = ensurePianoTrack();
    const existing = target.midiNotes ?? target.pianoRollNotes ?? [];
    const stamped = captured.map((n, idx) => ({
      ...n,
      id: `retro-${Date.now()}-${idx}`,
    }));
    replaceTrackNotes(target.id, [...existing, ...stamped]);
    toast.success(`Captured ${stamped.length} played notes`);
  }, [bpm, ensurePianoTrack, pushHistory, replaceTrackNotes]);

  const handleBurnMidiFx = useCallback(() => {
    pushHistory();
    const target = ensurePianoTrack();
    const currentNotes = target.midiNotes ?? target.pianoRollNotes ?? [];
    const midifxDev = (target.devices ?? []).find(
      (d) => d.kind === 'wclap' && d.pluginId === MIDIFX_PLUGIN_ID && d.enabled && !d.bypassed,
    );
    const activeOct = isSingleOctaveView ? singleOctave : baseOctave;
    const burned = buildMidiFxBurnNotes(
      currentNotes,
      midifxDev?.params,
      viewStartStep,
      visibleSteps,
      scaleInfo,
      activeOct,
    );
    if (burned.length === 0) {
      toast.info('No pattern notes generated to burn');
      return;
    }
    replaceTrackNotes(target.id, burned);
    if (midifxDev) {
      updateTrackDevice(target.id, midifxDev.id, { bypassed: true });
    }
    toast.success(
      `Burned ${burned.length} MIDI note${burned.length === 1 ? '' : 's'}${midifxDev ? ' from MidiFX' : ''}`,
    );
  }, [
    pushHistory,
    ensurePianoTrack,
    isSingleOctaveView,
    singleOctave,
    baseOctave,
    viewStartStep,
    visibleSteps,
    scaleInfo,
    replaceTrackNotes,
    updateTrackDevice,
  ]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPaletteBurn = () => {
      setIsModalOpen(true);
      setTimeout(() => {
        handleBurnMidiFx();
      }, 60);
    };
    window.addEventListener('daw:keys-burn-midifx', onPaletteBurn);
    return () => window.removeEventListener('daw:keys-burn-midifx', onPaletteBurn);
  }, [handleBurnMidiFx, setIsModalOpen]);

  const handleToggleNoteFlag = useCallback(
    (flag: 'accent' | 'glide') => {
      if (pianoTrack && selectedNoteIds.size > 0) {
        pushHistory();
        const selected = notes.filter((n) => selectedNoteIds.has(n.id));
        const allOn = selected.length > 0 && selected.every((n) => Boolean(n[flag]));
        const nextVal = !allOn;
        const nextNotes = notes.map((n) => {
          if (!selectedNoteIds.has(n.id)) return n;
          if (flag === 'accent') {
            return {
              ...n,
              accent: nextVal,
              velocity: nextVal ? Math.max(0.94, n.velocity || 0.85) : Math.min(0.82, n.velocity || 0.82),
            };
          }
          return {
            ...n,
            glide: nextVal,
            duration: nextVal ? Number((n.duration + 0.12).toFixed(2)) : Math.max(0.25, Number((n.duration - 0.12).toFixed(2))),
          };
        });
        replaceTrackNotes(pianoTrack.id, nextNotes);
        toast.message(`${flag === 'accent' ? 'Accent' : 'Glide'} ${nextVal ? 'On' : 'Off'}`);
        return;
      }
      if (flag === 'accent') setDrawAccent((v) => !v);
      else setDrawGlide((v) => !v);
    },
    [pianoTrack, selectedNoteIds, pushHistory, notes, replaceTrackNotes],
  );

  const handleSceneMorphChange = useCallback(
    (morphVal: number) => {
      const m = Math.max(0, Math.min(1, Number(morphVal.toFixed(2))));
      const presetA = SYNTH_WAVE_PRESETS[patchId] ?? DEFAULT_SYNTH_PLUGIN_PARAMS;
      const presetB = SYNTH_WAVE_PRESETS[sceneBPatchId] ?? SYNTH_WAVE_PRESETS.acid ?? DEFAULT_SYNTH_PLUGIN_PARAMS;
      const blended: Record<string, number> = { '41': m };
      for (const k of SYNTH_MORPH_KEYS) {
        const a = presetA[k] ?? DEFAULT_SYNTH_PLUGIN_PARAMS[k] ?? 0;
        const b = presetB[k] ?? DEFAULT_SYNTH_PLUGIN_PARAMS[k] ?? 0;
        blended[k] = Number((a + (b - a) * m).toFixed(3));
      }
      updateSynthParams(blended);
    },
    [patchId, sceneBPatchId, updateSynthParams],
  );

  const handleMidiAiTransform = async (mode: 'reimagine' | 'arrange') => {
    if (aiBusy) return;
    if (!pianoTrack || notes.length === 0) {
      toast.info('Draw or load notes first before rendering with AI');
      return;
    }
    setAiBusy(mode);
    try {
      const maxEndStep = Math.max(16, ...notes.map((n) => n.startTime + n.duration));
      const secPerStep = 60 / Math.max(20, bpm) / 4;
      const renderDur = Math.max(2, Math.min(32, Number((maxEndStep * secPerStep).toFixed(2))));
      dawEngine.scheduleTrack(pianoTrack);
      const wavBlob = await dawEngine.render([pianoTrack.id], renderDur, false, 0);
      if (!songId) {
        toast.info('Open a saved project to render AI takes from notes');
        return;
      }
      const uploadRes = await uploadWav(
        songId,
        wavBlob,
        mode === 'reimagine' ? 'midi-reimagine.wav' : 'midi-arrange.wav',
        'render',
      );
      const uploadJson = (await uploadRes.json().catch((err) => {
        console.warn('[Keys] Failed to parse uploadWav JSON:', err);
        return {};
      })) as { url?: string; error?: string };
      if (!uploadRes.ok || !uploadJson.url) {
        throw new Error(uploadJson.error || 'Could not upload rendered MIDI prompt audio');
      }

      const activePatchName = SYNTH_PATCHES.find((sp) => sp.id === patchId)?.label.toLowerCase() ?? 'synth';
      const prompt =
        mode === 'reimagine'
          ? `Studio acoustic reimagining of ${pianoTrack.name || 'keys'} (${activePatchName}) melody in ${keyScale} at ${Math.round(bpm)} BPM, rich harmonic texture`
          : `Full musical stem arrangement complementing this ${keyScale} ${Math.round(bpm)} BPM chord and melody progression`;

      const endpoint = mode === 'reimagine' ? '/api/editing/remix' : '/api/editing/edit';
      const payload: Record<string, unknown> =
        mode === 'reimagine'
          ? {
              songId,
              task: 'remix',
              prompt,
              audioUrl: uploadJson.url,
              sourceAudioUrl: uploadJson.url,
              start: 0,
              end: renderDur,
              remixStrength: 0.72,
              bpm,
              keyScale,
            }
          : {
              songId,
              task: 'complete',
              prompt,
              audioUrl: uploadJson.url,
              sourceAudioUrl: uploadJson.url,
              start: 0,
              end: renderDur,
              bpm,
              keyScale,
            };

      const res = await submitEdit(endpoint, payload);
      const data = (await res.json().catch((err) => {
        console.warn('[Keys] Failed to parse submitEdit JSON:', err);
        return {};
      })) as {
        take?: any;
        takes?: any[];
        jobId?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `AI ${mode === 'reimagine' ? 'reimagine' : 'arrange'} request failed`);
      }
      const mountNotesResult = (returned: ReturnType<typeof collectReturnedTakes>) => {
        if (returned.length > 1) {
          mountBatchTakesIntoLanes(returned, pianoTrack.id, renderDur);
        } else if (returned[0]?.url) {
          const single = returned[0];
          useDawStore.getState().addClip(pianoTrack.id, {
            id: `clip-${single.id}`,
            name: mode === 'reimagine' ? 'Reimagined' : 'Arranged',
            url: single.url,
            startTime: 0,
            offset: 0,
            duration: renderDur,
          });
        }
        toast.success(
          mode === 'reimagine'
            ? `Reimagined ${returned.length} audio take${returned.length > 1 ? 's' : ''} from notes`
            : `Arranged ${returned.length} companion stem take${returned.length > 1 ? 's' : ''}`,
        );
      };
      const returned = collectReturnedTakes(data);
      if (returned.length > 0) {
        mountNotesResult(returned);
      } else if (data.jobId && songId) {
        toast.info(
          mode === 'reimagine'
            ? 'Reimagine Audio rendering...'
            : 'Arrange Stem rendering...',
        );
        aiWatchAbortRef.current?.abort();
        const ctrl = new AbortController();
        aiWatchAbortRef.current = ctrl;
        const jobTask = mode === 'reimagine' ? 'remix' : 'complete';
        const watchPath = `/api/editing/events/${encodeURIComponent(data.jobId)}?songId=${encodeURIComponent(songId)}&task=${jobTask}`;
        void watch(watchPath, ctrl.signal, (evt) => {
          const evtTakes = collectReturnedTakes(evt);
          if (evtTakes.length > 0) {
            mountNotesResult(evtTakes);
            return true;
          }
          if (evt?.status === 'failed' || evt?.error) {
            toast.error(typeof evt?.error === 'string' ? evt.error : 'AI note render failed');
            return true;
          }
          return evt?.status === 'completed';
        }).catch((watchErr) => {
          console.warn('[Keys] AI transform job watch failed:', watchErr);
        });
      } else {
        toast.success(
          mode === 'reimagine'
            ? 'Reimagine Audio queued from Piano Roll notes'
            : 'Arrange Stem queued from chord/melody lane',
        );
      }
    } catch (err) {
      toast.error(sanitizeUiError(err, 'MIDI-to-Audio AI render failed'));
    } finally {
      setAiBusy(null);
    }
  };

  const handleAddNewKeysTrack = () => {
    const created = addInstrumentTrack('keys');
    setSelectedTrackId(created.id);
    setIsModalOpen(true);
    toast.success(`Created ${created.name} track`);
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

        {/* Multi-Bar Zoom (1–8 bars) + Horizontal Pan */}
        <div className="pianoroll-octave-picker">
          <Tooltip title="Zoom Bars" description="Show 1, 2, 4, or 8 bars across the piano roll">
            <button
              type="button"
              className="pianoroll-mini-btn"
              onClick={() => {
                const idx = BAR_ZOOM_OPTIONS.indexOf(visibleBars);
                const next = BAR_ZOOM_OPTIONS[(idx + 1) % BAR_ZOOM_OPTIONS.length];
                setVisibleBars(next);
                setBarOffset((prev) => Math.min(prev, Math.max(0, MAX_BARS - next)));
              }}
            >
              {visibleBars}B
            </button>
          </Tooltip>
          {maxBarOffset > 0 && (
            <>
              <Tooltip title="Pan Left">
                <button
                  type="button"
                  className="pianoroll-mini-btn wb-keys-step-btn"
                  disabled={safeBarOffset <= 0}
                  onClick={() => setBarOffset((b) => Math.max(0, b - 1))}
                  aria-label="Previous bar"
                >
                  <ChevronLeft size={11} />
                </button>
              </Tooltip>
              <span className="pianoroll-octave-val wb-keys-bar-val">
                {safeBarOffset + 1}–{safeBarOffset + visibleBars}
              </span>
              <Tooltip title="Pan Right">
                <button
                  type="button"
                  className="pianoroll-mini-btn wb-keys-step-btn"
                  disabled={safeBarOffset >= maxBarOffset}
                  onClick={() => setBarOffset((b) => Math.min(maxBarOffset, b + 1))}
                  aria-label="Next bar"
                >
                  <ChevronRight size={11} />
                </button>
              </Tooltip>
            </>
          )}
        </div>

        {/* Hardware MIDI Selector */}
        {midiConnectedDevices.length > 0 ? (
          <Tooltip title="Hardware MIDI Input" description="Select active MIDI controller for live notes & MPE">
            <select
              className="wb-mini-select"
              aria-label="Hardware MIDI input"
              value={selectedMidiDeviceId}
              onChange={(e) => handleSelectMidiDevice(e.target.value)}
            >
              <option value="">ALL MIDI ({midiConnectedDevices.length})</option>
              {midiConnectedDevices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name.slice(0, 18)}
                </option>
              ))}
            </select>
          </Tooltip>
        ) : (
          <Tooltip title="Connect Hardware MIDI" description="Enable MIDI & MPE keyboard input">
            <button
              type="button"
              className={`wb-btn-xs ${midiReady ? 'is-green' : ''}`}
              onClick={() => void handleConnectMidi()}
            >
              <Radio size={10} />
              <span>MIDI</span>
            </button>
          </Tooltip>
        )}
      </div>

      <div className="pianoroll-controls-cluster wb-keys-actions">
        <Tooltip title="Note Division" description="Set step length for new notes and grid quantization">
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

        <input
          ref={midiFileInputRef}
          type="file"
          accept=".mid,.midi,audio/midi"
          className="wb-hidden-input"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void handleImportMidiFile(f);
          }}
        />
        <Tooltip title="Import .mid File" description="Load notes from a Standard MIDI File into this track">
          <button
            type="button"
            className="wb-btn-xs"
            onClick={() => midiFileInputRef.current?.click()}
          >
            <Upload size={10} />
            <span>.MID</span>
          </button>
        </Tooltip>
        <Tooltip title="Export .mid File" description="Download this track's notes as a Standard MIDI File">
          <button
            type="button"
            className="wb-btn-xs"
            disabled={notes.length === 0}
            onClick={handleExportMidiFile}
          >
            <Download size={10} />
            <span>.MID</span>
          </button>
        </Tooltip>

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

        {inModal && (
          <>
            <Tooltip
              title="Reimagine Audio from Notes"
              description="Render these MIDI notes and expression into a studio-grade audio take"
            >
              <button
                type="button"
                className="wb-btn-xs is-green wb-keys-ai-btn"
                disabled={aiBusy !== null || notes.length === 0}
                onClick={() => void handleMidiAiTransform('reimagine')}
              >
                <Sparkles size={11} />
                <span>{aiBusy === 'reimagine' ? 'RENDERING...' : '✦ Reimagine Audio'}</span>
              </button>
            </Tooltip>
            <Tooltip
              title="Arrange Companion Stem"
              description="Generate a complementary accompaniment stem from this chord & melody lane"
            >
              <button
                type="button"
                className="wb-btn-xs is-cyan wb-keys-ai-btn"
                disabled={aiBusy !== null || notes.length === 0}
                onClick={() => void handleMidiAiTransform('arrange')}
              >
                <span>{aiBusy === 'arrange' ? 'ARRANGING...' : 'Arrange Stem'}</span>
              </button>
            </Tooltip>
          </>
        )}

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
            <span className="daw-btn-label wb-keys-lbl-wide">QUANT</span>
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

  const renderCanvasPianoRoll = () => (
    <div data-guide="keys.note-grid" className="wb-canvas-roll-wrap">
      {/* Screen-reader & keyboard quick-insert access without a heavy DOM grid */}
      <button
        type="button"
        className="wb-sr-only-btn"
        aria-label="Add C4 at step 1"
        onClick={() => handleQuickAddCell('C4', 0)}
      >
        Add C4 at step 1
      </button>
      <canvas
        ref={rollCanvasRef}
        className="wb-canvas-roll"
        role="img"
        aria-label="Multi-bar interactive piano roll canvas"
        onPointerDown={handleRollPointerDown}
        onPointerMove={handleRollPointerMove}
        onPointerUp={handleRollPointerUp}
        onPointerCancel={handleRollPointerUp}
        onContextMenu={handleRollContextMenu}
        onDoubleClick={handleRollDoubleClick}
      />
    </div>
  );

  const renderExpressionLane = () => (
    <div className="wb-vel-lane" aria-label="Note velocity and MPE expression lane">
      <div className="wb-vel-gutter wb-mpe-gutter">
        {([
          { id: 'velocity', label: 'VEL', desc: 'Edit per-note velocity' },
          { id: 'slide', label: 'SLIDE', desc: 'Edit per-note timbre slide (CC74)' },
          { id: 'pitch', label: 'PITCH', desc: 'Edit per-note pitch bend' },
          { id: 'mod', label: 'MOD', desc: 'Edit per-note event modulator offset' },
        ] as const).map((m) => (
          <Tooltip key={m.id} title={m.label} description={m.desc}>
            <button
              type="button"
              className={`wb-mpe-tab ${laneMode === m.id ? 'active' : ''}`}
              aria-pressed={laneMode === m.id}
              onClick={() => setLaneMode(m.id)}
            >
              {m.label}
            </button>
          </Tooltip>
        ))}
        {laneMode === 'mod' && (
          <select
            className="wb-mini-select"
            aria-label="Per-note modulator target"
            value={modParamIdx}
            onChange={(e) => setModParamIdx(Number(e.target.value))}
          >
            {MOD_PARAM_TARGETS.map((t, i) => (
              <option key={t.id} value={i}>
                {t.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="wb-vel-stage">
        <canvas
          ref={laneCanvasRef}
          className="wb-lane-canvas"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            applyLanePointer(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), true);
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            applyLanePointer(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), false);
          }}
          onPointerUp={(e) => {
            laneDragNoteIdRef.current = null;
            try {
              e.currentTarget.releasePointerCapture(e.pointerId);
            } catch (err) {
              console.warn('[Keys] Lane pointer capture release warning:', err);
            }
          }}
        />
      </div>
    </div>
  );

  const readSynthNum = (pid: string): number =>
    typeof synthDevice?.params?.[pid] === 'number'
      ? (synthDevice.params[pid] as number)
      : DEFAULT_SYNTH_PLUGIN_PARAMS[pid];
  const synthEngine =
    typeof synthDevice?.params?.['0'] === 'number'
      ? Math.max(0, Math.min(7, Math.round(synthDevice.params['0'])))
      : patchId === 'foldfm'
        ? 7
        : patchId === 'delta'
          ? 6
          : patchId === 'acid'
            ? 5
            : patchId === 'rhodes'
              ? 4
              : patchId === 'supersaw'
                ? 3
                : patchId === 'wavetable'
                  ? 2
                  : patchId === 'tzfm'
                    ? 1
                    : 0;
  const synthShape = readSynthNum('1');
  const synthOscMix = readSynthNum('2');
  const synthDetune = readSynthNum('3');
  const synthSub = readSynthNum('4');
  const synthNoise = readSynthNum('5');
  const synthFilterMode = Math.max(0, Math.min(7, Math.round(readSynthNum('6'))));
  const synthSceneMorph =
    typeof synthDevice?.params?.['41'] === 'number'
      ? Math.max(0, Math.min(1, synthDevice.params['41']))
      : 0;
  const synthCutoff = readSynthNum('7');
  const synthRes = readSynthNum('8');
  const synthEnvDepth = readSynthNum('9');
  const synthKeytrack = readSynthNum('10');
  const synthAmpAttack = readSynthNum('11');
  const synthAmpDecay = readSynthNum('12');
  const synthSustain = readSynthNum('13');
  const synthRelease = readSynthNum('14');
  const synthFiltAttack = readSynthNum('15');
  const synthFiltDecay = readSynthNum('16');
  const synthFiltSustain = readSynthNum('17');
  const synthFiltRelease = readSynthNum('18');
  const synthDrive = readSynthNum('19');
  const synthChorus = readSynthNum('20');
  const synthGainDb = readSynthNum('21');
  const synthLfoRate = readSynthNum('22');
  const synthLfoDepth = readSynthNum('23');
  const synthLfoShape = Math.max(0, Math.min(4, Math.round(readSynthNum('24'))));
  const synthLfoTarget = Math.max(0, Math.min(2, Math.round(readSynthNum('25'))));
  const synthGlide = readSynthNum('26');
  const synthVoiceMode = Math.max(0, Math.min(2, Math.round(readSynthNum('27'))));
  const cutoffLogNorm = Math.round((Math.log(Math.max(40, Math.min(18000, synthCutoff)) / 40) / Math.log(18000 / 40)) * 1000);
  const formatSec = (sec: number): string =>
    sec >= 1 ? `${sec.toFixed(2)}s` : `${Math.round(sec * 1000)}ms`;

  const renderModal = () => (
    <Modal
      guideOwner="keys"
      guideAnchor="keys.roll"
      isOpen={isModalOpen}
      onClose={() => setIsModalOpen(false)}
      title={`PIANO ROLL • ${(pianoTrack?.name || 'KEYS').toUpperCase()}`}
      headerMeta={
        <div className="wb-pill-strip">
          {pianoTrack && (
            <InstrumentInstanceSwitcher
              activeTrackId={pianoTrack.id}
              compact={isMobile}
              onSelectInstance={(inst) => {
                if (!isKeysTrack(inst)) {
                  setIsModalOpen(false);
                }
              }}
            />
          )}
          <InstrumentPlayButton isPlaying={isPlaying} onToggle={handleTogglePlay} shortcut="Space" />
        </div>
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        <InstrumentModalTabs active="keys" />
        {renderToolbar(true)}
        <div className="wb-modal-starter-strip">
          <div className="wb-pill-strip">
            <span className="wb-muted-tag">STAMP:</span>
            {CHORD_STAMPS.map((cs) => (
              <Tooltip
                key={cs.id}
                title={cs.id === 'off' ? 'Single Note Draw' : `Chord Stamp: ${cs.label}`}
                description={cs.id === 'off' ? 'Click & drag to draw individual notes' : `Click grid to stamp a ${cs.label} chord`}
              >
                <button
                  type="button"
                  className={`wb-preset-pill ${chordStamp === cs.id ? 'active' : ''}`}
                  onClick={() => setChordStamp(cs.id)}
                >
                  {cs.label}
                </button>
              </Tooltip>
            ))}
          </div>

          <div className="wb-pill-strip">
            <span className="wb-muted-tag">MIDI FX:</span>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Octave -12', (s) => transposeNotes(s, -12))}>-12</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Octave +12', (s) => transposeNotes(s, 12))}>+12</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Scale Snap', (s) => snapNotesToScale(s, scaleInfo.rootSemi, transformScaleId))}>SNAP</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Humanize', (s) => humanizeNotes(s, 0.14, 0.12))}>HUMAN</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Legato', (s) => legatoNotes(s))}>LEGATO</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Strum', (s) => strumNotes(s, 0.18, 'up'))}>STRUM</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Arp', (s) => arpeggiateNotes(s, 0.5, 'up'))}>ARP</button>
            <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Invert', (s) => invertChordNotes(s, 1))}>INV</button>
            <Tooltip title="Half-Time Stretch" description="Compress note timing and lengths to 0.5x">
              <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Stretch 0.5×', (s) => stretchMidiNotes(s, 0.5))}>½×</button>
            </Tooltip>
            <Tooltip title="Double-Time Stretch" description="Expand note timing and lengths to 2x">
              <button type="button" className="wb-preset-pill" disabled={notes.length === 0} onClick={() => applyMidiTransform('Stretch 2×', (s) => stretchMidiNotes(s, 2))}>2×</button>
            </Tooltip>
            <Tooltip title="Custom MIDI Stretch" description="Scale selected or all notes by a custom time multiplier">
              <select
                className="wb-mini-select"
                aria-label="MIDI time stretch"
                disabled={notes.length === 0}
                value=""
                onChange={(e) => {
                  const f = parseFloat(e.target.value);
                  if (Number.isFinite(f) && f > 0) {
                    applyMidiTransform(`Stretch ${f}×`, (s) => stretchMidiNotes(s, f));
                  }
                }}
              >
                <option value="">STRETCH</option>
                {STRETCH_FACTORS.map((f) => (
                  <option key={f} value={String(f)}>
                    {f}×
                  </option>
                ))}
              </select>
            </Tooltip>
            <Tooltip title="Per-Note Accent" description="Toggle acid/velocity accent flag on selected notes (or draw mode)">
              <button
                type="button"
                className={`wb-preset-pill ${drawAccent ? 'active' : ''}`}
                aria-pressed={drawAccent}
                onClick={() => handleToggleNoteFlag('accent')}
              >
                ACC
              </button>
            </Tooltip>
            <Tooltip title="Per-Note Slide / Glide" description="Toggle legato glide flag on selected notes (or draw mode)">
              <button
                type="button"
                className={`wb-preset-pill ${drawGlide ? 'active' : ''}`}
                aria-pressed={drawGlide}
                onClick={() => handleToggleNoteFlag('glide')}
              >
                GLIDE
              </button>
            </Tooltip>
            <Tooltip title="Bounded Mutate" description="Scale-locked mutation preserving bar downbeat anchors">
              <button
                type="button"
                className="wb-preset-pill"
                disabled={notes.length === 0}
                onClick={() => {
                  const nextSeed = mutateSeq * 97 + 13;
                  setMutateSeq((s) => s + 1);
                  applyMidiTransform('Bounded Mutate', (s) =>
                    mutateMidiNotes(s, scaleInfo.rootSemi, scaleInfo.intervals, nextSeed),
                  );
                }}
              >
                MUTATE
              </button>
            </Tooltip>
            <Tooltip title="Burn MidiFX to Notes" description="Commit MidiFX output or generative pattern directly into editable piano roll notes">
              <button type="button" className="wb-btn-xs is-amber" onClick={handleBurnMidiFx}>
                BURN
              </button>
            </Tooltip>
            <Tooltip title="Capture Recent MIDI" description="Drop the last played MIDI keyboard notes into the piano roll">
              <button type="button" className="wb-btn-xs is-cyan" onClick={handleCaptureRetrospectiveMidi}>
                CAPTURE MIDI
              </button>
            </Tooltip>
          </div>

          <div className="wb-pill-strip">
            <span className="wb-muted-tag">CHORDS:</span>
            {chordGuide.map((ch) => (
              <Tooltip key={ch.degree} title={`Stamp ${ch.name} (${ch.degree})`} description={`Insert diatonic ${ch.name} triad at current step`}>
                <button
                  type="button"
                  className="wb-preset-pill"
                  onClick={() => handleStampGuideChord(ch.name, ch.midis)}
                >
                  {ch.name}
                </button>
              </Tooltip>
            ))}
          </div>

          <div className="wb-pill-strip">
            <Tooltip title="Load Chord Progression" description={`Fill piano roll with chords in ${scaleInfo.label} (${chordRef.defaultProgression.join(' → ')})`}>
              <button type="button" className="wb-btn-xs is-green" onClick={() => handleLoadStarter('chords')}>
                + CHORDS
              </button>
            </Tooltip>
            <Tooltip title="Load Arpeggio" description={`Fill piano roll with a 16th-note arp in ${scaleInfo.label}`}>
              <button type="button" className="wb-btn-xs is-cyan" onClick={() => handleLoadStarter('arp')}>
                + ARP
              </button>
            </Tooltip>
            <Tooltip title="Load Bassline" description={`Fill piano roll with a rhythmic bassline in ${scaleInfo.label}`}>
              <button type="button" className="wb-btn-xs is-amber" onClick={() => handleLoadStarter('bass')}>
                + BASS
              </button>
            </Tooltip>
            <Tooltip title="Load Melody" description={`Fill piano roll with a top-line melody in ${scaleInfo.label}`}>
              <button type="button" className="wb-btn-xs" onClick={() => handleLoadStarter('melody')}>
                + MELODY
              </button>
            </Tooltip>
          </div>
        </div>
        {renderCanvasPianoRoll()}
        {renderExpressionLane()}
        <div className="wb-keys-synth-strip">
          <div className="wb-pill-strip" role="tablist" aria-label="Synth parameter banks">
            {(
              [
                { id: 'quick', label: 'QUICK' },
                { id: 'osc', label: 'OSC' },
                { id: 'filt', label: 'FILT' },
                { id: 'amp', label: 'AMP' },
                { id: 'fenv', label: 'F-ENV' },
                { id: 'fx', label: 'FX' },
                { id: 'mod', label: 'MOD' },
              ] as const
            ).map((bank) => (
              <button
                key={bank.id}
                type="button"
                role="tab"
                aria-selected={synthBank === bank.id}
                className={`wb-preset-pill ${synthBank === bank.id ? 'active' : ''}`}
                onClick={() => setSynthBank(bank.id)}
              >
                {bank.label}
              </button>
            ))}
          </div>

          <div className="wb-pill-strip">
            {(synthBank === 'quick' || synthBank === 'osc') && (
              <>
                <Tooltip title="Synth Engine" description="Choose synthesis engine: VA Dual, TZFM, Wavetable, SuperSaw, Warm Tine FM, Acid, Delta, or FoldFM">
                  <select
                    className="wb-mini-select"
                    aria-label="Synth engine"
                    value={synthEngine}
                    onChange={(e) => {
                      const nextEng = Math.max(0, Math.min(7, Number(e.target.value)));
                      const matched = SYNTH_ENGINE_MODES.find((m) => m.id === nextEng);
                      updateSynthParams({
                        ...(matched ? resolveSynthWaveParams(matched.patchId) : {}),
                        '0': nextEng,
                        ...(matched ? { patchId: matched.patchId } : {}),
                      });
                      if (matched) setPatchId(matched.patchId);
                    }}
                  >
                    {SYNTH_ENGINE_MODES.map((eng) => (
                      <option key={eng.id} value={eng.id}>
                        {eng.label}
                      </option>
                    ))}
                  </select>
                </Tooltip>
                <Tooltip title="Synth Patch (Scene A)" description="Load tuned voice preset across all 8 synth engines">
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
                </Tooltip>
              </>
            )}

            {synthBank === 'quick' && (
              <>
                <Tooltip title="Scene B Target Patch" description="Choose destination preset for A↔B morph">
                  <select
                    className="wb-mini-select"
                    aria-label="Synth scene B patch"
                    value={sceneBPatchId}
                    onChange={(e) => setSceneBPatchId(e.target.value)}
                  >
                    {SYNTH_PATCHES.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        B: {sp.label}
                      </option>
                    ))}
                  </select>
                </Tooltip>
                <Tooltip title="A↔B Scene Morph" description="Continuously morph between Scene A and Scene B synth timbres">
                  <label className="wb-inline-select-lbl">
                    <span>A↔B {Math.round(synthSceneMorph * 100)}%</span>
                    <input
                      type="range"
                      aria-label="Synth scene morph"
                      min={0}
                      max={1}
                      step={0.01}
                      value={synthSceneMorph}
                      onChange={(e) => handleSceneMorphChange(Number(e.target.value))}
                    />
                  </label>
                </Tooltip>
                {synthEngine === 3 ? (
                  <label className="wb-inline-select-lbl">
                    <span>DETUNE {Math.round(synthDetune)}ct</span>
                    <input
                      type="range"
                      aria-label="SuperSaw detune"
                      min={0}
                      max={50}
                      step={1}
                      value={synthDetune}
                      onChange={(e) => updateSynthParams({ '3': Number(e.target.value) })}
                    />
                  </label>
                ) : (
                  <label className="wb-inline-select-lbl">
                    <span>
                      {synthEngine === 4
                        ? 'TINE'
                        : synthEngine === 2
                          ? 'MORPH'
                          : synthEngine === 1
                            ? 'FM IDX'
                            : 'SHAPE'}{' '}
                      {Math.round(synthShape * 100)}%
                    </span>
                    <input
                      type="range"
                      aria-label={synthEngine === 2 ? 'Wavetable morph' : 'Synth timbre'}
                      min={0}
                      max={1}
                      step={0.01}
                      value={synthShape}
                      onChange={(e) => updateSynthParams({ '1': Number(e.target.value) })}
                    />
                  </label>
                )}
                <label className="wb-inline-select-lbl">
                  <span>
                    CUTOFF {synthCutoff >= 1000 ? `${(synthCutoff / 1000).toFixed(1)}k` : `${Math.round(synthCutoff)}Hz`}
                  </span>
                  <input
                    type="range"
                    aria-label="Synth filter cutoff"
                    min={0}
                    max={1000}
                    step={1}
                    value={cutoffLogNorm}
                    onChange={(e) => {
                      const hz = Math.round(40 * Math.pow(18000 / 40, Number(e.target.value) / 1000));
                      updateSynthParams({ '7': hz });
                    }}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>RES {Math.round(synthRes * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth resonance"
                    min={0}
                    max={0.95}
                    step={0.01}
                    value={synthRes}
                    onChange={(e) => updateSynthParams({ '8': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>DRIVE {Math.round(synthDrive * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth drive"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthDrive}
                    onChange={(e) => updateSynthParams({ '19': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>CHORUS {Math.round(synthChorus * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth chorus"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthChorus}
                    onChange={(e) => updateSynthParams({ '20': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>SUS {Math.round(synthSustain * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth sustain"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthSustain}
                    onChange={(e) => updateSynthParams({ '13': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>REL {formatSec(synthRelease)}</span>
                  <input
                    type="range"
                    aria-label="Synth release"
                    min={0.005}
                    max={8}
                    step={0.02}
                    value={synthRelease}
                    onChange={(e) => updateSynthParams({ '14': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'osc' && (
              <>
                <label className="wb-inline-select-lbl">
                  <span>SHAPE {Math.round(synthShape * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth shape"
                    min={0}
                    max={1}
                    step={0.01}
                    value={synthShape}
                    onChange={(e) => updateSynthParams({ '1': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>MIX {Math.round(synthOscMix * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth osc mix"
                    min={0}
                    max={1}
                    step={0.01}
                    value={synthOscMix}
                    onChange={(e) => updateSynthParams({ '2': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>DETUNE {Math.round(synthDetune)}ct</span>
                  <input
                    type="range"
                    aria-label="Synth detune"
                    min={0}
                    max={50}
                    step={1}
                    value={synthDetune}
                    onChange={(e) => updateSynthParams({ '3': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>SUB {Math.round(synthSub * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth sub"
                    min={0}
                    max={1}
                    step={0.01}
                    value={synthSub}
                    onChange={(e) => updateSynthParams({ '4': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>NOISE {Math.round(synthNoise * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth noise"
                    min={0}
                    max={1}
                    step={0.01}
                    value={synthNoise}
                    onChange={(e) => updateSynthParams({ '5': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'filt' && (
              <>
                <select
                  className="wb-mini-select"
                  aria-label="Synth filter mode"
                  value={synthFilterMode}
                  onChange={(e) => updateSynthParams({ '6': Number(e.target.value) })}
                >
                  <option value={0}>Ladder 24</option>
                  <option value={1}>SVF LP</option>
                  <option value={2}>SVF BP</option>
                  <option value={3}>SVF HP</option>
                  <option value={4}>Diode 18</option>
                  <option value={5}>Multi 15</option>
                  <option value={6}>Slew 12</option>
                  <option value={7}>Vactrol</option>
                </select>
                <label className="wb-inline-select-lbl">
                  <span>
                    CUTOFF {synthCutoff >= 1000 ? `${(synthCutoff / 1000).toFixed(1)}k` : `${Math.round(synthCutoff)}Hz`}
                  </span>
                  <input
                    type="range"
                    aria-label="Synth filter cutoff"
                    min={0}
                    max={1000}
                    step={1}
                    value={cutoffLogNorm}
                    onChange={(e) => {
                      const hz = Math.round(40 * Math.pow(18000 / 40, Number(e.target.value) / 1000));
                      updateSynthParams({ '7': hz });
                    }}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>RES {Math.round(synthRes * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth resonance"
                    min={0}
                    max={0.95}
                    step={0.01}
                    value={synthRes}
                    onChange={(e) => updateSynthParams({ '8': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>ENV {Math.round(synthEnvDepth * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth filter env depth"
                    min={-1}
                    max={1}
                    step={0.02}
                    value={synthEnvDepth}
                    onChange={(e) => updateSynthParams({ '9': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>KEYTRK {Math.round(synthKeytrack * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth keytrack"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthKeytrack}
                    onChange={(e) => updateSynthParams({ '10': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'amp' && (
              <>
                <label className="wb-inline-select-lbl">
                  <span>ATK {formatSec(synthAmpAttack)}</span>
                  <input
                    type="range"
                    aria-label="Synth amp attack"
                    min={0.001}
                    max={4}
                    step={0.005}
                    value={synthAmpAttack}
                    onChange={(e) => updateSynthParams({ '11': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>DEC {formatSec(synthAmpDecay)}</span>
                  <input
                    type="range"
                    aria-label="Synth amp decay"
                    min={0.005}
                    max={6}
                    step={0.01}
                    value={synthAmpDecay}
                    onChange={(e) => updateSynthParams({ '12': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>SUS {Math.round(synthSustain * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth sustain"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthSustain}
                    onChange={(e) => updateSynthParams({ '13': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>REL {formatSec(synthRelease)}</span>
                  <input
                    type="range"
                    aria-label="Synth release"
                    min={0.005}
                    max={8}
                    step={0.02}
                    value={synthRelease}
                    onChange={(e) => updateSynthParams({ '14': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'fenv' && (
              <>
                <label className="wb-inline-select-lbl">
                  <span>F-ATK {formatSec(synthFiltAttack)}</span>
                  <input
                    type="range"
                    aria-label="Synth filter attack"
                    min={0.001}
                    max={4}
                    step={0.005}
                    value={synthFiltAttack}
                    onChange={(e) => updateSynthParams({ '15': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>F-DEC {formatSec(synthFiltDecay)}</span>
                  <input
                    type="range"
                    aria-label="Synth filter decay"
                    min={0.005}
                    max={6}
                    step={0.01}
                    value={synthFiltDecay}
                    onChange={(e) => updateSynthParams({ '16': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>F-SUS {Math.round(synthFiltSustain * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth filter sustain"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthFiltSustain}
                    onChange={(e) => updateSynthParams({ '17': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>F-REL {formatSec(synthFiltRelease)}</span>
                  <input
                    type="range"
                    aria-label="Synth filter release"
                    min={0.005}
                    max={8}
                    step={0.02}
                    value={synthFiltRelease}
                    onChange={(e) => updateSynthParams({ '18': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'fx' && (
              <>
                <label className="wb-inline-select-lbl">
                  <span>DRIVE {Math.round(synthDrive * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth drive"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthDrive}
                    onChange={(e) => updateSynthParams({ '19': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>CHORUS {Math.round(synthChorus * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth chorus"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthChorus}
                    onChange={(e) => updateSynthParams({ '20': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>GAIN {synthGainDb >= 0 ? '+' : ''}{synthGainDb.toFixed(1)}dB</span>
                  <input
                    type="range"
                    aria-label="Synth gain"
                    min={-24}
                    max={12}
                    step={0.5}
                    value={synthGainDb}
                    onChange={(e) => updateSynthParams({ '21': Number(e.target.value) })}
                  />
                </label>
              </>
            )}

            {synthBank === 'mod' && (
              <>
                <label className="wb-inline-select-lbl">
                  <span>RATE {synthLfoRate.toFixed(2)}Hz</span>
                  <input
                    type="range"
                    aria-label="Synth LFO rate"
                    min={0.05}
                    max={20}
                    step={0.05}
                    value={synthLfoRate}
                    onChange={(e) => updateSynthParams({ '22': Number(e.target.value) })}
                  />
                </label>
                <label className="wb-inline-select-lbl">
                  <span>DEPTH {Math.round(synthLfoDepth * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Synth LFO depth"
                    min={0}
                    max={1}
                    step={0.02}
                    value={synthLfoDepth}
                    onChange={(e) => updateSynthParams({ '23': Number(e.target.value) })}
                  />
                </label>
                <select
                  className="wb-mini-select"
                  aria-label="Synth LFO shape"
                  value={synthLfoShape}
                  onChange={(e) => updateSynthParams({ '24': Number(e.target.value) })}
                >
                  <option value={0}>Sine</option>
                  <option value={1}>Tri</option>
                  <option value={2}>Saw</option>
                  <option value={3}>Square</option>
                  <option value={4}>S&amp;H</option>
                </select>
                <select
                  className="wb-mini-select"
                  aria-label="Synth LFO target"
                  value={synthLfoTarget}
                  onChange={(e) => updateSynthParams({ '25': Number(e.target.value) })}
                >
                  <option value={0}>Pitch</option>
                  <option value={1}>Cutoff</option>
                  <option value={2}>Amp</option>
                </select>
                <label className="wb-inline-select-lbl">
                  <span>GLIDE {formatSec(synthGlide)}</span>
                  <input
                    type="range"
                    aria-label="Synth glide"
                    min={0}
                    max={2}
                    step={0.01}
                    value={synthGlide}
                    onChange={(e) => updateSynthParams({ '26': Number(e.target.value) })}
                  />
                </label>
                <select
                  className="wb-mini-select"
                  aria-label="Synth voice mode"
                  value={synthVoiceMode}
                  onChange={(e) => updateSynthParams({ '27': Number(e.target.value) })}
                >
                  <option value={0}>Poly</option>
                  <option value={1}>Mono</option>
                  <option value={2}>Legato</option>
                </select>
              </>
            )}
          </div>
          <span className="pianoroll-hint">
            MPE · {notes.length} {notes.length === 1 ? 'Note' : 'Notes'} · {scaleInfo.label} · Bars{' '}
            {safeBarOffset + 1}–{safeBarOffset + visibleBars} · Step {stepCursor + 1}/{pianoLoopSteps}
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
          description="Create a polyphonic synth track to compose melodies & chords with MIDI & MPE."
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
    <div className="pianoroll-wrap wb-inst-item">
      <ActiveInstrumentRow
        classPrefix="pianoroll"
        icon={<Key size={16} />}
        title={pianoTrack.name || 'Keys'}
        summary={`${notes.length} ${notes.length === 1 ? 'note' : 'notes'} · ${activePatchLabel} · ${scaleInfo.label}`}
        ctaFull="OPEN KEYS"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills track={pianoTrack} variant="instrument" guideId="keys.versions" label="Keys" />
        }
        previewAction={
          <div className="wb-pill-strip">
            <Tooltip title="Add Another Keys Track" description="Create an independent polyphonic Keys instance">
              <button
                type="button"
                className="wb-btn-xs"
                aria-label="New Keys track"
                onClick={handleAddNewKeysTrack}
              >
                <Plus size={10} />
              </button>
            </Tooltip>
            <LayerPreviewButton
              isPlaying={isPlaying}
              onToggle={handleTogglePlay}
              compact
              tooltip="Preview Keys layer"
            />
          </div>
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};
