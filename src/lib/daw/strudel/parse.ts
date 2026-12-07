/**
 * Strudel Pattern Evaluator & Music Theory Engine
 * Tokenizes, validates, and parses Strudel live-coding mini-notation strings,
 * including multi-cycle <...> alternation, chord symbols, .scale() degrees,
 * Euclidean (k,n,r) rhythms, step weights (@N), replications (!N), and stack() layers.
 */

import {
  CHORD_INTERVALS,
  FLAT_NOTES,
  NOTE_TO_SEMITONE,
  SCALE_INTERVALS,
  SHARP_NOTES,
} from '../../audio/theory';
import { findModifierCalls } from './modify';

export interface StrudelEvent {
  time: number; // 0.0 to 1.0 (normalized cycle time)
  duration: number; // 0.0 to 1.0 (normalized duration)
  type: 'sound' | 'note';
  value: string; // e.g. 'bd', 'sd', 'hh', 'oh', 'cp', 'rim', 'tom', 'ht', 'mt', 'lt', 'ride' or note 'C3', 'Eb3'
  voiceId?: number; // Isolated voice/layer index inside stack() or multi-line patterns
  synthSound?: string; // e.g. 'sawtooth', 'square', 'triangle', 'sine', 'supersaw'
  gain?: number;
  lpf?: number;
  hpf?: number;
  pan?: number;
  room?: number;
  delay?: number;
  speed?: number;
  cycle?: number;
}

export interface ParsedStrudelPattern {
  events: StrudelEvent[];
  cycles: StrudelEvent[][]; // Events per cycle (0 .. cycleCount - 1) for <...> and .slow() progressions
  cycleCount: number; // Number of cycles in the full progression (1..16)
  effectiveBarRate: number; // Transport bar clock multiplier (1.0 for multi-layer stack(), overall rate for single expr)
  isReversed?: boolean;
  isValid?: boolean;
  errors?: string[];
  rawCode: string;
}

export interface StrudelValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  pattern: ParsedStrudelPattern;
}

function prefersFlats(rootName: string, modeName = 'minor'): boolean {
  const upper = rootName.toUpperCase();
  if (upper.includes('B') && upper !== 'B') return true;
  if (upper.includes('#')) return false;
  const isMinor = modeName.toLowerCase().includes('min') || modeName.toLowerCase().includes('dor') || modeName.toLowerCase().includes('phr');
  if (isMinor) {
    return ['C', 'D', 'F', 'G'].includes(upper);
  }
  return ['F'].includes(upper);
}

