// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { parseStrudelPattern } from '../../src/lib/daw/strudel/parse';
import { readModifier, removeModifier, setModifier } from '../../src/lib/daw/strudel/modify';
import { synthesizeStrudelBipolarPeaks } from '../../src/lib/daw/strudel/peaks';
import { extractContext } from '../../src/lib/daw/context';
import { DEFAULT_FX } from '../../src/lib/daw/types';

describe('Strudel Parser, Modifiers, Peaks & Pure Musical Context', () => {
  it('T1: Comma separated s() and note()', () => {
    const t1 = parseStrudelPattern('s("bd sd"), note("c3 e3")');
    expect(t1.events.length).toBe(4);
    expect(t1.events.filter((e) => e.type === 'sound').length).toBe(2);
    expect(t1.events.filter((e) => e.type === 'note').length).toBe(2);
  });

  it('T2: Newline separated s() and note()', () => {
    const t2 = parseStrudelPattern('s("bd sd")\nnote("c3 e3")');
    expect(t2.events.length).toBe(4);
    expect(t2.events.filter((e) => e.type === 'sound').length).toBe(2);
    expect(t2.events.filter((e) => e.type === 'note').length).toBe(2);
  });

  it('T3: Semicolon separated s() and note()', () => {
    const t3 = parseStrudelPattern('s("bd sd"); note("c3 e3")');
    expect(t3.events.length).toBe(4);
    expect(t3.events.filter((e) => e.type === 'sound').length).toBe(2);
    expect(t3.events.filter((e) => e.type === 'note').length).toBe(2);
  });

  it('T4: Mixed separators (comma, newline, semicolon, trailing/empty)', () => {
    const t4 = parseStrudelPattern('s("bd hh"),\n; note("c2 g2");\n\ns("cp*2")');
    expect(t4.events.length).toBe(6);
    expect(t4.events.filter((e) => e.type === 'sound').length).toBe(4);
    expect(t4.events.filter((e) => e.type === 'note').length).toBe(2);
  });

  it('T5: Multi-lane polyphony inside s("a, b, c")', () => {
    const t5 = parseStrudelPattern('s("bd sd, hh hh, cp")');
    expect(t5.events.length).toBe(5);
    expect(t5.events.filter((e) => e.time === 0).length).toBe(3);
  });

  it('T6: Euclidean rhythms inside multi-lane s("bd(3,8), hh(7,8)")', () => {
    const t6 = parseStrudelPattern('s("bd(3,8), hh(7,8)")');
    expect(t6.events.length).toBe(10);
  });

  it('T7: Commas inside brackets with top-level comma', () => {
    const t7 = parseStrudelPattern('s([bd, sd]), note([c3, e3])');
    expect(t7.events.length).toBe(4);
  });

  it('T8: Single quotes and double quotes mixing', () => {
    const t8 = parseStrudelPattern(`s('bd sd'), note("c3 e3")`);
    expect(t8.events.length).toBe(4);
  });

  it('T9: Unbalanced brackets resilience', () => {
    const t9 = parseStrudelPattern('s("bd sd", note("c3 e3"');
    expect(Array.isArray(t9.events)).toBe(true);
    expect(t9.events.length).toBeGreaterThan(0);
  });

  it('T10: Rate modifiers across multi-expressions (.fast(2) * .slow(2))', () => {
    const t10 = parseStrudelPattern('s("bd hh").fast(2), note("c3 e3").slow(2)');
    expect(t10.effectiveBarRate).toBe(1.0);
  });

  it('T11: Non-positive / invalid rate modifiers guard', () => {
    const t11 = parseStrudelPattern('s("bd").fast(0).slow(-5).speed(NaN)');
    expect(t11.effectiveBarRate).toBe(1.0);
  });

  it('T12: Euclidean edge cases (0 k, max k, k > n, zero n, negative n)', () => {
    const t12 = parseStrudelPattern('s("bd(0,8) sd(8,8) hh(9,8) perc(3,0) kick(3,-5)")');
    expect(Array.isArray(t12.events)).toBe(true);
    expect(t12.events.length).toBeGreaterThan(0);
  });

  it('T13: All multi-expression events are sorted chronologically by time', () => {
    const t13 = parseStrudelPattern('s("hh*4"), s("bd sd"), note("c2 e2 g2 b2")');
    let isSorted = true;
    for (let i = 1; i < t13.events.length; i++) {
      if (t13.events[i].time < t13.events[i - 1].time) {
        isSorted = false;
        break;
      }
    }
    expect(isSorted).toBe(true);
    expect(t13.events.length).toBe(10);
  });

  it('T14: Unwrapped note and drum pattern auto-detection', () => {
    const t14a = parseStrudelPattern('c3 e3 g3 b3');
    expect(t14a.events.length).toBe(4);
    expect(t14a.events.every((e) => e.type === 'note')).toBe(true);

    const t14b = parseStrudelPattern('bd sd hh cp');
    expect(t14b.events.length).toBe(4);
    expect(t14b.events.every((e) => e.type === 'sound')).toBe(true);
  });

  it('T15: Complex multi-line preset evaluation', () => {
    const t15 = parseStrudelPattern(
      's("bd [sd hh]*2").fast(2)\ns("bd(3,8), hh(7,8)").speed(1.2)\nnote("c3 e3 g3 b3").slow(2)'
    );
    expect(t15.events.length).toBeGreaterThan(10);
    expect(t15.effectiveBarRate).toBeGreaterThan(0);
  });

  it('evaluates Strudel patterns accurately across edge cases', () => {
    const r1 = parseStrudelPattern('s("bd sd hh cp")');
    expect(r1.events.length).toBe(4);
    expect(r1.events[0].value).toBe('bd');

    const r2 = parseStrudelPattern('note("c3 e3 g3 b3")');
    expect(r2.events.length).toBe(4);
    expect(r2.events[0].value).toBe('C3');

    const r3 = parseStrudelPattern('s("bd sd").fast(2).slow(0.5).speed(1.5)');
    expect(r3.effectiveBarRate).toBe(4.0);
    expect(r3.events[0].speed).toBe(1.5);

    const r4 = parseStrudelPattern('s("bd(3,8)")');
    expect(r4.events.length).toBe(3);

    const r5 = parseStrudelPattern('s("bd hh"), note("c2 g2")');
    expect(r5.events.length).toBe(4);
    expect(r5.events.some((e) => e.type === 'note')).toBe(true);

    const r6 = parseStrudelPattern('s("bd*4 [sd hh]*2")');
    expect(r6.events.length).toBe(8);

    const r7 = parseStrudelPattern('s("[[bd sd] [hh cp]]")');
    expect(r7.events.length).toBe(4);
    expect(Math.abs(r7.events[1].time - 0.25)).toBeLessThan(0.001);

    const r8 = parseStrudelPattern('');
    expect(r8.events.length).toBe(0);

    const r9 = parseStrudelPattern('s("[bd sd hh")');
    expect(Array.isArray(r9.events)).toBe(true);

    const r10 = parseStrudelPattern('s("bd(0,0)")');
    expect(Array.isArray(r10.events)).toBe(true);

    const r11 = parseStrudelPattern('s("bd ~ sd . hh rest cp _")');
    expect(r11.events.length).toBe(4);

    const r12 = parseStrudelPattern('s("bd").fast(0)');
    expect(r12.effectiveBarRate).toBeGreaterThan(0);
  });

  it('synthesizes Strudel bipolar + 3-band spectral peaks and preserves immutable .rev() and .s() sound override', () => {
    const parsed = parseStrudelPattern('note("c3 e3 g3 b3").s("sawtooth").rev().fast(2).lpf(1800)');
    expect(parsed.isValid).toBe(true);
    expect(parsed.events.length).toBeGreaterThan(0);
    expect(parsed.events[0].synthSound).toBe('sawtooth');
    expect(parsed.events[0].lpf).toBe(1800);

    const peaks = synthesizeStrudelBipolarPeaks('s("bd sd hh cp")', 64, 4);
    expect(peaks.maxs.length).toBe(64);
    expect(peaks.mins.length).toBe(64);
    expect(peaks.low?.length).toBe(64);
    expect(peaks.mid?.length).toBe(64);
    expect(peaks.high?.length).toBe(64);
  });

  it('reads, updates, and removes modifiers structurally while ignoring quotes and comments', () => {
    const withComment = "// .lpf(9999)\ns('bd.lpf(123)').lpf(2400).room(0.3)";
    expect(readModifier(withComment, 'lpf', 1000)).toBe(2400);
    expect(readModifier(withComment, 'room', 0)).toBe(0.3);
    expect(readModifier(withComment, 'delay', 0.15)).toBe(0.15);

    const updated = setModifier(withComment, 'lpf', 1200);
    expect(updated).toContain("// .lpf(9999)");
    expect(updated).toContain("s('bd.lpf(123)')");
    expect(updated).toContain(".lpf(1200)");

    const appended = setModifier("s('bd*4')", 'delay', 0.25);
    expect(appended).toBe("s('bd*4').delay(0.25)");

    const removed = removeModifier("s('bd*4').lpf(1200).room(0.4)", 'lpf');
    expect(removed).toBe("s('bd*4').room(0.4)");
  });

  it('extracts pure musical context with [SONG_CTX] header without store/engine imports', async () => {
    const ctx = await extractContext(
      {
        bpm: 124,
        timeSignature: [4, 4],
        duration: 60,
        playhead: 8,
        keyScale: 'A minor',
        stylePrompt: 'synthwave',
        selectedTrackId: 'master',
        selection: { start: 8, end: 16 },
        tracks: [
          {
            id: 'master',
            name: 'Master',
            type: 'stem',
            color: '#ff2a85',
            volume: 1,
            pan: 0,
            muted: false,
            solo: false,
            fx: DEFAULT_FX,
            clips: [],
          },
        ],
        takes: [],
      },
      () => undefined,
      'master',
    );

    expect(ctx).toContain('[SONG_CTX]');
    expect(ctx).not.toContain('v2');
    expect(ctx).toContain('tempo:124');
    expect(ctx).toContain('key:A:minor');
    expect(ctx).toContain('style:synthwave');
  });
});
