// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { dawEngine } from '@/lib/daw/engine';
import { parseStrudelPattern, validateStrudelPattern } from '@/lib/daw/strudel/parse';
import { readModifier, setModifier } from '@/lib/daw/strudel/modify';
import { synthesizeStrudelBipolarPeaks } from '@/lib/daw/strudel/peaks';

describe('Clean-Room MIT Pattern Engine (strudel/{parse,modify,peaks})', () => {
  it('supports stack(), s(), note(), n(), scale(), Euclidean (k,n,r), brackets, <...>, *n, /n, and chained modifiers', () => {
    const code = `stack(
      s("bd(3,8), hh*4").lpf(4200).pan(-0.4).gain(0.9),
      note("<c3 eb3 g3 bb3>").s("sawtooth").lpf(1400).pan(0.5).room(0.3).delay(0.25),
      n("0 2 4 7").scale("C:minor").s("triangle").hpf(320).pan(0.1)
    )`;
    const validation = validateStrudelPattern(code);
    expect(validation.valid).toBe(true);
    expect(validation.pattern.cycleCount).toBe(4);

    // Every voice in stack() keeps isolated voiceId, filter, pan, and waveform
    const events = validation.pattern.cycles[0];
    const drums = events.filter((e) => e.type === 'sound');
    const sawNotes = events.filter((e) => e.synthSound === 'sawtooth');
    const triNotes = events.filter((e) => e.synthSound === 'triangle');

    expect(drums.length).toBeGreaterThan(0);
    expect(sawNotes.length).toBeGreaterThan(0);
    expect(triNotes.length).toBeGreaterThan(0);

    expect(drums[0].lpf).toBe(4200);
    expect(drums[0].pan).toBe(-0.4);
    expect(sawNotes[0].lpf).toBe(1400);
    expect(sawNotes[0].pan).toBe(0.5);
    expect(triNotes[0].hpf).toBe(320);
    expect(triNotes[0].pan).toBe(0.1);
    expect(sawNotes[0].voiceId).not.toBe(triNotes[0].voiceId);
  });

  it('supports .jux(rev), .degrade(), .degradeBy(), and /n cycle slow-down deterministically', () => {
    const juxed = parseStrudelPattern('note("c3 e3 g3 b3").jux(rev)');
    const leftEvents = juxed.events.filter((e) => e.pan === -0.6);
    const rightEvents = juxed.events.filter((e) => e.pan === 0.6);
    expect(leftEvents.length).toBe(4);
    expect(rightEvents.length).toBe(4);
    // Right channel is reversed relative to left
    expect(rightEvents[0].value).toBe('B3');

    const degraded = parseStrudelPattern('s("hh*16").degradeBy(0.5)');
    expect(degraded.events.length).toBeGreaterThan(0);
    expect(degraded.events.length).toBeLessThan(16);

    const slowed = parseStrudelPattern('s("bd/2 sd")');
    expect(slowed.cycleCount).toBe(2);
    expect(slowed.cycles[0].some((e) => e.value === 'bd')).toBe(true);
    expect(slowed.cycles[1].some((e) => e.value === 'bd')).toBe(false);
    expect(slowed.cycles[1].some((e) => e.value === 'sd')).toBe(true);
  });

  it('schedules per-voice isolated synth filter & panner parameters into the 64-bit WASM host', () => {
    const spy = vi.spyOn(dawEngine.host, 'scheduleSynthNotes');
    dawEngine.scheduleStrudel(
      'track-stack',
      'stack(note("c3 e3").s("sawtooth").lpf(900).pan(-0.7), note("g4 b4").s("sine").hpf(600).pan(0.7))',
      120,
    );
    expect(spy).toHaveBeenCalled();
    const notes = spy.mock.calls[spy.mock.calls.length - 1][1];
    const saw = notes.find((n) => n.wave === 'sawtooth');
    const sine = notes.find((n) => n.wave === 'sine');
    expect(saw?.lpfHz).toBe(900);
    expect(saw?.pan).toBe(-0.7);
    expect(sine?.hpfHz).toBe(600);
    expect(sine?.pan).toBe(0.7);
    spy.mockRestore();
  });

  it('reads/writes modifiers and synthesizes bipolar peaks cleanly', () => {
    const updated = setModifier('note("c3 g3").lpf(1200)', 'jux', 1);
    expect(updated).toContain('.jux(1)');
    expect(readModifier('s("bd sd").degradeBy(0.25)', 'degradeBy', 0)).toBe(0.25);
    const peaks = synthesizeStrudelBipolarPeaks('stack(s("bd*4"), note("c3 e3 g3"))', 128, 128);
    expect(peaks.bins).toBe(128);
    expect(Math.max(...peaks.maxs)).toBeGreaterThan(0.2);
  });
});
