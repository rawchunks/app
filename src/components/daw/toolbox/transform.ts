import { SHARP_NOTES } from '@/lib/audio/theory';
import type { PianoRollNote } from '@/lib/daw/types';

export type Scale =
  | 'chromatic'
  | 'major'
  | 'minor'
  | 'dorian'
  | 'phrygian'
  | 'lydian'
  | 'mixolydian'
  | 'pentatonic_major'
  | 'pentatonic_minor'
  | 'blues';

export type ArpMode = 'up' | 'down' | 'updown' | 'chord';

export interface ScaleSpec {
  id: Scale;
  label: string;
  intervals: readonly number[];
}

export interface ChordGuide {
  degree: string;
  name: string;
  midis: readonly number[];
}

export const SCALES: readonly ScaleSpec[] = [
  { id: 'chromatic', label: 'Chromatic', intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  { id: 'major', label: 'Major', intervals: [0, 2, 4, 5, 7, 9, 11] },
  { id: 'minor', label: 'Natural Minor', intervals: [0, 2, 3, 5, 7, 8, 10] },
  { id: 'dorian', label: 'Dorian', intervals: [0, 2, 3, 5, 7, 9, 10] },
  { id: 'phrygian', label: 'Phrygian', intervals: [0, 1, 3, 5, 7, 8, 10] },
  { id: 'lydian', label: 'Lydian', intervals: [0, 2, 4, 6, 7, 9, 11] },
  { id: 'mixolydian', label: 'Mixolydian', intervals: [0, 2, 4, 5, 7, 9, 10] },
  { id: 'pentatonic_major', label: 'Major Pent', intervals: [0, 2, 4, 7, 9] },
  { id: 'pentatonic_minor', label: 'Minor Pent', intervals: [0, 3, 5, 7, 10] },
  { id: 'blues', label: 'Blues', intervals: [0, 3, 5, 6, 7, 10] },
];

export const ROOT_NAMES: readonly string[] = SHARP_NOTES;

const ROMAN_DEGREES = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII'] as const;

export function clampMidi(midi: number): number {
  if (!Number.isFinite(midi)) return 60;
  return Math.max(0, Math.min(127, Math.round(midi)));
}

export function midiToPitch(midi: number): string {
  const m = clampMidi(midi);
  const pc = ((m % 12) + 12) % 12;
  const oct = Math.floor(m / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

export function getScaleIntervals(scale: Scale): readonly number[] {
  return SCALES.find((s) => s.id === scale)?.intervals ?? SCALES[0].intervals;
}

export function isMidiInScale(midi: number, rootPc: number, scale: Scale): boolean {
  if (scale === 'chromatic') return true;
  const intervals = getScaleIntervals(scale);
  const rel = (((Math.round(midi) - rootPc) % 12) + 12) % 12;
  return intervals.includes(rel);
}

export function snapMidiToScale(midi: number, rootPc: number, scale: Scale): number {
  const m = clampMidi(midi);
  if (scale === 'chromatic') return m;
  const intervals = getScaleIntervals(scale);
  const rel = (((m - rootPc) % 12) + 12) % 12;
  if (intervals.includes(rel)) return m;

  let bestDelta = 12;
  for (const iv of intervals) {
    let diff = iv - rel;
    if (diff > 6) diff -= 12;
    if (diff < -6) diff += 12;
    if (Math.abs(diff) < Math.abs(bestDelta)) {
      bestDelta = diff;
    }
  }
  return clampMidi(m + bestDelta);
}

export function transposeNotes(notes: readonly PianoRollNote[], semitones: number): PianoRollNote[] {
  const delta = Math.round(semitones);
  if (delta === 0) return notes.map((n) => ({ ...n }));
  return notes.map((n) => {
    const nextMidi = clampMidi(n.midi + delta);
    return {
      ...n,
      midi: nextMidi,
      pitch: midiToPitch(nextMidi),
    };
  });
}

export function snapNotesToScale(
  notes: readonly PianoRollNote[],
  rootPc: number,
  scale: Scale,
): PianoRollNote[] {
  return notes.map((n) => {
    const nextMidi = snapMidiToScale(n.midi, rootPc, scale);
    return {
      ...n,
      midi: nextMidi,
      pitch: midiToPitch(nextMidi),
    };
  });
}

function nextLcg(state: number): number {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

export function humanizeNotes(
  notes: readonly PianoRollNote[],
  timingSteps = 0.14,
  velocityAmt = 0.12,
  seed = 1337,
): PianoRollNote[] {
  let rng = (seed >>> 0) || 1;
  return notes.map((n) => {
    rng = nextLcg(rng);
    const tRand = (rng / 0xffffffff) * 2 - 1;
    rng = nextLcg(rng);
    const vRand = (rng / 0xffffffff) * 2 - 1;
    const nextStart = Math.max(0, Number((n.startTime + tRand * timingSteps).toFixed(3)));
    const nextVel = Math.max(
      0.15,
      Math.min(1, Number(((n.velocity ?? 0.8) + vRand * velocityAmt).toFixed(3))),
    );
    return {
      ...n,
      startTime: nextStart,
      velocity: nextVel,
    };
  });
}

export function legatoNotes(notes: readonly PianoRollNote[], minGapSteps = 0.02): PianoRollNote[] {
  const sorted = [...notes].sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return sorted.map((n, idx) => {
    let nextOnset: number | null = null;
    for (let j = idx + 1; j < sorted.length; j++) {
      if (sorted[j].startTime > n.startTime + 0.02) {
        nextOnset = sorted[j].startTime;
        break;
      }
    }
    if (nextOnset === null) return { ...n };
    const stretched = Math.max(0.25, Number((nextOnset - n.startTime - minGapSteps).toFixed(3)));
    return {
      ...n,
      duration: Math.max(n.duration, stretched),
    };
  });
}

export function strumNotes(
  notes: readonly PianoRollNote[],
  spreadSteps = 0.18,
  direction: 'up' | 'down' = 'up',
): PianoRollNote[] {
  const sorted = [...notes].sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  const groups: PianoRollNote[][] = [];
  for (const n of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last[0].startTime - n.startTime) <= 0.125) {
      last.push(n);
    } else {
      groups.push([n]);
    }
  }

  const out: PianoRollNote[] = [];
  for (const grp of groups) {
    if (grp.length <= 1) {
      out.push({ ...grp[0] });
      continue;
    }
    const ordered = [...grp].sort((a, b) => (direction === 'up' ? a.midi - b.midi : b.midi - a.midi));
    const perNote = spreadSteps / Math.max(1, ordered.length - 1);
    ordered.forEach((n, idx) => {
      const shift = idx * perNote;
      out.push({
        ...n,
        startTime: Number((n.startTime + shift).toFixed(3)),
        duration: Math.max(0.125, Number((n.duration - shift * 0.5).toFixed(3))),
      });
    });
  }
  return out;
}

export function arpeggiateNotes(
  notes: readonly PianoRollNote[],
  rateSteps = 0.5,
  mode: ArpMode = 'up',
): PianoRollNote[] {
  const step = Math.max(0.125, rateSteps);
  const sorted = [...notes].sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  const groups: PianoRollNote[][] = [];
  for (const n of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last[0].startTime - n.startTime) <= 0.15) {
      last.push(n);
    } else {
      groups.push([n]);
    }
  }

  const out: PianoRollNote[] = [];
  let seq = 0;
  for (const grp of groups) {
    if (grp.length <= 1 || mode === 'chord') {
      for (const n of grp) out.push({ ...n });
      continue;
    }
    const baseStart = grp[0].startTime;
    const totalDur = Math.max(...grp.map((n) => n.duration));
    const asc = [...grp].sort((a, b) => a.midi - b.midi);
    const desc = [...asc].reverse();
    const cycle =
      mode === 'up'
        ? asc
        : mode === 'down'
          ? desc
          : asc.length > 2
            ? [...asc, ...desc.slice(1, -1)]
            : [...asc, ...desc];

    const slots = Math.max(cycle.length, Math.round(totalDur / step));
    for (let i = 0; i < slots; i++) {
      const src = cycle[i % cycle.length];
      const t = Number((baseStart + i * step).toFixed(3));
      if (t >= baseStart + totalDur - 0.01) break;
      out.push({
        ...src,
        id: `${src.id}-arp-${++seq}`,
        startTime: t,
        duration: Number(Math.max(0.125, Math.min(step * 0.9, baseStart + totalDur - t)).toFixed(3)),
      });
    }
  }
  return out;
}