function semitoneToNoteName(midi: number, useFlats = true): string {
  const clamped = Math.max(12, Math.min(108, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 1;
  const names = useFlats ? FLAT_NOTES : SHARP_NOTES;
  return `${names[pc].toUpperCase()}${octave}`;
}

/**
 * Generates an authoritative reference table of scale pitches, bass roots, and diatonic 7th chord voicings
 * for a given keyScale string (e.g. "C minor", "F# minor", "Eb major").
 */
export function getScaleAndChordReference(keyScale = 'C minor'): {
  root: string;
  mode: 'major' | 'minor';
  scaleNotes: string[];
  bassRoots: string[];
  diatonicChords: { symbol: string; voicing: string; functionName: string }[];
  defaultProgression: string[];
} {
  const match = keyScale.trim().match(/^([A-Ga-g][#b]?)\s*(.*)$/);
  const rawRoot = match ? match[1] : 'C';
  const rawMode = (match?.[2] || 'minor').toLowerCase();
  const isMinor = !rawMode.includes('maj') && !rawMode.includes('ion') && !rawMode.includes('lyd') && !rawMode.includes('mix');
  const mode: 'major' | 'minor' = isMinor ? 'minor' : 'major';
  const rootKey = rawRoot.toUpperCase();
  const rootSemi = NOTE_TO_SEMITONE[rootKey] ?? 0;
  const useFlats = prefersFlats(rawRoot, mode);
  const names = useFlats ? FLAT_NOTES : SHARP_NOTES;
  const intervals = SCALE_INTERVALS[mode];

  const scaleNotes = intervals.map((iv) => names[(rootSemi + iv) % 12]);
  const bassRoots = intervals.map((iv) => `${names[(rootSemi + iv) % 12].toLowerCase()}2`);

  const chordQualities = isMinor
    ? [
        { deg: 0, suffix: 'm7', ivs: [0, 3, 7, 10], fn: 'i (Tonic)' },
        { deg: 3, suffix: 'm7', ivs: [0, 3, 7, 10], fn: 'iv (Subdominant)' },
        { deg: 5, suffix: 'maj7', ivs: [0, 4, 7, 11], fn: 'VI (Submediant)' },
        { deg: 4, suffix: '7', ivs: [0, 4, 7, 10], fn: 'V7 (Dominant)' },
        { deg: 6, suffix: '7', ivs: [0, 4, 7, 10], fn: 'VII7 (Subtonic)' },
        { deg: 2, suffix: 'maj7', ivs: [0, 4, 7, 11], fn: 'III (Mediant)' },
      ]
    : [
        { deg: 0, suffix: 'maj7', ivs: [0, 4, 7, 11], fn: 'I (Tonic)' },
        { deg: 5, suffix: 'm7', ivs: [0, 3, 7, 10], fn: 'vi (Relative Minor)' },
        { deg: 3, suffix: 'maj7', ivs: [0, 4, 7, 11], fn: 'IV (Subdominant)' },
        { deg: 4, suffix: '7', ivs: [0, 4, 7, 10], fn: 'V7 (Dominant)' },
        { deg: 1, suffix: 'm7', ivs: [0, 3, 7, 10], fn: 'ii (Supertonic)' },
      ];

  const diatonicChords = chordQualities.map((q) => {
    const chordRootSemi = (rootSemi + intervals[q.deg]) % 12;
    const chordRootName = names[chordRootSemi];
    const baseMidi = 48 + chordRootSemi; // Octave 3
    const pitches = q.ivs.map((iv) => semitoneToNoteName(baseMidi + iv, useFlats).toLowerCase());
    return {
      symbol: `${chordRootName}${q.suffix}`,
      voicing: `[${pitches.join(',')}]`,
      functionName: q.fn,
    };
  });

  const defaultProgression = diatonicChords.slice(0, 4).map((c) => c.symbol);

  return {
    root: names[rootSemi],
    mode,
    scaleNotes,
    bassRoots,
    diatonicChords,
    defaultProgression,
  };
}

function parseScaleSpec(scaleStr?: string): { rootSemi: number; intervals: number[]; useFlats: boolean } | undefined {
  if (!scaleStr) return undefined;
  const cleaned = scaleStr.trim().replace(/:/g, ' ');
  const m = cleaned.match(/^([A-Ga-g][#b]?)\s*(.*)$/);
  if (!m) return undefined;
  const rootStr = m[1].toUpperCase();
  const rootSemi = NOTE_TO_SEMITONE[rootStr];
  if (rootSemi === undefined) return undefined;
  const modeRaw = (m[2] || 'minor').toLowerCase().replace(/[^a-z]/g, '');
  const intervals = SCALE_INTERVALS[modeRaw] || (modeRaw.includes('maj') ? SCALE_INTERVALS.major : SCALE_INTERVALS.minor);
  return {
    rootSemi,
    intervals,
    useFlats: prefersFlats(m[1], modeRaw),
  };
}

/**
 * Checks if a token is a chord symbol (e.g. Cm7, Fm7, Abmaj7, G7, Dm9, Fsus4)
 * and returns its constituent scientific pitch strings (e.g. ['C3', 'EB3', 'G3', 'BB3']).
 * Never matches standard scientific single-note tokens like c2, eb3, f#4, g5.
 */
export function expandChordSymbol(token: string, defaultOctave = 3): string[] | null {
  const trimmed = token.trim();
  if (/^[a-g][#b]?[0-8]$/.test(trimmed)) return null;
  if (/^[A-G][#b]?[0-6]$/.test(trimmed)) return null;

  const m = trimmed.match(/^([A-Ga-g][#b]?)(maj9|maj7|M7|min9|min7|mMaj7|m7b5|dim7|dom7|sus4|sus2|sus|add9|madd9|aug|dim|min|maj|m9|m7|m6|m11|m|M|-|6|7|9|11|5)?(?:\/([A-Ga-g][#b]?))?$/);
  if (!m) return null;

  const rootStr = m[1];
  const quality = m[2] ?? '';
  const slashBass = m[3];

  if (!quality && rootStr === rootStr.toLowerCase()) {
    return null;
  }

  const intervals = CHORD_INTERVALS[quality];
  if (!intervals) return null;

  const rootSemi = NOTE_TO_SEMITONE[rootStr.toUpperCase()];
  if (rootSemi === undefined) return null;

  const useFlats = prefersFlats(rootStr, quality.startsWith('m') && !quality.startsWith('maj') ? 'minor' : 'major');
  const baseMidi = (defaultOctave + 1) * 12 + rootSemi;

  const notes = intervals.map((iv) => semitoneToNoteName(baseMidi + iv, useFlats));
  if (slashBass) {
    const bassSemi = NOTE_TO_SEMITONE[slashBass.toUpperCase()];
    if (bassSemi !== undefined) {
      const bassMidi = defaultOctave * 12 + bassSemi;
      notes.unshift(semitoneToNoteName(bassMidi, useFlats));
    }
  }
  return notes;
}

function stripCommentsAndPrefixes(code: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];

    if (!inSingle && !inDouble && ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    out += ch;
    i++;
  }

  return out.replace(/^\s*(?:\$[a-zA-Z0-9_]*|d\d+)\s*:\s*/gm, '');
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return Math.max(1, x);
}

function lcm(a: number, b: number): number {
  if (a <= 0 || b <= 0) return Math.max(1, a, b);
  return Math.min(16, Math.round((a * b) / gcd(a, b)));
}

function detectAngleBracketCycles(str: string): number {
  let period = 1;
  let i = 0;
  while (i < str.length) {
    if (str[i] === '<') {
      let depth = 1;
      const start = i + 1;
      i++;
      while (i < str.length && depth > 0) {
        if (str[i] === '<') depth++;
        else if (str[i] === '>') depth--;
        i++;
      }
      const inner = str.slice(start, Math.max(start, i - 1));
      const items = tokenizeMiniNotation(inner);
      if (items.length > 1) {
        period = lcm(period, items.length);
      }
      for (const item of items) {
        if (item.includes('<')) {
          period = lcm(period, items.length * detectAngleBracketCycles(item));
        }
      }
    } else {
      i++;
    }
  }
  return period;
}

function resolveCycleAlternations(str: string, cycleIndex: number): string {
  let result = '';
  let i = 0;
  while (i < str.length) {
    if (str[i] === '<') {
      let depth = 1;
      const start = i + 1;
      i++;
      while (i < str.length && depth > 0) {
        if (str[i] === '<') depth++;
        else if (str[i] === '>') depth--;
        i++;
      }
      const inner = str.slice(start, Math.max(start, i - 1)).trim();
      const items = tokenizeMiniNotation(inner);
      if (items.length === 0) {
        result += '~';
      } else {
        const chosenIdx = ((cycleIndex % items.length) + items.length) % items.length;
        const nextCycleIdx = Math.floor(cycleIndex / items.length);
        const chosen = resolveCycleAlternations(items[chosenIdx], nextCycleIdx);
        result += chosen;
      }
    } else {
      result += str[i];
      i++;
    }
  }
  return result;
}

interface SubExpressionPlan {
  voiceId: number;
  patternType: 'sound' | 'note';
  patternContent: string;
  synthSound?: string;
  scaleSpec?: { rootSemi: number; intervals: number[]; useFlats: boolean };
  subRateModifier: number;
  speed?: number;
  gain?: number;
  lpf?: number;
  hpf?: number;
  pan?: number;
  room?: number;
  delay?: number;
  degradeProb?: number;
  juxTransform?: 'rev' | 'fast2' | 'slow2' | 'none';
  subReversed: boolean;
}

function deterministicHash(seed: number): number {
  let x = (seed | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function detectMiniSlowCycles(str: string): number {
  let period = 1;
  const matches = str.matchAll(/\/(\d+)/g);
  for (const m of matches) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 1 && n <= 16) {
      period = lcm(period, n);
    }
  }
  return period;
}

function parseJuxTransform(argText: string): 'rev' | 'fast2' | 'slow2' | 'none' {
  const clean = argText.trim().toLowerCase();
  if (!clean || clean === 'rev' || clean.includes('.rev')) return 'rev';
  if (clean.includes('fast')) return 'fast2';
  if (clean.includes('slow')) return 'slow2';
  return 'rev';
}

const PARSE_CACHE_LIMIT = 64;
const parsePatternCache = new Map<string, ParsedStrudelPattern>();

export function parseStrudelPattern(code: string): ParsedStrudelPattern {
  if (!code || typeof code !== 'string') {
    return { events: [], cycles: [[]], cycleCount: 1, effectiveBarRate: 1.0, rawCode: code || '' };
  }

  const cached = parsePatternCache.get(code);
  if (cached) {
    return { ...cached };
  }

  const rawCode = code;
  const cleanedCode = stripCommentsAndPrefixes(code);
  const subExprs = splitSubExpressions(cleanedCode);

  let overallRateModifier = 1.0;
  let anyReversed = false;
  const plans: SubExpressionPlan[] = [];
  let totalCycles = 1;

  for (const sub of subExprs) {
    const trimmed = sub.trim();
    if (!trimmed) continue;

    const calls = findModifierCalls(trimmed);
    let subRateModifier = 1.0;
    let speed: number | undefined;
    let gain: number | undefined;
    let lpf: number | undefined;
    let hpf: number | undefined;
    let pan: number | undefined;
    let room: number | undefined;
    let delay: number | undefined;
    let scaleStr: string | undefined;
    let degradeProb: number | undefined;
    let juxTransform: 'rev' | 'fast2' | 'slow2' | 'none' | undefined;
    let subReversed = false;

    for (const call of calls) {
      if (call.method === 'fast') {
        const val = call.numberValue !== null && call.numberValue > 0 ? call.numberValue : 1.0;
        subRateModifier *= val;
      } else if (call.method === 'speed') {
        const val = call.numberValue !== null && call.numberValue > 0 ? call.numberValue : 1.0;
        subRateModifier *= val;
        speed = val;
      } else if (call.method === 'slow') {
        const val = call.numberValue !== null && call.numberValue > 0 ? call.numberValue : 1.0;
        subRateModifier /= val;
      } else if (call.method === 'gain' && gain === undefined && call.numberValue !== null) {
        gain = call.numberValue;
      } else if (call.method === 'lpf' && lpf === undefined && call.numberValue !== null) {
        lpf = call.numberValue;
      } else if (call.method === 'hpf' && hpf === undefined && call.numberValue !== null) {
        hpf = call.numberValue;
      } else if (call.method === 'pan' && pan === undefined && call.numberValue !== null) {
        pan = call.numberValue;
      } else if (call.method === 'room' && room === undefined && call.numberValue !== null) {
        room = call.numberValue;
      } else if (call.method === 'delay' && delay === undefined && call.numberValue !== null) {
        delay = call.numberValue;
      } else if (call.method === 'scale' && scaleStr === undefined && call.stringValue !== null) {
        scaleStr = call.stringValue;
      } else if (call.method === 'rev') {
        subReversed = true;
        anyReversed = true;
      } else if (call.method === 'degrade') {
        degradeProb = 0.5;
      } else if (call.method === 'degradeBy') {
        const p = call.numberValue !== null ? Math.max(0, Math.min(1, call.numberValue)) : 0.5;
        degradeProb = p;
      } else if (call.method === 'jux') {
        juxTransform = parseJuxTransform(call.argText);
      }
    }

    subRateModifier = Math.min(16, Math.max(0.125, subRateModifier));
    overallRateModifier = Math.min(16, Math.max(0.125, overallRateModifier * subRateModifier));
    const scaleSpec = parseScaleSpec(scaleStr);

    let patternType: 'sound' | 'note' = 'sound';
    let patternContent = trimmed;
    let synthSound: string | undefined;

    const noteMatch = trimmed.match(/(?:^|[^.a-zA-Z0-9_])(?:note|n|chord)\(\s*["']([^"']+)["']\s*\)/);
    const chainedNoteMatch = trimmed.match(/\.(?:note|n|chord)\(\s*["']([^"']+)["']\s*\)/);
    const sMatch = trimmed.match(/(?:^|[^.a-zA-Z0-9_])(?:s|sound)\(\s*["']([^"']+)["']\s*\)/);
    const chainedSMatch = trimmed.match(/\.(?:s|sound)\(\s*["']([^"']+)["']\s*\)/);

    if (noteMatch || chainedNoteMatch) {
      patternType = 'note';
      patternContent = (noteMatch ?? chainedNoteMatch)![1];
      if (chainedSMatch) {
        synthSound = chainedSMatch[1].trim().toLowerCase();
      } else if (sMatch) {
        synthSound = sMatch[1].trim().toLowerCase();
      }
    } else if (sMatch || chainedSMatch) {
      patternType = 'sound';
      patternContent = (sMatch ?? chainedSMatch)![1];
    } else {
      const unquotedNote = trimmed.match(/(?:^|[^.a-zA-Z0-9_])(?:note|n|chord)\(\s*([^)]+)\s*\)/);
      const unquotedS = trimmed.match(/(?:^|[^.a-zA-Z0-9_])(?:s|sound)\(\s*([^)]+)\s*\)/);
      if (unquotedNote) {
        patternType = 'note';
        patternContent = unquotedNote[1].trim();
      } else if (unquotedS) {
        patternType = 'sound';
        patternContent = unquotedS[1].trim();
      } else {
        patternContent = patternContent.replace(/\.[a-zA-Z0-9_]+\([^)]*\)/g, '').trim();
        if (/[a-gA-G][#b]?\d/.test(patternContent) || scaleSpec) {
          patternType = 'note';
        }
      }
    }

    patternContent = expandEuclideanRhythms(patternContent);

    const exprCycles = lcm(detectAngleBracketCycles(patternContent), detectMiniSlowCycles(patternContent));
    totalCycles = lcm(totalCycles, exprCycles);
    if (plans.length > 0 && subRateModifier < 1.0 && subRateModifier >= 0.125) {
      const slowSpan = Math.round(1 / subRateModifier);
      if (slowSpan > 1) totalCycles = lcm(totalCycles, slowSpan);
    }

    plans.push({
      voiceId: plans.length,
      patternType,
      patternContent,
      synthSound,
      scaleSpec,
      subRateModifier,
      speed,
      gain,
      lpf,
      hpf,
      pan,
      room,
      delay,
      degradeProb,
      juxTransform,
      subReversed,
    });
  }

  if (plans.length > 1) {
    for (const p of plans) {
      if (p.subRateModifier < 1.0 && p.subRateModifier >= 0.125) {
        const slowSpan = Math.round(1 / p.subRateModifier);
        if (slowSpan > 1) totalCycles = lcm(totalCycles, slowSpan);
      }
    }
  }

  const isMultiLayer = plans.length > 1;
  const cycles: StrudelEvent[][] = [];

  for (let c = 0; c < totalCycles; c++) {
    const cycleEvents: StrudelEvent[] = [];

    for (const plan of plans) {
      const layerFastReps =
        isMultiLayer && plan.subRateModifier > 1.0 && Number.isFinite(plan.subRateModifier)
          ? Math.min(8, Math.max(1, Math.round(plan.subRateModifier)))
          : 1;

      const emitForPlan = (
        voiceId: number,
        reverseOverride: boolean,
        panOverride: number | undefined,
        rateBoost = 1,
      ) => {
        const reps = Math.min(8, Math.max(1, Math.round(layerFastReps * rateBoost)));
        let evCounter = 0;
        for (let rep = 0; rep < reps; rep++) {
          const effectiveCycleIdx = c * reps + rep;
          const resolvedContent = resolveCycleAlternations(plan.patternContent, effectiveCycleIdx);
          const lanes = splitByTopLevelComma(resolvedContent);

          const sliceStart = rep / reps;
          const sliceEnd = (rep + 1) / reps;

          for (const lane of lanes) {
            if (cycleEvents.length >= 256) break;
            const rawLaneEvents = parseLane(lane, sliceStart, sliceEnd, plan.patternType, plan.scaleSpec, effectiveCycleIdx);
            for (const ev of rawLaneEvents) {
              if (cycleEvents.length >= 256) break;
              evCounter += 1;
              if (plan.degradeProb !== undefined && plan.degradeProb > 0) {
                const roll = deterministicHash((voiceId + 1) * 7919 + c * 104729 + evCounter * 31);
                if (roll < plan.degradeProb) continue;
              }
              const time = reverseOverride ? Math.max(0, 1 - ev.time - ev.duration) : ev.time;
              const finalPan = panOverride !== undefined ? panOverride : plan.pan;
              cycleEvents.push({
                ...ev,
                voiceId,
                time,
                cycle: c,
                ...(plan.synthSound ? { synthSound: plan.synthSound } : {}),
                ...(plan.gain !== undefined ? { gain: ev.gain !== undefined ? ev.gain * plan.gain : plan.gain } : {}),
                ...(plan.lpf !== undefined ? { lpf: plan.lpf } : {}),
                ...(plan.hpf !== undefined ? { hpf: plan.hpf } : {}),
                ...(finalPan !== undefined ? { pan: finalPan } : {}),
                ...(plan.room !== undefined ? { room: plan.room } : {}),
                ...(plan.delay !== undefined ? { delay: plan.delay } : {}),
                ...(plan.speed !== undefined ? { speed: plan.speed } : {}),
              });
            }
          }
        }
      };

      if (plan.juxTransform && plan.juxTransform !== 'none') {
        emitForPlan(plan.voiceId * 2, plan.subReversed, -0.6, 1);
        emitForPlan(
          plan.voiceId * 2 + 1,
          plan.juxTransform === 'rev' ? !plan.subReversed : plan.subReversed,
          0.6,
          plan.juxTransform === 'fast2' ? 2 : 1,
        );
      } else {
        emitForPlan(plan.voiceId, plan.subReversed, plan.pan, 1);
      }
    }

    cycleEvents.sort((a, b) => a.time - b.time);
    cycles.push(cycleEvents);
  }

  const primaryEvents = cycles[0] ?? [];

  const result: ParsedStrudelPattern = {
    events: primaryEvents,
    cycles,
    cycleCount: totalCycles,
    effectiveBarRate: isMultiLayer ? 1.0 : overallRateModifier,
    isReversed: anyReversed,
    isValid: true,
    rawCode,
  };

  if (parsePatternCache.size >= PARSE_CACHE_LIMIT) {
    const oldestKey = parsePatternCache.keys().next().value;
    if (oldestKey !== undefined) parsePatternCache.delete(oldestKey);
  }
  parsePatternCache.set(code, result);

  return { ...result };
}

/**
 * Validates a Strudel code snippet and returns structured errors/warnings plus the parsed pattern.
 */
export function validateStrudelPattern(code: string): StrudelValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!code || !code.trim()) {
    errors.push('Pattern code is empty.');
    return {
      valid: false,
      errors,
      warnings,
      pattern: { events: [], cycles: [[]], cycleCount: 1, effectiveBarRate: 1.0, isValid: false, errors, rawCode: code || '' },
    };
  }

  const cleaned = stripCommentsAndPrefixes(code);

  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
    } else {
      if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      else if (ch === '<') angleDepth++;
      else if (ch === '>') angleDepth--;
    }
  }

  if (inSingle || inDouble) errors.push('Unclosed string quote in pattern.');
  if (parenDepth !== 0) errors.push(`Unbalanced parentheses (delta: ${parenDepth}).`);
  if (bracketDepth !== 0) errors.push(`Unbalanced square brackets (delta: ${bracketDepth}).`);
  if (angleDepth !== 0) errors.push(`Unbalanced angle brackets <...> (delta: ${angleDepth}).`);

  const pattern = parseStrudelPattern(code);
  const totalEventsAcrossCycles = pattern.cycles.reduce((acc, cyc) => acc + cyc.length, 0);
  if (totalEventsAcrossCycles === 0) {
    errors.push('Pattern produced 0 playable sound or note events.');
  }

  pattern.isValid = errors.length === 0;
  if (errors.length > 0) pattern.errors = errors;

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    pattern,
  };
}

function unwrapStackCall(expr: string): { inner: string; suffix: string } | null {
  const trimmed = expr.trim();
  const match = trimmed.match(/^stack\s*\(/i);
  if (!match) return null;
  const openIdx = trimmed.indexOf('(');
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          return {
            inner: trimmed.slice(openIdx + 1, i),
            suffix: trimmed.slice(i + 1).trim(),
          };
        }
      }
    }
  }
  return null;
}

function splitSubExpressions(code: string): string[] {
  const trimmed = code.trim();
  const unwrapped = unwrapStackCall(trimmed);
  if (unwrapped) {
    return splitSubExpressions(unwrapped.inner).map((item) =>
      unwrapped.suffix ? `${item}${unwrapped.suffix}` : item,
    );
  }

  const subExprs: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let bracketDepth = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed[i];

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += char;
    } else if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += char;
    } else if (!inSingleQuote && !inDoubleQuote) {
      if (char === '(' || char === '[' || char === '{') {
        bracketDepth++;
        current += char;
      } else if (char === ')' || char === ']' || char === '}') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        current += char;
      } else if ((char === ',' || char === '\n' || char === ';') && bracketDepth === 0) {
        if (current.trim()) {
          subExprs.push(current.trim());
        }
        current = '';
      } else {
        current += char;
      }
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    subExprs.push(current.trim());
  }

  return subExprs.flatMap((expr) => {
    const cleanExpr = expr.trim();
    const nested = unwrapStackCall(cleanExpr);
    if (nested) {
      return splitSubExpressions(nested.inner).map((item) =>
        nested.suffix ? `${item}${nested.suffix}` : item,
      );
    }
    return [cleanExpr];
  });
}

function splitByTopLevelComma(str: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '[' || ch === '(' || ch === '{' || ch === '<') {
      depth++;
      current += ch;
    } else if (ch === ']' || ch === ')' || ch === '}' || ch === '>') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function expandEuclideanRhythms(content: string): string {
  return content.replace(
    /(\[[^\]]+\]|[a-zA-Z0-9_#]+)\(\s*(-?\d+)\s*,\s*(-?\d+)(?:\s*,\s*(-?\d+))?\s*\)/g,
    (_, sound, kStr, nStr, rStr) => {
      const k = parseInt(kStr, 10);
      const rawN = parseInt(nStr, 10);
      const r = rStr !== undefined ? parseInt(rStr, 10) || 0 : 0;
      if (isNaN(k) || isNaN(rawN) || rawN <= 0) return sound;
      const n = Math.min(64, rawN);
      if (k <= 0) return `[${new Array(n).fill('~').join(' ')}]`;

      const steps: string[] = [];
      for (let i = 0; i < n; i++) {
        const idx = (((i - r) % n) + n) % n;
        if ((idx * k) % n < k) {
          steps.push(sound);
        } else {
          steps.push('~');
        }
      }
      return `[${steps.join(' ')}]`;
    }
  );
}

function parseLane(
  str: string,
  startTime: number,
  endTime: number,
  defaultType: 'sound' | 'note',
  scaleSpec?: { rootSemi: number; intervals: number[]; useFlats: boolean },
  cycleIndex = 0
): StrudelEvent[] {
  const events: StrudelEvent[] = [];
  const rawTokens = tokenizeMiniNotation(str);
  if (rawTokens.length === 0) return events;

  const weightedTokens: { token: string; weight: number }[] = [];
  for (const rawTok of rawTokens) {
    let tok = rawTok;
    let weight = 1;

    const repMatch = tok.match(/^(\[.*\]|<.*>|[^[\]]+?)!(\d+)$/);
    if (repMatch) {
      const baseTok = repMatch[1];
      const count = Math.min(16, Math.max(1, parseInt(repMatch[2], 10) || 1));
      for (let r = 0; r < count; r++) {
        weightedTokens.push({ token: baseTok, weight: 1 });
      }
      continue;
    }

    const weightMatch = tok.match(/^(\[.*\]|<.*>|[^[\]]+?)@([\d.]+)$/);
    if (weightMatch) {
      tok = weightMatch[1];
      const parsedWeight = parseFloat(weightMatch[2]);
      if (Number.isFinite(parsedWeight) && parsedWeight > 0) {
        weight = parsedWeight;
      }
    }

    weightedTokens.push({ token: tok, weight });
  }

  const totalWeight = weightedTokens.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) return events;

  const totalDuration = endTime - startTime;
  let currentSlotStart = startTime;

  for (const { token: tok, weight } of weightedTokens) {
    const slotDuration = (weight / totalWeight) * totalDuration;
    const slotStart = currentSlotStart;
    const slotEnd = slotStart + slotDuration;
    currentSlotStart = slotEnd;

    let multiplier = 1;
    let content = tok;
    let probGainMultiplier: number | undefined;

    const probMatch = content.match(/^(.*?)\?([\d.]*)$/);
    if (probMatch && probMatch[1]) {
      content = probMatch[1];
      probGainMultiplier = 0.8;
    }

    const slowMatch = content.match(/^(.*?)\/([\d.]+)$/);
    if (slowMatch && slowMatch[1]) {
      const slowDiv = Math.max(1, Math.round(parseFloat(slowMatch[2]) || 1));
      if (slowDiv > 1 && cycleIndex % slowDiv !== 0) {
        continue;
      }
      content = slowMatch[1];
    }

    const multMatch = content.match(/^(.*?)\*(\d+)$/);
    if (multMatch) {
      content = multMatch[1];
      multiplier = Math.min(32, Math.max(1, parseInt(multMatch[2], 10) || 1));
    }

    const subStepDuration = (slotEnd - slotStart) / multiplier;

    for (let rep = 0; rep < multiplier; rep++) {
      const repStart = slotStart + rep * subStepDuration;
      const repEnd = repStart + subStepDuration;

      if (content.startsWith('[') && content.endsWith(']')) {
        const inner = content.slice(1, -1).trim();
        if (inner.includes('|') && !inner.includes(',')) {
          const choices = inner.split('|').map((s) => s.trim()).filter(Boolean);
          if (choices.length > 0) {
            const chosen = choices[(cycleIndex + rep) % choices.length];
            events.push(...parseLane(chosen, repStart, repEnd, defaultType, scaleSpec, cycleIndex));
            continue;
          }
        }
        const parallelVoices = splitByTopLevelComma(inner);
        if (parallelVoices.length > 1) {
          for (const voice of parallelVoices) {
            events.push(...parseLane(voice, repStart, repEnd, defaultType, scaleSpec, cycleIndex));
          }
        } else {
          events.push(...parseLane(inner, repStart, repEnd, defaultType, scaleSpec, cycleIndex));
        }
      } else if (content.includes('|')) {
        const choices = content.split('|').map((s) => s.trim()).filter(Boolean);
        if (choices.length > 0) {
          const chosen = choices[(cycleIndex + rep) % choices.length];
          events.push(...parseLane(chosen, repStart, repEnd, defaultType, scaleSpec, cycleIndex));
        }
      } else if (content === '~' || content === '.' || content === 'rest' || content === '_') {
        // Rest (silence)
      } else {
        const isNotePitch = /^[a-gA-G][#b]?\d$/.test(content);
        if (isNotePitch) {
          events.push({
            time: repStart,
            duration: repEnd - repStart,
            type: 'note',
            value: content.toUpperCase(),
            ...(probGainMultiplier !== undefined ? { gain: probGainMultiplier } : {}),
          });
          continue;
        }

        const chordNotes = defaultType === 'note' ? expandChordSymbol(content, 3) : null;
        if (chordNotes && chordNotes.length > 0) {
          for (const chordPitch of chordNotes) {
            events.push({
              time: repStart,
              duration: repEnd - repStart,
              type: 'note',
              value: chordPitch,
              ...(probGainMultiplier !== undefined ? { gain: probGainMultiplier } : {}),
            });
          }
          continue;
        }

        if (defaultType === 'note' && /^-?\d+$/.test(content)) {
          const deg = parseInt(content, 10);
          const spec = scaleSpec ?? { rootSemi: 0, intervals: SCALE_INTERVALS.minor, useFlats: true };
          const len = spec.intervals.length;
          const octShift = Math.floor(deg / len);
          const idx = ((deg % len) + len) % len;
          const midi = 60 + spec.rootSemi + octShift * 12 + spec.intervals[idx];
          events.push({
            time: repStart,
            duration: repEnd - repStart,
            type: 'note',
            value: semitoneToNoteName(midi, spec.useFlats),
            ...(probGainMultiplier !== undefined ? { gain: probGainMultiplier } : {}),
          });
          continue;
        }

        const cleanSound = content.split(':')[0].toLowerCase();
        events.push({
          time: repStart,
          duration: repEnd - repStart,
          type: defaultType,
          value: cleanSound,
          ...(probGainMultiplier !== undefined ? { gain: probGainMultiplier } : {}),
        });
      }
    }
  }

  return events;
}

function tokenizeMiniNotation(str: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let angleDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < str.length; i++) {
    const char = str[i];

    if (char === '[') {
      bracketDepth++;
      current += char;
    } else if (char === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += char;
    } else if (char === '<') {
      angleDepth++;
      current += char;
    } else if (char === '>') {
      angleDepth = Math.max(0, angleDepth - 1);
      current += char;
    } else if (char === '(') {
      parenDepth++;
      current += char;
    } else if (char === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += char;
    } else if (/\s/.test(char) && bracketDepth === 0 && angleDepth === 0 && parenDepth === 0) {
      if (current.trim()) {
        tokens.push(current.trim());
        current = '';
      }
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    tokens.push(current.trim());
  }

  return tokens;
}
