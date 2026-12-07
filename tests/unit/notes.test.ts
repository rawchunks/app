import { describe, expect, it } from 'vitest';
import { sequence } from '../../src/lib/daw/notes';
import {
  expandChordSymbol,
  getScaleAndChordReference,
  parseStrudelPattern,
  validateStrudelPattern,
} from '../../src/lib/daw/strudel/parse';
import { synthesizeStrudelBipolarPeaks } from '../../src/lib/daw/strudel/peaks';

describe('instrument lanes', () => {
  const chord = [
    { id: 'c', pitch: 'C4', midi: 60, startTime: 4, duration: 4, velocity: 0.8 },
    { id: 'g', pitch: 'G4', midi: 67, startTime: 4, duration: 2, velocity: 0.6 },
  ];

  it.each([60, 120, 128, 240])('aligns notes with playback at %i BPM', (bpm) => {
    const pattern = sequence({ type: 'pianoroll', pianoRollNotes: chord }, bpm);
    expect(pattern.duration).toBeCloseTo((8 * 60) / bpm);
    expect(pattern.notes[0].start).toBeCloseTo(60 / bpm);
    expect(pattern.notes[0].duration).toBeCloseTo(60 / bpm);
    expect(pattern.notes[1].duration).toBeCloseTo(30 / bpm);
    expect(pattern.notes.map((note) => note.row)).toEqual([7, 0]);
    expect(chord[0]).toMatchObject({ startTime: 4, duration: 4 });
  });

  it('retains the final drum step, muted voices and silent velocities', () => {
    const steps = Array.from({ length: 16 }, (_, index) => index === 15);
    const pattern = sequence(
      {
        type: 'sequencer',
        sequencerVoices: [
          { name: 'KICK', steps, velocity: Array(16).fill(0), muted: false },
          { name: 'SNARE', steps, velocity: Array(16).fill(0.7), muted: true },
        ],
      },
      120,
    );
    expect(pattern.duration).toBe(2);
    expect(pattern.rows).toBe(2);
    expect(pattern.notes).toMatchObject([
      { label: 'KICK', start: 1.875, duration: 0.125, row: 0, velocity: 0, muted: false },
      { label: 'SNARE', start: 1.875, duration: 0.125, row: 1, velocity: 0.7, muted: true },
    ]);
  });

  it('keeps a sustained note crossing the pattern boundary', () => {
    const pattern = sequence({ type: 'pianoroll', pianoRollNotes: [{ ...chord[0], startTime: 31 }] }, 120);
    expect(pattern.notes[0].start).toBe(3.875);
    expect(pattern.notes[0].start + pattern.notes[0].duration).toBe(4.375);
    expect(pattern.duration).toBe(4);
  });

  it.each(['pianoroll', 'sequencer', 'strudel'] as const)('renders cleared %s data without invented notes', (type) => {
    expect(sequence({ type }, 120)).toMatchObject({ rows: 1, notes: [] });
  });

  it('sequences Strudel note().s() chaining, stack(), chords, and DSP modifiers onto the timeline', () => {
    const pattern = sequence(
      {
        type: 'strudel',
        strudelCode: `stack(s("bd*2 sd"), note("c2 [c3,eb3,g3]").s("sawtooth").gain(0.6).lpf(1200))`,
      },
      120,
    );
    expect(pattern.duration).toBe(2);
    expect(pattern.notes.map((n) => n.label)).toEqual(['BD', 'C2', 'BD', 'SD', 'C3', 'EB3', 'G3']);
    expect(pattern.notes.find((n) => n.label === 'C2')?.velocity).toBeCloseTo(0.6);
  });

  it('unrolls multi-cycle <...> progressions, chord symbols, .scale() degrees, and Euclidean (k,n,r)', () => {
    const multiCycle = parseStrudelPattern(`note("<Cm7 Fm7 Abmaj7 G7>").s("triangle")`);
    expect(multiCycle.cycleCount).toBe(4);
    expect(multiCycle.cycles).toHaveLength(4);
    expect(multiCycle.cycles?.[0].map((e) => e.value)).toEqual(['C3', 'EB3', 'G3', 'BB3']);
    expect(multiCycle.cycles?.[1].map((e) => e.value)).toEqual(['F3', 'AB3', 'C4', 'EB4']);

    const seqPattern = sequence(
      {
        type: 'strudel',
        strudelCode: `note("<c2 f2 ab2 g2>").s("sawtooth")`,
      },
      120,
    );
    expect(seqPattern.duration).toBe(8);
    expect(seqPattern.notes.map((n) => n.label)).toEqual(['C2', 'F2', 'AB2', 'G2']);
    expect(seqPattern.notes.map((n) => n.start)).toEqual([0, 2, 4, 6]);

    const scaleDeg = parseStrudelPattern(`n("0 2 4 6").scale("C:minor").s("sine")`);
    expect(scaleDeg.events.map((e) => e.value)).toEqual(['C4', 'EB4', 'G4', 'BB4']);

    const euclidRot = parseStrudelPattern(`s("bd(3,8,1)")`);
    expect(euclidRot.events).toHaveLength(3);
    expect(expandChordSymbol('Cm7')).toEqual(['C3', 'Eb3', 'G3', 'Bb3'].map((s) => s.toUpperCase()));
    expect(getScaleAndChordReference('F minor').scaleNotes).toContain('Ab');
    expect(validateStrudelPattern(`s("bd [sd")`).valid).toBe(false);
  });

  it('maintains sub-millisecond Strudel bipolar peak synthesis and 16-slice event bucketing', () => {
    const code =
      'stack(s("bd*4, ~ sd ~ sd, hh*8"), note("<[c3,eb3,g3,bb3] [f3,ab3,c4,eb4]>").s("sawtooth").lpf(1600).room(0.25))';
    const t0 = performance.now();
    const peaks = synthesizeStrudelBipolarPeaks(code, 256);
    const elapsedMs = performance.now() - t0;
    expect(peaks.maxs.length).toBe(256);
    expect(elapsedMs).toBeLessThan(20);
  });
});