export function invertChordNotes(notes: readonly PianoRollNote[], direction: 1 | -1): PianoRollNote[] {
  if (notes.length < 2) return notes.map((n) => ({ ...n }));
  const sorted = [...notes].sort((a, b) => a.midi - b.midi);
  const idx = direction > 0 ? 0 : sorted.length - 1;
  const targetId = sorted[idx].id;
  return notes.map((n) => {
    if (n.id !== targetId) return { ...n };
    const nextMidi = clampMidi(n.midi + direction * 12);
    return {
      ...n,
      midi: nextMidi,
      pitch: midiToPitch(nextMidi),
    };
  });
}

export function buildChordGuide(rootPc: number, scale: Scale, baseOctave = 4): ChordGuide[] {
  const normalizedRoot = ((Math.round(rootPc) % 12) + 12) % 12;
  const rawIntervals = getScaleIntervals(scale);
  const intervals = rawIntervals.length >= 7 ? rawIntervals : SCALES[1].intervals;
  const baseMidi = (baseOctave + 1) * 12 + normalizedRoot;
  const count = Math.min(7, intervals.length);
  const out: ChordGuide[] = [];

  for (let deg = 0; deg < count; deg++) {
    const i0 = intervals[deg];
    const i2 = intervals[(deg + 2) % intervals.length] + (deg + 2 >= intervals.length ? 12 : 0);
    const i4 = intervals[(deg + 4) % intervals.length] + (deg + 4 >= intervals.length ? 12 : 0);
    const third = i2 - i0;
    const fifth = i4 - i0;
    const rootNote = SHARP_NOTES[(normalizedRoot + i0) % 12];
    const quality =
      third === 3 && fifth === 6
        ? 'dim'
        : third === 3
          ? 'm'
          : third === 4 && fifth === 8
            ? 'aug'
            : '';
    const romanBase = ROMAN_DEGREES[deg] ?? `${deg + 1}`;
    const degree = quality === 'm' || quality === 'dim' ? romanBase.toLowerCase() : romanBase;
    out.push({
      degree: quality === 'dim' ? `${degree}°` : degree,
      name: `${rootNote}${quality}`,
      midis: [clampMidi(baseMidi + i0), clampMidi(baseMidi + i2), clampMidi(baseMidi + i4)],
    });
  }
  return out;
}
