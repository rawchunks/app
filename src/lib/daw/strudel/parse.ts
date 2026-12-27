/**
 * Deterministic Pattern Lexer, AST Evaluator & Music Theory Engine (`strudel/parse.ts`)
 * - Zero regex heuristics: pure character scanner + recursive-descent expression & mini-notation AST
 * - Supports `stack(...)`, nested multiplicative `cat(...)`/`slowcat(...)`, `seq(...)`/`fastcat(...)`,
 *   negative `.speed(-1)` reverse playback flag (decoupled from bar clock), `jux(rev)`/`jux(slow(k))`/`jux(fast(k))`,
 *   per-layer `.slow()`/`.fast()` inside `stack()`, Euclidean `(k,n,r)`, weights `@N`, replications `!N`,
 *   degrade `?p`, cycle alternations `<...>`, chord symbols, `.scale()` degrees, and 16-voice GM drum mapping
 */

import {
  CHORD_INTERVALS,
  FLAT_NOTES,
  NOTE_TO_SEMITONE,
  SCALE_INTERVALS,
  SHARP_NOTES,
} from '../../audio/theory';

export interface StrudelEvent {
  time: number; // 0.0 to 1.0 (normalized cycle time)
  duration: number; // 0.0 to 1.0 (normalized duration)
  type: 'sound' | 'note';
  value: string; // e.g. 'bd', 'sd', 'hh', 'oh', 'cp', 'rim', 'lt', 'mt', 'ht', 'ride' or note 'C3', 'EB3'
  voiceId?: number; // Isolated voice/layer index inside stack() or multi-line patterns
  drumVoiceId?: number; // 0..15 matching Phase 1 Rust `drums.rs`
  gmMidi?: number; // GM percussion MIDI note number matching `drums.rs::midi_to_voice`
  synthSound?: string; // e.g. 'sawtooth', 'square', 'triangle', 'sine', 'supersaw', 'acid', 'swarm'
  gain?: number;
  lpf?: number;
  hpf?: number;
  pan?: number;
  room?: number;
  delay?: number;
  speed?: number; // Sample/playback speed (negative values reverse playback!)
  reversed?: boolean; // True when `.speed(v < 0)` reverses playback
  accent?: boolean; // `.accent()` 303 accent emphasis
  slide?: boolean; // `.slide()` 303/MPE portamento flag
  acid?: boolean; // `.acid()` 303 voicing flag
  vintage?: number; // `.vintage()` clock/12-bit warmth depth
  hyper?: number; // `.hyper()` parallel upward+downward OTT depth
  fxPlugin?: 'shift' | 'glitch' | 'modal' | 'swarm';
  fxAmount?: number;
  cycle?: number;
}

export interface ParsedStrudelPattern {
  events: StrudelEvent[];
  cycles: StrudelEvent[][]; // Events per cycle (0 .. cycleCount - 1)
  cycleCount: number; // Number of cycles in the full progression (1..16)
  effectiveBarRate: number; // Transport bar clock multiplier (1.0 for multi-layer, overall fast/slow rate for single expr)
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

// ---------- Full 16-Voice GM Drum Kit Mapping Matching Rust `drums.rs::midi_to_voice` ----------

export interface DrumVoiceMapping {
  voiceId: number;
  gmMidi: number;
  canonical: string;
  aliases: readonly string[];
}

export const GM_DRUM_KIT: readonly DrumVoiceMapping[] = [
  { voiceId: 0, gmMidi: 36, canonical: 'bd', aliases: ['bd', 'kick', 'bassdrum', 'kd'] },
  { voiceId: 1, gmMidi: 38, canonical: 'sd', aliases: ['sd', 'snare', 'sn'] },
  { voiceId: 2, gmMidi: 42, canonical: 'ch', aliases: ['ch', 'hh', 'hihat', 'hat', 'closedhat'] },
  { voiceId: 3, gmMidi: 46, canonical: 'oh', aliases: ['oh', 'openhat'] },
  { voiceId: 4, gmMidi: 39, canonical: 'cp', aliases: ['cp', 'clap', 'handclap'] },
  { voiceId: 5, gmMidi: 37, canonical: 'rim', aliases: ['rim', 'rimshot', 'rs', 'sidestick'] },
  { voiceId: 6, gmMidi: 41, canonical: 'lt', aliases: ['lt', 'lowtom', 'tom', 'ft'] },
  { voiceId: 7, gmMidi: 45, canonical: 'mt', aliases: ['mt', 'midtom'] },
  { voiceId: 8, gmMidi: 48, canonical: 'ht', aliases: ['ht', 'hitom', 'hightom'] },
  { voiceId: 9, gmMidi: 51, canonical: 'ride', aliases: ['ride', 'rd'] },
  { voiceId: 10, gmMidi: 49, canonical: 'crash', aliases: ['crash', 'cr', 'cym', 'cymbal'] },
  { voiceId: 11, gmMidi: 56, canonical: 'cb', aliases: ['cb', 'cowbell'] },
  { voiceId: 12, gmMidi: 75, canonical: 'tamb', aliases: ['tamb', 'tambourine', 'clav', 'clave'] },
  { voiceId: 13, gmMidi: 70, canonical: 'shaker', aliases: ['shaker', 'sh', 'maraca'] },
  { voiceId: 14, gmMidi: 62, canonical: 'perc1', aliases: ['perc1', 'perc', 'conga'] },
  { voiceId: 15, gmMidi: 63, canonical: 'perc2', aliases: ['perc2', 'bongo', 'sub', 'subboom'] },
];

const DRUM_ALIAS_MAP: ReadonlyMap<string, DrumVoiceMapping> = (() => {
  const m = new Map<string, DrumVoiceMapping>();
  for (const entry of GM_DRUM_KIT) {
    for (const alias of entry.aliases) {
      m.set(alias, entry);
    }
  }
  return m;
})();

export function resolveDrumSound(name: string): DrumVoiceMapping | null {
  const clean = name.trim().toLowerCase();
  if (!clean) return null;
  const colonIdx = clean.indexOf(':');
  const base = colonIdx >= 0 ? clean.slice(0, colonIdx) : clean;
  return DRUM_ALIAS_MAP.get(base) ?? null;
}

// ---------- Pure Character Classification Helpers (Zero Regex) ----------

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isDigitChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isAlphaChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isIdentStart(ch: string): boolean {
  return isAlphaChar(ch) || ch === '_' || ch === '$';
}

function isIdentChar(ch: string): boolean {
  return isAlphaChar(ch) || isDigitChar(ch) || ch === '_';
}

function isNoteLetter(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 71) || (c >= 97 && c <= 103);
}

function parseStrictInt(raw: string): number | null {
  if (!raw) return null;
  let i = 0;
  if (raw[0] === '-' || raw[0] === '+') {
    if (raw.length === 1) return null;
    i = 1;
  }
  for (; i < raw.length; i++) {
    if (!isDigitChar(raw[i])) return null;
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseStrictNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  let i = 0;
  if (s[0] === '-' || s[0] === '+') i = 1;
  let digits = 0;
  let dots = 0;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (isDigitChar(ch)) {
      digits += 1;
    } else if (ch === '.' && dots === 0) {
      dots += 1;
    } else {
      return null;
    }
  }
  if (digits === 0) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function isScientificPitchToken(raw: string, maxOctave = 8): boolean {
  const s = raw.trim();
  if (s.length < 2 || s.length > 4) return false;
  if (!isNoteLetter(s[0])) return false;
  let i = 1;
  if (i < s.length && (s[i] === '#' || s[i] === 'b' || s[i] === 'B')) {
    // Uppercase 'B' accidental only valid if followed by an octave digit (e.g. "EB3", "BB2")
    if (s[i] === 'B' && s.length < 3) return false;
    i += 1;
  }
  if (i >= s.length) return false;
  if (s[i] === '-') {
    i += 1;
    if (i !== s.length - 1 || !isDigitChar(s[i])) return false;
    return true;
  }
  if (i !== s.length - 1 || !isDigitChar(s[i])) return false;
  const oct = s.charCodeAt(i) - 48;
  return oct >= 0 && oct <= maxOctave;
}

function parseLeadingRootAndMode(input: string): { root: string; rest: string } | null {
  const s = input.trim();
  if (!s || !isNoteLetter(s[0])) return null;
  let end = 1;
  if (end < s.length && (s[end] === '#' || s[end] === 'b')) {
    end += 1;
  }
  const root = s.slice(0, end);
  let restStart = end;
  while (restStart < s.length && (isWhitespaceChar(s[restStart]) || s[restStart] === ':')) {
    restStart += 1;
  }
  return { root, rest: s.slice(restStart).trim() };
}

function keepAlphaLower(str: string): string {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (isAlphaChar(ch)) out += ch.toLowerCase();
  }
  return out;
}

function prefersFlats(rootName: string, modeName = 'minor'): boolean {
  const upper = rootName.toUpperCase();
  if (upper.includes('B') && upper !== 'B') return true;
  if (upper.includes('#')) return false;
  const lower = modeName.toLowerCase();
  const isMinor = lower.includes('min') || lower.includes('dor') || lower.includes('phr');
  if (isMinor) {
    return upper === 'C' || upper === 'D' || upper === 'F' || upper === 'G';
  }
  return upper === 'F';
}

function semitoneToNoteName(midi: number, useFlats = true): string {
  const clamped = Math.max(12, Math.min(108, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 1;
  const names = useFlats ? FLAT_NOTES : SHARP_NOTES;
  return `${names[pc].toUpperCase()}${octave}`;
}

export function getScaleAndChordReference(keyScale = 'C minor'): {
  root: string;
  mode: 'major' | 'minor';
  scaleNotes: string[];
  bassRoots: string[];
  diatonicChords: { symbol: string; voicing: string; functionName: string }[];
  defaultProgression: string[];
} {
  const parsed = parseLeadingRootAndMode(keyScale);
  const rawRoot = parsed ? parsed.root : 'C';
  const rawMode = (parsed?.rest || 'minor').toLowerCase();
  const isMinor =
    !rawMode.includes('maj') &&
    !rawMode.includes('ion') &&
    !rawMode.includes('lyd') &&
    !rawMode.includes('mix');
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
    const baseMidi = 48 + chordRootSemi;
    const pitches = q.ivs.map((iv) => semitoneToNoteName(baseMidi + iv, useFlats).toLowerCase());
    return {
      symbol: `${chordRootName}${q.suffix}`,
      voicing: `[${pitches.join(',')}]`,
      functionName: q.fn,
    };
  });

  return {
    root: names[rootSemi],
    mode,
    scaleNotes,
    bassRoots,
    diatonicChords,
    defaultProgression: diatonicChords.slice(0, 4).map((c) => c.symbol),
  };
}

interface ScaleSpec {
  rootSemi: number;
  intervals: number[];
  useFlats: boolean;
}

function parseScaleSpec(scaleStr?: string): ScaleSpec | undefined {
  if (!scaleStr) return undefined;
  const parsed = parseLeadingRootAndMode(scaleStr);
  if (!parsed) return undefined;
  const rootSemi = NOTE_TO_SEMITONE[parsed.root.toUpperCase()];
  if (rootSemi === undefined) return undefined;
  const modeRaw = keepAlphaLower(parsed.rest || 'minor') || 'minor';
  const intervals =
    SCALE_INTERVALS[modeRaw] || (modeRaw.includes('maj') ? SCALE_INTERVALS.major : SCALE_INTERVALS.minor);
  return {
    rootSemi,
    intervals,
    useFlats: prefersFlats(parsed.root, modeRaw),
  };
}

const ORDERED_CHORD_QUALITIES: readonly string[] = [
  'maj9', 'maj7', 'min9', 'min7', 'mMaj7', 'm7b5', 'dim7', 'dom7',
  'sus4', 'sus2', 'add9', 'madd9', 'sus', 'aug', 'dim', 'min', 'maj',
  'm11', 'm9', 'm7', 'm6', 'M7', '11', 'm', 'M', '-', '6', '7', '9', '5', '',
];

export function expandChordSymbol(token: string, defaultOctave = 3): string[] | null {
  const trimmed = token.trim();
  if (!trimmed || !isNoteLetter(trimmed[0])) return null;

  // Never misparse scientific single notes like c2, eb3, f#4, C4, G5
  const isLowerRoot = trimmed[0] >= 'a' && trimmed[0] <= 'g';
  if (isLowerRoot && isScientificPitchToken(trimmed, 8)) return null;
  if (!isLowerRoot && isScientificPitchToken(trimmed, 6)) return null;

  const slashIdx = trimmed.indexOf('/');
  const mainPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const slashBass = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : '';
  if (slashIdx >= 0) {
    if (!slashBass || !isNoteLetter(slashBass[0])) return null;
    if (slashBass.length > 2) return null;
    if (slashBass.length === 2 && slashBass[1] !== '#' && slashBass[1] !== 'b') return null;
  }

  let rootEnd = 1;
  if (rootEnd < mainPart.length && (mainPart[rootEnd] === '#' || mainPart[rootEnd] === 'b')) {
    rootEnd += 1;
  }
  const rootStr = mainPart.slice(0, rootEnd);
  const quality = mainPart.slice(rootEnd);

  if (!quality && rootStr === rootStr.toLowerCase()) {
    return null;
  }
  if (!ORDERED_CHORD_QUALITIES.includes(quality)) {
    return null;
  }

  const intervals = CHORD_INTERVALS[quality];
  if (!intervals) return null;

  const rootSemi = NOTE_TO_SEMITONE[rootStr.toUpperCase()];
  if (rootSemi === undefined) return null;

  const useFlats = prefersFlats(
    rootStr,
    quality.startsWith('m') && !quality.startsWith('maj') ? 'minor' : 'major',
  );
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

// ---------- Comment & Line Prefix Stripper (Zero Regex) ----------

function stripCommentsAndPrefixes(code: string): string {
  let noComments = '';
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
    if (ch === '\\' && (inSingle || inDouble) && i + 1 < code.length) {
      noComments += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    noComments += ch;
    i++;
  }

  // Strip optional line prefixes like `$drums:` or `d1:` outside quoted strings
  const lines = noComments.split('\n');
  const cleanedLines = lines.map((line) => {
    let p = 0;
    while (p < line.length && (line[p] === ' ' || line[p] === '\t' || line[p] === '\r')) p++;
    if (p >= line.length) return line;
    let labelEnd = p;
    if (line[p] === '$') {
      labelEnd = p + 1;
      while (labelEnd < line.length && isIdentChar(line[labelEnd])) labelEnd++;
    } else if (line[p] === 'd' && p + 1 < line.length && isDigitChar(line[p + 1])) {
      labelEnd = p + 1;
      while (labelEnd < line.length && isDigitChar(line[labelEnd])) labelEnd++;
    } else {
      return line;
    }
    let colonPos = labelEnd;
    while (colonPos < line.length && (line[colonPos] === ' ' || line[colonPos] === '\t')) colonPos++;
    if (colonPos < line.length && line[colonPos] === ':') {
      let after = colonPos + 1;
      while (after < line.length && (line[after] === ' ' || line[after] === '\t')) after++;
      return line.slice(after);
    }
    return line;
  });

  return cleanedLines.join('\n');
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

function deterministicHash(seed: number): number {
  let x = (seed | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

// ---------- Deterministic Expression Lexer & Recursive-Descent AST ----------

type ExprTokenKind = 'ident' | 'string' | 'number' | 'lparen' | 'rparen' | 'dot' | 'comma' | 'sep' | 'other';

interface ExprToken {
  kind: ExprTokenKind;
  value: string;
  start: number;
  end: number;
}

function lexExpression(src: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      tokens.push({ kind: 'sep', value: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', value: '.', start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      let out = '';
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        out += src[i];
        i++;
      }
      tokens.push({ kind: 'string', value: out, start, end: i });
      continue;
    }
    if (
      isDigitChar(ch) ||
      ((ch === '-' || ch === '+') && i + 1 < len && (isDigitChar(src[i + 1]) || src[i + 1] === '.'))
    ) {
      const start = i;
      if (ch === '-' || ch === '+') i++;
      let dotSeen = false;
      while (i < len) {
        if (isDigitChar(src[i])) {
          i++;
        } else if (src[i] === '.' && !dotSeen) {
          dotSeen = true;
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'number', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentChar(src[i])) i++;
      tokens.push({ kind: 'ident', value: src.slice(start, i), start, end: i });
      continue;
    }
    const start = i;
    i++;
    tokens.push({ kind: 'other', value: ch, start, end: i });
  }

  return tokens;
}

type ExprAst =
  | { kind: 'call'; name: string; args: ExprAst[]; rawArgs: string[] }
  | { kind: 'chain'; target: ExprAst; method: string; args: ExprAst[]; rawArgText: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'raw'; text: string };

const PATTERN_ROOT_CALLS = new Set([
  's', 'sound', 'note', 'n', 'chord',
  'stack', 'cat', 'slowcat', 'seq', 'fastcat',
  'fast', 'slow', 'rev', 'jux',
]);

class ExprParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly tokens: ExprToken[],
  ) {}

  private peek(offset = 0): ExprToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private consume(): ExprToken {
    return this.tokens[this.pos++];
  }

  private skipSeparators(): void {
    while (this.pos < this.tokens.length) {
      const t = this.tokens[this.pos];
      if (t.kind === 'sep' || t.kind === 'comma') this.pos++;
      else break;
    }
  }

  public parseProgram(): ExprAst[] {
    const exprs: ExprAst[] = [];
    while (this.pos < this.tokens.length) {
      this.skipSeparators();
      if (this.pos >= this.tokens.length) break;
      const startPos = this.pos;
      const node = this.parseExpression();
      if (node) exprs.push(node);
      if (this.pos === startPos) this.pos++;
    }
    return exprs;
  }

  private parseExpression(): ExprAst | null {
    let base = this.parsePrimary();
    if (!base) return null;

    while (this.pos < this.tokens.length) {
      const cur = this.peek();
      if (!cur) break;
      // Allow chained `.method(...)` across line breaks if dot immediately follows
      if (cur.kind === 'sep' && this.peek(1)?.kind === 'dot') {
        this.consume();
      }
      if (this.peek()?.kind !== 'dot') break;
      const nextIdent = this.peek(1);
      if (!nextIdent || nextIdent.kind !== 'ident') break;
      this.consume(); // '.'
      const methodTok = this.consume();
      if (this.peek()?.kind === 'lparen') {
        const { args, rawText } = this.parseArgList();
        base = {
          kind: 'chain',
          target: base,
          method: methodTok.value,
          args,
          rawArgText: rawText,
        };
      } else {
        base = {
          kind: 'chain',
          target: base,
          method: methodTok.value,
          args: [],
          rawArgText: '',
        };
      }
    }

    return base;
  }

  private parsePrimary(): ExprAst | null {
    const tok = this.peek();
    if (!tok) return null;

    if (tok.kind === 'string') {
      this.consume();
      return { kind: 'string', value: tok.value };
    }
    if (tok.kind === 'number') {
      this.consume();
      return { kind: 'number', value: Number(tok.value) };
    }
    if (tok.kind === 'ident' && this.peek(1)?.kind === 'lparen') {
      const nameTok = this.consume();
      const lower = nameTok.value.toLowerCase();
      if (
        lower === 's' ||
        lower === 'sound' ||
        lower === 'note' ||
        lower === 'n' ||
        lower === 'chord'
      ) {
        const { args, rawArgs } = this.parsePatternArgList();
        return { kind: 'call', name: lower, args, rawArgs };
      }
      const { args, rawArgs } = this.parseArgList();
      return { kind: 'call', name: lower, args, rawArgs };
    }
    if (tok.kind === 'ident') {
      // Check whether this is an unwrapped bare mini-notation line (e.g. "bd sd hh cp" or "c3 e3 g3 b3")
      const lineStart = tok.start;
      const next = this.peek(1);
      if (!next || next.kind === 'sep' || next.kind === 'comma' || next.kind === 'rparen' || next.kind === 'dot') {
        this.consume();
        return { kind: 'ident', name: tok.value };
      }
      // Consume raw tokens until top-level separator or `.method(` chain
      const rawEnd = this.consumeBareMiniLine();
      return { kind: 'raw', text: this.src.slice(lineStart, rawEnd).trim() };
    }
    if (tok.kind === 'lparen') {
      this.consume();
      const inner = this.parseExpression();
      if (this.peek()?.kind === 'rparen') this.consume();
      return inner;
    }
    // Raw bare mini-notation starting with `[` or `<`
    const lineStart = tok.start;
    const rawEnd = this.consumeBareMiniLine();
    return { kind: 'raw', text: this.src.slice(lineStart, rawEnd).trim() };
  }

  private consumeBareMiniLine(): number {
    let bracketDepth = 0;
    let angleDepth = 0;
    let parenDepth = 0;
    let lastEnd = this.tokens[this.pos]?.end ?? this.src.length;

    while (this.pos < this.tokens.length) {
      const t = this.tokens[this.pos];
      if (bracketDepth === 0 && angleDepth === 0 && parenDepth === 0) {
        if (t.kind === 'sep' || t.kind === 'comma' || t.kind === 'rparen') break;
        if (t.kind === 'dot' && this.peek(1)?.kind === 'ident' && this.peek(2)?.kind === 'lparen') {
          break;
        }
      }
      if (t.value === '[') bracketDepth++;
      else if (t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (t.value === '<') angleDepth++;
      else if (t.value === '>') angleDepth = Math.max(0, angleDepth - 1);
      else if (t.kind === 'lparen') parenDepth++;
      else if (t.kind === 'rparen') parenDepth = Math.max(0, parenDepth - 1);
      lastEnd = t.end;
      this.pos++;
    }
    return lastEnd;
  }

  /**
   * Parses arguments of `s(...)`, `note(...)`, `n(...)`, `chord(...)`, tolerating both quoted strings
   * (`s("bd sd")`) and unquoted mini-notation (`s([bd, sd])`), plus resilient recovery on missing `)`.
   */
  private parsePatternArgList(): { args: ExprAst[]; rawArgs: string[] } {
    const open = this.consume(); // '('
    const args: ExprAst[] = [];
    const rawArgs: string[] = [];

    if (this.peek()?.kind === 'rparen') {
      this.consume();
      return { args, rawArgs };
    }

    // Standard single string literal argument: s("bd sd") or note('c3 e3')
    if (this.peek()?.kind === 'string') {
      const strTok = this.consume();
      args.push({ kind: 'string', value: strTok.value });
      rawArgs.push(strTok.value);
      if (this.peek()?.kind === 'rparen') {
        this.consume();
        return { args, rawArgs };
      }
      // Resilience for unbalanced input like `s("bd sd", note("c3 e3"` where a second call starts after comma
      if (this.peek()?.kind === 'comma') {
        const afterComma = this.peek(1);
        if (afterComma?.kind === 'ident' && PATTERN_ROOT_CALLS.has(afterComma.value.toLowerCase())) {
          return { args, rawArgs };
        }
      }
    }

    // Fallback unquoted mini-notation inside s(...) or note(...), e.g., s([bd, sd])
    if (args.length === 0) {
      const startChar = open.end;
      let parenDepth = 1;
      let bracketDepth = 0;
      let endChar = startChar;
      while (this.pos < this.tokens.length && parenDepth > 0) {
        const t = this.tokens[this.pos];
        if (t.value === '[') bracketDepth++;
        else if (t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (t.kind === 'lparen') parenDepth++;
        else if (t.kind === 'rparen') {
          parenDepth--;
          if (parenDepth === 0) {
            endChar = t.start;
            this.pos++;
            break;
          }
        } else if (
          t.kind === 'comma' &&
          parenDepth === 1 &&
          bracketDepth === 0 &&
          this.peek(1)?.kind === 'ident' &&
          PATTERN_ROOT_CALLS.has(this.peek(1)!.value.toLowerCase())
        ) {
          endChar = t.start;
          break;
        }
        endChar = t.end;
        this.pos++;
      }
      const raw = this.src.slice(startChar, endChar).trim();
      if (raw) {
        args.push({ kind: 'raw', text: raw });
        rawArgs.push(raw);
      }
    } else {
      // Drain trailing tokens up to matching ')'
      let depth = 1;
      while (this.pos < this.tokens.length && depth > 0) {
        const t = this.tokens[this.pos++];
        if (t.kind === 'lparen') depth++;
        else if (t.kind === 'rparen') depth--;
      }
    }

    return { args, rawArgs };
  }

  private parseArgList(): { args: ExprAst[]; rawArgs: string[]; rawText: string } {
    const open = this.consume(); // '('
    const args: ExprAst[] = [];
    const rawArgs: string[] = [];
    let closeStart = this.src.length;

    while (this.pos < this.tokens.length) {
      while (this.peek()?.kind === 'sep') this.consume();
      const cur = this.peek();
      if (!cur) break;
      if (cur.kind === 'rparen') {
        closeStart = cur.start;
        this.consume();
        break;
      }
      const argStartChar = cur.start;
      const exprStartPos = this.pos;
      const expr = this.parseExpression();
      const argEndChar =
        this.pos > exprStartPos ? this.tokens[this.pos - 1].end : argStartChar;
      if (expr) {
        args.push(expr);
        rawArgs.push(this.src.slice(argStartChar, argEndChar).trim());
      } else {
        this.pos++;
      }
      while (this.peek()?.kind === 'sep') this.consume();
      if (this.peek()?.kind === 'comma') {
        this.consume();
      } else if (this.peek()?.kind === 'rparen') {
        closeStart = this.peek()!.start;
        this.consume();
        break;
      }
    }

    const rawText = this.src.slice(open.end, Math.max(open.end, closeStart)).trim();
    return { args, rawArgs, rawText };
  }
}

// ---------- Mini-Notation AST (Zero Regex) ----------

type MiniNode =
  | { kind: 'parallel'; lanes: MiniNode[] }
  | { kind: 'seq'; items: Array<{ node: MiniNode; weight: number }> }
  | { kind: 'alt'; items: MiniNode[] }
  | { kind: 'choice'; items: MiniNode[] }
  | { kind: 'fast'; child: MiniNode; mult: number }
  | { kind: 'slow'; child: MiniNode; div: number }
  | { kind: 'degrade'; child: MiniNode; prob: number }
  | { kind: 'euclid'; child: MiniNode; k: number; n: number; r: number }
  | { kind: 'rest' }
  | { kind: 'atom'; text: string };

function splitTopLevelByChar(str: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let bDepth = 0;
  let aDepth = 0;
  let pDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '[') {
      bDepth++;
      cur += ch;
    } else if (ch === ']') {
      bDepth = Math.max(0, bDepth - 1);
      cur += ch;
    } else if (ch === '<') {
      aDepth++;
      cur += ch;
    } else if (ch === '>') {
      aDepth = Math.max(0, aDepth - 1);
      cur += ch;
    } else if (ch === '(') {
      pDepth++;
      cur += ch;
    } else if (ch === ')') {
      pDepth = Math.max(0, pDepth - 1);
      cur += ch;
    } else if (ch === sep && bDepth === 0 && aDepth === 0 && pDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function tokenizeMiniWhitespace(str: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let bDepth = 0;
  let aDepth = 0;
  let pDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '[') {
      bDepth++;
      cur += ch;
    } else if (ch === ']') {
      bDepth = Math.max(0, bDepth - 1);
      cur += ch;
    } else if (ch === '<') {
      aDepth++;
      cur += ch;
    } else if (ch === '>') {
      aDepth = Math.max(0, aDepth - 1);
      cur += ch;
    } else if (ch === '(') {
      pDepth++;
      cur += ch;
    } else if (ch === ')') {
      pDepth = Math.max(0, pDepth - 1);
      cur += ch;
    } else if (isWhitespaceChar(ch) && bDepth === 0 && aDepth === 0 && pDepth === 0) {
      if (cur.trim()) {
        tokens.push(cur.trim());
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) tokens.push(cur.trim());
  return tokens;
}

/** Finds the index of the rightmost top-level occurrence of `op` outside `[...]`, `<...>`, `(...)`. */
function findLastTopLevelOp(tok: string, op: string): number {
  let bDepth = 0;
  let aDepth = 0;
  let pDepth = 0;
  let found = -1;
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i];
    if (ch === '[') bDepth++;
    else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
    else if (ch === '<') aDepth++;
    else if (ch === '>') aDepth = Math.max(0, aDepth - 1);
    else if (ch === '(') pDepth++;
    else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
    else if (ch === op && bDepth === 0 && aDepth === 0 && pDepth === 0) {
      found = i;
    }
  }
  return found;
}

function parseTrailingEuclidean(tok: string): { base: string; k: number; n: number; r: number } | null {
  if (!tok.endsWith(')')) return null;
  let depth = 0;
  let openIdx = -1;
  for (let i = tok.length - 1; i >= 0; i--) {
    const ch = tok[i];
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;
  const base = tok.slice(0, openIdx).trim();
  const argStr = tok.slice(openIdx + 1, tok.length - 1);
  const parts = argStr.split(',').map((s) => s.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  const k = parseStrictInt(parts[0]);
  const n = parseStrictInt(parts[1]);
  const r = parts.length === 3 ? parseStrictInt(parts[2]) : 0;
  if (k === null || n === null || r === null) return null;
  return { base, k, n, r };
}

function parseMiniToken(rawTok: string): { node: MiniNode; weight: number; replicate: number } {
  let tok = rawTok.trim();
  let weight = 1;
  let replicate = 1;

  // Strip trailing `!N` replication or `@W` weight
  const bangIdx = findLastTopLevelOp(tok, '!');
  if (bangIdx > 0) {
    const count = parseStrictInt(tok.slice(bangIdx + 1));
    if (count !== null && count >= 1) {
      replicate = Math.min(16, count);
      tok = tok.slice(0, bangIdx).trim();
    }
  }

  const atIdx = findLastTopLevelOp(tok, '@');
  if (atIdx > 0) {
    const w = parseStrictNumber(tok.slice(atIdx + 1));
    if (w !== null && w > 0) {
      weight = w;
      tok = tok.slice(0, atIdx).trim();
    }
  }

  return { node: parseMiniPrimary(tok), weight, replicate };
}

function parseMiniPrimary(raw: string): MiniNode {
  let tok = raw.trim();
  if (!tok) return { kind: 'rest' };

  // Split top-level `a|b|c` choice BEFORE postfix `*`/`/`/`?` so `bd*2|sd*4` -> choice(fast(2,bd), fast(4,sd))
  // while `[bd|sd]*4` keeps `|` inside brackets and parses as fast(4, choice(bd, sd)).
  const choices = splitTopLevelByChar(tok, '|');
  if (choices.length > 1) {
    return { kind: 'choice', items: choices.map((c) => parseMiniAst(c)) };
  }

  // Strip postfix `?p` probability degrade
  const qIdx = findLastTopLevelOp(tok, '?');
  if (qIdx > 0) {
    const right = tok.slice(qIdx + 1).trim();
    const prob = right === '' ? 0.5 : parseStrictNumber(right);
    if (prob !== null) {
      return {
        kind: 'degrade',
        child: parseMiniPrimary(tok.slice(0, qIdx)),
        prob: Math.max(0, Math.min(1, prob)),
      };
    }
  }

  // Strip postfix `/n` slow division (only if right side is numeric, not a chord slash like C/G)
  const slashIdx = findLastTopLevelOp(tok, '/');
  if (slashIdx > 0) {
    const divVal = parseStrictNumber(tok.slice(slashIdx + 1));
    if (divVal !== null && divVal > 0) {
      return {
        kind: 'slow',
        child: parseMiniPrimary(tok.slice(0, slashIdx)),
        div: Math.max(1, Math.min(16, Math.round(divVal))),
      };
    }
  }

  // Strip postfix `*n` fast repetition
  const starIdx = findLastTopLevelOp(tok, '*');
  if (starIdx > 0) {
    const multVal = parseStrictInt(tok.slice(starIdx + 1));
    if (multVal !== null && multVal >= 1) {
      return {
        kind: 'fast',
        child: parseMiniPrimary(tok.slice(0, starIdx)),
        mult: Math.min(32, multVal),
      };
    }
  }

  // Trailing Euclidean rhythm `base(k, n[, r])`
  const euclid = parseTrailingEuclidean(tok);
  if (euclid) {
    return {
      kind: 'euclid',
      child: parseMiniPrimary(euclid.base),
      k: euclid.k,
      n: euclid.n,
      r: euclid.r,
    };
  }

  // Bracketed sub-pattern `[...]` (tolerant of missing closing `]`)
  if (tok.startsWith('[')) {
    const inner = tok.endsWith(']') ? tok.slice(1, -1).trim() : tok.slice(1).trim();
    return parseMiniAst(inner);
  }

  // Angle-bracket cycle alternation `<...>`
  if (tok.startsWith('<')) {
    const inner = tok.endsWith('>') ? tok.slice(1, -1).trim() : tok.slice(1).trim();
    const items = tokenizeMiniWhitespace(inner).map((item) => parseMiniToken(item).node);
    if (items.length === 0) return { kind: 'rest' };
    return { kind: 'alt', items };
  }

  if (tok === '~' || tok === '.' || tok === 'rest' || tok === '_') {
    return { kind: 'rest' };
  }

  return { kind: 'atom', text: tok };
}

function parseMiniAst(str: string): MiniNode {
  const trimmed = str.trim();
  if (!trimmed) return { kind: 'rest' };

  const parallelLanes = splitTopLevelByChar(trimmed, ',');
  if (parallelLanes.length > 1) {
    return { kind: 'parallel', lanes: parallelLanes.map((l) => parseMiniAst(l)) };
  }

  // Split top-level `|` choice before whitespace so `bd sd | cp hh` chooses between full sequences
  const choiceBranches = splitTopLevelByChar(trimmed, '|');
  if (choiceBranches.length > 1) {
    return { kind: 'choice', items: choiceBranches.map((c) => parseMiniAst(c)) };
  }

  const rawTokens = tokenizeMiniWhitespace(trimmed);
  if (rawTokens.length === 0) return { kind: 'rest' };

  const items: Array<{ node: MiniNode; weight: number }> = [];
  for (const rt of rawTokens) {
    const parsed = parseMiniToken(rt);
    for (let r = 0; r < parsed.replicate; r++) {
      items.push({ node: parsed.node, weight: parsed.weight });
    }
  }
  if (items.length === 1 && items[0].weight === 1) {
    return items[0].node;
  }
  return { kind: 'seq', items };
}

function computeMiniPeriod(node: MiniNode): number {
  switch (node.kind) {
    case 'rest':
    case 'atom':
      return 1;
    case 'parallel':
      return node.lanes.reduce((acc, l) => lcm(acc, computeMiniPeriod(l)), 1);
    case 'seq':
      return node.items.reduce((acc, it) => lcm(acc, computeMiniPeriod(it.node)), 1);
    case 'alt': {
      const len = Math.max(1, node.items.length);
      let period = len;
      for (const it of node.items) {
        const sub = computeMiniPeriod(it);
        if (sub > 1) period = lcm(period, Math.min(16, len * sub));
      }
      return period;
    }
    case 'choice':
      return node.items.reduce((acc, it) => lcm(acc, computeMiniPeriod(it)), Math.max(1, node.items.length));
    case 'fast':
      return computeMiniPeriod(node.child);
    case 'slow':
      return lcm(Math.max(1, node.div), computeMiniPeriod(node.child));
    case 'degrade':
      return lcm(4, computeMiniPeriod(node.child));
    case 'euclid':
      return computeMiniPeriod(node.child);
  }
}

function evalMiniNode(
  node: MiniNode,
  startTime: number,
  endTime: number,
  defaultType: 'sound' | 'note',
  scaleSpec: ScaleSpec | undefined,
  cycleIndex: number,
  slotSeed: number,
  out: StrudelEvent[],
  occurrenceIndex = 0,
): void {
  if (out.length >= 256 || endTime <= startTime) return;

  switch (node.kind) {
    case 'rest':
      return;

    case 'parallel':
      for (let i = 0; i < node.lanes.length; i++) {
        evalMiniNode(
          node.lanes[i],
          startTime,
          endTime,
          defaultType,
          scaleSpec,
          cycleIndex,
          slotSeed * 31 + i + 1,
          out,
          occurrenceIndex + i,
        );
      }
      return;

    case 'seq': {
      const totalWeight = node.items.reduce((s, it) => s + it.weight, 0);
      if (totalWeight <= 0) return;
      const totalDur = endTime - startTime;
      let cursor = startTime;
      for (let i = 0; i < node.items.length; i++) {
        const it = node.items[i];
        const dur = (it.weight / totalWeight) * totalDur;
        evalMiniNode(
          it.node,
          cursor,
          cursor + dur,
          defaultType,
          scaleSpec,
          cycleIndex,
          slotSeed * 37 + i + 1,
          out,
          occurrenceIndex * Math.max(1, node.items.length) + i,
        );
        cursor += dur;
      }
      return;
    }

    case 'alt': {
      if (node.items.length === 0) return;
      const chosenIdx = ((cycleIndex % node.items.length) + node.items.length) % node.items.length;
      const nextCycle = Math.floor(cycleIndex / node.items.length);
      evalMiniNode(
        node.items[chosenIdx],
        startTime,
        endTime,
        defaultType,
        scaleSpec,
        nextCycle,
        slotSeed * 41 + chosenIdx + 1,
        out,
        occurrenceIndex,
      );
      return;
    }

    case 'choice': {
      if (node.items.length === 0) return;
      const n = node.items.length;
      const chosenIdx = (((cycleIndex + occurrenceIndex) % n) + n) % n;
      evalMiniNode(
        node.items[chosenIdx],
        startTime,
        endTime,
        defaultType,
        scaleSpec,
        cycleIndex,
        slotSeed * 43 + chosenIdx + 1,
        out,
        occurrenceIndex,
      );
      return;
    }

    case 'fast': {
      const mult = Math.max(1, Math.min(32, node.mult));
      const subDur = (endTime - startTime) / mult;
      for (let r = 0; r < mult; r++) {
        evalMiniNode(
          node.child,
          startTime + r * subDur,
          startTime + (r + 1) * subDur,
          defaultType,
          scaleSpec,
          cycleIndex,
          slotSeed * 53 + r + 1,
          out,
          occurrenceIndex * mult + r,
        );
      }
      return;
    }

    case 'slow': {
      const div = Math.max(1, node.div);
      if (div > 1 && ((cycleIndex % div) + div) % div !== 0) return;
      evalMiniNode(
        node.child,
        startTime,
        endTime,
        defaultType,
        scaleSpec,
        Math.floor(cycleIndex / div),
        slotSeed * 59 + 1,
        out,
        occurrenceIndex,
      );
      return;
    }

    case 'degrade': {
      if (node.prob >= 1) return;
      if (node.prob > 0) {
        const seed =
          ((cycleIndex + 1) * 104729) ^
          ((slotSeed + 1) * 7919) ^
          Math.round(startTime * 10000);
        if (deterministicHash(seed) < node.prob) return;
      }
      evalMiniNode(node.child, startTime, endTime, defaultType, scaleSpec, cycleIndex, slotSeed, out, occurrenceIndex);
      return;
    }

    case 'euclid': {
      if (node.n <= 0) {
        evalMiniNode(node.child, startTime, endTime, defaultType, scaleSpec, cycleIndex, slotSeed, out, occurrenceIndex);
        return;
      }
      const n = Math.min(64, node.n);
      if (node.k <= 0) return;
      const stepDur = (endTime - startTime) / n;
      let hitCount = 0;
      for (let i = 0; i < n; i++) {
        const idx = (((i - node.r) % n) + n) % n;
        if ((idx * node.k) % n < node.k) {
          evalMiniNode(
            node.child,
            startTime + i * stepDur,
            startTime + (i + 1) * stepDur,
            defaultType,
            scaleSpec,
            cycleIndex,
            slotSeed * 61 + i + 1,
            out,
            occurrenceIndex * Math.max(1, node.k) + hitCount,
          );
          hitCount += 1;
        }
      }
      return;
    }

    case 'atom': {
      const content = node.text.trim();
      if (!content) return;

      if (isScientificPitchToken(content, 8)) {
        out.push({
          time: startTime,
          duration: endTime - startTime,
          type: 'note',
          value: content.toUpperCase(),
        });
        return;
      }

      const chordNotes = defaultType === 'note' ? expandChordSymbol(content, 3) : null;
      if (chordNotes && chordNotes.length > 0) {
        for (const chordPitch of chordNotes) {
          out.push({
            time: startTime,
            duration: endTime - startTime,
            type: 'note',
            value: chordPitch,
          });
        }
        return;
      }

      if (defaultType === 'note') {
        const deg = parseStrictInt(content);
        if (deg !== null) {
          const spec = scaleSpec ?? { rootSemi: 0, intervals: SCALE_INTERVALS.minor, useFlats: true };
          const len = spec.intervals.length;
          const octShift = Math.floor(deg / len);
          const idx = ((deg % len) + len) % len;
          const midi = 60 + spec.rootSemi + octShift * 12 + spec.intervals[idx];
          out.push({
            time: startTime,
            duration: endTime - startTime,
            type: 'note',
            value: semitoneToNoteName(midi, spec.useFlats),
          });
          return;
        }
      }

      const colonIdx = content.indexOf(':');
      const cleanSound = (colonIdx >= 0 ? content.slice(0, colonIdx) : content).toLowerCase();
      const drum = defaultType === 'sound' ? resolveDrumSound(cleanSound) : null;
      out.push({
        time: startTime,
        duration: endTime - startTime,
        type: defaultType,
        value: cleanSound,
        ...(drum ? { drumVoiceId: drum.voiceId, gmMidi: drum.gmMidi } : {}),
      });
    }
  }
}

// ---------- AST Lowering Into Executable Layer Plans ----------

interface CatSlot {
  index: number;
  length: number;
}

interface JuxTransform {
  kind: 'rev' | 'fast' | 'slow';
  factor: number;
}

interface LayerPlan {
  voiceId: number;
  patternType: 'sound' | 'note';
  miniAst: MiniNode;
  miniPeriod: number;
  synthSound?: string;
  scaleSpec?: ScaleSpec;
  subRateModifier: number; // fast/slow ONLY (decoupled from .speed!)
  speed?: number; // Sample/playback speed; negative sets reversed playback flag
  gain?: number;
  lpf?: number;
  hpf?: number;
  pan?: number;
  room?: number;
  delay?: number;
  degradeProb?: number;
  jux?: JuxTransform;
  subReversed: boolean; // Sequence reversal via .rev()
  catSlots: CatSlot[]; // Multiplicative nested cat() slots (outermost -> innermost)
  seqStart: number; // Sub-cycle time window start from seq(...)
  seqEnd: number; // Sub-cycle time window end from seq(...)
  acid?: boolean;
  slide?: boolean;
  accent?: boolean;
  euclidMute?: { k: number; n: number };
  amalgam?: number;
  timeBend?: number;
  vintage?: number;
  hyper?: number;
  fxPlugin?: 'shift' | 'glitch' | 'modal' | 'swarm';
  fxAmount?: number;
}

interface ModifierContext {
  rateModifier: number;
  speed?: number;
  gain?: number;
  lpf?: number;
  hpf?: number;
  pan?: number;
  room?: number;
  delay?: number;
  scaleStr?: string;
  synthSound?: string;
  degradeProb?: number;
  jux?: JuxTransform;
  reversed: boolean;
  catSlots: CatSlot[];
  seqStart: number;
  seqEnd: number;
  acid?: boolean;
  slide?: boolean;
  accent?: boolean;
  euclidMute?: { k: number; n: number };
  amalgam?: number;
  timeBend?: number;
  vintage?: number;
  hyper?: number;
  fxPlugin?: 'shift' | 'glitch' | 'modal' | 'swarm';
  fxAmount?: number;
}

function defaultModifierContext(): ModifierContext {
  return {
    rateModifier: 1.0,
    reversed: false,
    catSlots: [],
    seqStart: 0,
    seqEnd: 1,
  };
}

function extractNumberArg(arg: ExprAst | undefined): number | null {
  if (!arg) return null;
  if (arg.kind === 'number') return Number.isFinite(arg.value) ? arg.value : null;
  if (arg.kind === 'raw') return parseStrictNumber(arg.text);
  return null;
}

function extractStringArg(arg: ExprAst | undefined): string | null {
  if (!arg) return null;
  if (arg.kind === 'string') return arg.value;
  if (arg.kind === 'raw') return arg.text;
  if (arg.kind === 'ident') return arg.name;
  return null;
}

function parseJuxTransformAst(args: ExprAst[], rawArgText: string): JuxTransform {
  const first = args[0];
  if (first?.kind === 'call') {
    if (first.name === 'slow') {
      const f = extractNumberArg(first.args[0]);
      return { kind: 'slow', factor: f !== null && f > 0 ? Math.min(16, Math.max(1, Math.round(f))) : 2 };
    }
    if (first.name === 'fast') {
      const f = extractNumberArg(first.args[0]);
      return { kind: 'fast', factor: f !== null && f > 0 ? Math.min(8, Math.max(1, Math.round(f))) : 2 };
    }
    if (first.name === 'rev') return { kind: 'rev', factor: 1 };
  }
  if (first?.kind === 'chain') {
    const m = first.method.toLowerCase();
    if (m === 'slow') {
      const f = extractNumberArg(first.args[0]);
      return { kind: 'slow', factor: f !== null && f > 0 ? Math.min(16, Math.max(1, Math.round(f))) : 2 };
    }
    if (m === 'fast') {
      const f = extractNumberArg(first.args[0]);
      return { kind: 'fast', factor: f !== null && f > 0 ? Math.min(8, Math.max(1, Math.round(f))) : 2 };
    }
    if (m === 'rev') return { kind: 'rev', factor: 1 };
  }
  const clean = rawArgText.trim().toLowerCase();
  if (clean.includes('slow')) {
    const open = clean.indexOf('(');
    const close = clean.indexOf(')', open + 1);
    const num = open >= 0 && close > open ? parseStrictNumber(clean.slice(open + 1, close)) : null;
    return { kind: 'slow', factor: num !== null && num > 0 ? Math.min(16, Math.max(1, Math.round(num))) : 2 };
  }
  if (clean.includes('fast')) {
    const open = clean.indexOf('(');
    const close = clean.indexOf(')', open + 1);
    const num = open >= 0 && close > open ? parseStrictNumber(clean.slice(open + 1, close)) : null;
    return { kind: 'fast', factor: num !== null && num > 0 ? Math.min(8, Math.max(1, Math.round(num))) : 2 };
  }
  return { kind: 'rev', factor: 1 };
}

function applyModifier(
  ctx: ModifierContext,
  method: string,
  args: ExprAst[],
  rawArgText: string,
): ModifierContext {
  const next: ModifierContext = { ...ctx, catSlots: [...ctx.catSlots] };
  const m = method.toLowerCase();
  const num = extractNumberArg(args[0]);
  const str = extractStringArg(args[0]);

  if (m === 'fast') {
    const val = num !== null && num > 0 ? num : 1.0;
    next.rateModifier *= val;
  } else if (m === 'slow') {
    const val = num !== null && num > 0 ? num : 1.0;
    next.rateModifier /= val;
  } else if (m === 'speed') {
    // Decoupled from subRateModifier: accepts negative values for reverse playback; outer wins consistently
    if (next.speed === undefined && num !== null && Number.isFinite(num) && num !== 0) {
      next.speed = num;
    }
  } else if (m === 'gain' && next.gain === undefined && num !== null) {
    next.gain = num;
  } else if (m === 'lpf' && next.lpf === undefined && num !== null) {
    next.lpf = num;
  } else if (m === 'hpf' && next.hpf === undefined && num !== null) {
    next.hpf = num;
  } else if (m === 'pan' && next.pan === undefined && num !== null) {
    next.pan = num;
  } else if (m === 'room' && next.room === undefined && num !== null) {
    next.room = num;
  } else if (m === 'delay' && next.delay === undefined && num !== null) {
    next.delay = num;
  } else if (m === 'scale' && next.scaleStr === undefined && str !== null) {
    next.scaleStr = str;
  } else if (m === 's' || m === 'sound') {
    if (next.synthSound === undefined && str !== null) next.synthSound = str.trim().toLowerCase();
  } else if (m === 'rev') {
    next.reversed = !next.reversed;
  } else if (m === 'degrade') {
    if (next.degradeProb === undefined) next.degradeProb = 0.5;
  } else if (m === 'degradeby') {
    if (next.degradeProb === undefined) {
      next.degradeProb = num !== null ? Math.max(0, Math.min(1, num)) : 0.5;
    }
  } else if (m === 'jux') {
    if (next.jux === undefined) next.jux = parseJuxTransformAst(args, rawArgText);
  } else if (m === 'acid') {
    next.acid = true;
    if (next.synthSound === undefined) next.synthSound = 'acid';
    if (next.lpf === undefined && num !== null) next.lpf = Math.max(120, Math.min(18000, num));
  } else if (m === 'slide') {
    next.slide = num === null ? true : num > 0;
  } else if (m === 'accent') {
    next.accent = num === null ? true : num > 0;
    if (next.gain === undefined) next.gain = num !== null && num > 0 ? Math.min(1.8, 1 + num * 0.4) : 1.25;
  } else if (m === 'euclidmute') {
    const k = Math.max(0, Math.round(extractNumberArg(args[0]) ?? 1));
    const n = Math.max(1, Math.min(64, Math.round(extractNumberArg(args[1]) ?? 16)));
    next.euclidMute = { k: Math.min(k, n), n };
  } else if (m === 'amalgam') {
    next.amalgam = num !== null ? Math.max(0, Math.min(1, num)) : 0.5;
  } else if (m === 'timebend') {
    next.timeBend = num !== null ? Math.max(-0.5, Math.min(0.5, num)) : 0.15;
  } else if (m === 'vintage') {
    next.vintage = num !== null ? Math.max(0, Math.min(1, num)) : 0.65;
  } else if (m === 'hyper') {
    next.hyper = num !== null ? Math.max(0, Math.min(1, num)) : 0.5;
  } else if (m === 'shift' || m === 'glitch' || m === 'modal' || m === 'swarm') {
    next.fxPlugin = m;
    next.fxAmount = num !== null ? num : 0.5;
    if (m === 'swarm' && next.synthSound === undefined) next.synthSound = 'swarm';
  }
  return next;
}

function collectTargetModifiers(target: ExprAst, ctx: ModifierContext): ModifierContext {
  if (target.kind === 'chain') {
    const nextCtx = applyModifier(ctx, target.method, target.args, target.rawArgText);
    return collectTargetModifiers(target.target, nextCtx);
  }
  if (target.kind === 'call') {
    const n = target.name.toLowerCase();
    if (n === 's' || n === 'sound') {
      const s = extractStringArg(target.args[0]);
      if (s !== null && ctx.synthSound === undefined) {
        return { ...ctx, synthSound: s.trim().toLowerCase() };
      }
      return ctx;
    }
    if (n === 'rev' && target.args.length >= 1) {
      return collectTargetModifiers(target.args[0], { ...ctx, reversed: !ctx.reversed });
    }
    if ((n === 'fast' || n === 'slow') && target.args.length >= 2) {
      const nextCtx = applyModifier(ctx, n, [target.args[0]], target.rawArgs[0] ?? '');
      return collectTargetModifiers(target.args[1], nextCtx);
    }
    if (n === 'jux' && target.args.length >= 2) {
      const nextCtx = applyModifier(ctx, 'jux', [target.args[0]], target.rawArgs[0] ?? '');
      return collectTargetModifiers(target.args[1], nextCtx);
    }
  }
  return ctx;
}

function hasAnyScientificPitch(text: string): boolean {
  let cur = '';
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : ' ';
    const isDelim =
      isWhitespaceChar(ch) ||
      ch === '[' ||
      ch === ']' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')' ||
      ch === ',';
    if (isDelim) {
      if (cur && isScientificPitchToken(cur, 8)) return true;
      cur = '';
    } else {
      cur += ch;
    }
  }
  return false;
}

function lowerAst(node: ExprAst, ctx: ModifierContext, outPlans: LayerPlan[]): void {
  if (node.kind === 'chain') {
    const m = node.method.toLowerCase();
    // Handle `.note("...")` / `.n("...")` / `.chord("...")` chained on top of `s("sawtooth")...`
    if (m === 'note' || m === 'n' || m === 'chord') {
      const content = extractStringArg(node.args[0]) ?? node.rawArgText;
      const mergedCtx = collectTargetModifiers(node.target, ctx);
      pushLeafPlan('note', content, mergedCtx, outPlans);
      return;
    }
    const nextCtx = applyModifier(ctx, node.method, node.args, node.rawArgText);
    lowerAst(node.target, nextCtx, outPlans);
    return;
  }

  if (node.kind === 'call') {
    if (node.name === 'stack') {
      for (const arg of node.args) {
        lowerAst(arg, ctx, outPlans);
      }
      return;
    }

    if (node.name === 'cat' || node.name === 'slowcat') {
      const len = node.args.length;
      if (len === 0) return;
      for (let idx = 0; idx < len; idx++) {
        // Outer slots come first so nested `cat(a, cat(b, c))` composes multiplicatively!
        const nextCtx: ModifierContext = {
          ...ctx,
          catSlots: [...ctx.catSlots, { index: idx, length: len }],
        };
        lowerAst(node.args[idx], nextCtx, outPlans);
      }
      return;
    }

    if (node.name === 'seq' || node.name === 'fastcat') {
      const len = node.args.length;
      if (len === 0) return;
      const span = ctx.seqEnd - ctx.seqStart;
      for (let idx = 0; idx < len; idx++) {
        const subStart = ctx.seqStart + (idx / len) * span;
        const subEnd = ctx.seqStart + ((idx + 1) / len) * span;
        lowerAst(node.args[idx], { ...ctx, seqStart: subStart, seqEnd: subEnd }, outPlans);
      }
      return;
    }

    if (node.name === 'rev' && node.args.length >= 1) {
      lowerAst(node.args[0], { ...ctx, reversed: !ctx.reversed }, outPlans);
      return;
    }

    if ((node.name === 'fast' || node.name === 'slow') && node.args.length >= 2) {
      const nextCtx = applyModifier(ctx, node.name, [node.args[0]], node.rawArgs[0] ?? '');
      for (let i = 1; i < node.args.length; i++) {
        lowerAst(node.args[i], nextCtx, outPlans);
      }
      return;
    }

    if (node.name === 'jux' && node.args.length >= 2) {
      const nextCtx = applyModifier(ctx, 'jux', [node.args[0]], node.rawArgs[0] ?? '');
      for (let i = 1; i < node.args.length; i++) {
        lowerAst(node.args[i], nextCtx, outPlans);
      }
      return;
    }

    if (node.name === 'note' || node.name === 'n' || node.name === 'chord') {
      const content = extractStringArg(node.args[0]) ?? node.rawArgs[0] ?? '';
      pushLeafPlan('note', content, ctx, outPlans);
      return;
    }

    if (node.name === 's' || node.name === 'sound') {
      const content = extractStringArg(node.args[0]) ?? node.rawArgs[0] ?? '';
      pushLeafPlan('sound', content, ctx, outPlans);
      return;
    }
  }

  if (node.kind === 'raw' || node.kind === 'string' || node.kind === 'ident') {
    const text =
      node.kind === 'raw' ? node.text : node.kind === 'string' ? node.value : node.name;
    const scaleSpec = parseScaleSpec(ctx.scaleStr);
    const patternType: 'sound' | 'note' =
      scaleSpec || hasAnyScientificPitch(text) ? 'note' : 'sound';
    pushLeafPlan(patternType, text, ctx, outPlans);
  }
}

function pushLeafPlan(
  patternType: 'sound' | 'note',
  content: string,
  ctx: ModifierContext,
  outPlans: LayerPlan[],
): void {
  const trimmed = content.trim();
  if (!trimmed) return;
  const miniAst = parseMiniAst(trimmed);
  const miniPeriod = computeMiniPeriod(miniAst);
  const scaleSpec = parseScaleSpec(ctx.scaleStr);
  const subRateModifier = Math.min(16, Math.max(0.125, ctx.rateModifier));

  outPlans.push({
    voiceId: outPlans.length,
    patternType,
    miniAst,
    miniPeriod,
    synthSound: ctx.synthSound,
    scaleSpec,
    subRateModifier,
    speed: ctx.speed,
    gain: ctx.gain,
    lpf: ctx.lpf,
    hpf: ctx.hpf,
    pan: ctx.pan,
    room: ctx.room,
    delay: ctx.delay,
    degradeProb: ctx.degradeProb,
    jux: ctx.jux,
    subReversed: ctx.reversed,
    catSlots: ctx.catSlots,
    seqStart: ctx.seqStart,
    seqEnd: ctx.seqEnd,
    ...(ctx.acid ? { acid: true } : {}),
    ...(ctx.slide ? { slide: true } : {}),
    ...(ctx.accent ? { accent: true } : {}),
    ...(ctx.euclidMute ? { euclidMute: ctx.euclidMute } : {}),
    ...(ctx.amalgam !== undefined ? { amalgam: ctx.amalgam } : {}),
    ...(ctx.timeBend !== undefined ? { timeBend: ctx.timeBend } : {}),
    ...(ctx.vintage !== undefined ? { vintage: ctx.vintage } : {}),
    ...(ctx.hyper !== undefined ? { hyper: ctx.hyper } : {}),
    ...(ctx.fxPlugin ? { fxPlugin: ctx.fxPlugin } : {}),
    ...(ctx.fxAmount !== undefined ? { fxAmount: ctx.fxAmount } : {}),
  });
}

function resolveCatCycle(cycle: number, catSlots: readonly CatSlot[]): number | null {
  let c = cycle;
  for (let i = 0; i < catSlots.length; i++) {
    const slot = catSlots[i];
    if (c % slot.length !== slot.index) return null;
    c = Math.floor(c / slot.length);
  }
  return c;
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
  const tokens = lexExpression(cleanedCode);
  const parser = new ExprParser(cleanedCode, tokens);
  const astRoots = parser.parseProgram();

  const plans: LayerPlan[] = [];
  for (const root of astRoots) {
    lowerAst(root, defaultModifierContext(), plans);
  }

  const hasCat = plans.some((p) => p.catSlots.length > 0);
  const hasJux = plans.some((p) => p.jux !== undefined);
  const isMultiLayer = hasCat || plans.length > 1;

  let overallRateModifier = 1.0;
  let anyReversed = false;
  let totalCycles = 1;

  for (const plan of plans) {
    overallRateModifier = Math.min(16, Math.max(0.125, overallRateModifier * plan.subRateModifier));
    if (plan.subReversed || (plan.speed !== undefined && plan.speed < 0)) {
      anyReversed = true;
    }

    let catProduct = 1;
    for (const slot of plan.catSlots) {
      catProduct = Math.min(16, catProduct * slot.length);
    }
    totalCycles = lcm(totalCycles, Math.min(16, catProduct * plan.miniPeriod));

    if (isMultiLayer && plan.subRateModifier < 1.0) {
      const slowSpan = Math.max(1, Math.min(16, Math.round(1 / plan.subRateModifier)));
      totalCycles = lcm(totalCycles, Math.min(16, catProduct * slowSpan));
    }
    if (plan.jux?.kind === 'slow' && plan.jux.factor > 1) {
      totalCycles = lcm(totalCycles, Math.min(16, catProduct * plan.jux.factor));
    }
  }

  const cycles: StrudelEvent[][] = [];

  for (let c = 0; c < totalCycles; c++) {
    const cycleEvents: StrudelEvent[] = [];

    for (const plan of plans) {
      const localCycle = resolveCatCycle(c, plan.catSlots);
      if (localCycle === null) continue;

      const emitLayerChannel = (
        voiceId: number,
        reverseOverride: boolean,
        panOverride: number | undefined,
        channelRateScale: number,
      ) => {
        // Determine effective rate for this channel relative to the cycle clock
        const effectiveRate = isMultiLayer
          ? plan.subRateModifier * channelRateScale
          : channelRateScale;
        const speedReversed = plan.speed !== undefined && plan.speed < 0;
        const winStart = plan.seqStart;
        const winSpan = Math.max(0, plan.seqEnd - plan.seqStart);
        let evCounter = 0;

        const pushProcessed = (ev: StrudelEvent, normTime: number, normDur: number) => {
          if (cycleEvents.length >= 256) return;
          evCounter += 1;
          if (plan.degradeProb !== undefined && plan.degradeProb > 0) {
            const roll = deterministicHash((voiceId + 1) * 7919 + c * 104729 + evCounter * 31);
            if (roll < plan.degradeProb) return;
          }
          if (plan.euclidMute && plan.euclidMute.k > 0) {
            const { k, n } = plan.euclidMute;
            const slotIdx = Math.floor(Math.max(0, Math.min(0.999999, normTime)) * n);
            if ((slotIdx * k) % n < k) return;
          }
          let warpedTime = normTime;
          if (plan.timeBend && Math.abs(plan.timeBend) > 1e-4) {
            const u = Math.max(0, Math.min(1, normTime));
            warpedTime = Math.max(0, Math.min(0.999, u + plan.timeBend * Math.sin(u * Math.PI * 2) * 0.25));
          }
          const tInCycle = reverseOverride ? Math.max(0, 1 - warpedTime - normDur) : warpedTime;
          const finalTime = winStart + tInCycle * winSpan;
          const finalDur = normDur * winSpan;
          const finalPan = panOverride !== undefined ? panOverride : plan.pan;
          const amalgamGain =
            plan.amalgam !== undefined && plan.amalgam > 0
              ? 1 - plan.amalgam * 0.35 * ((evCounter + c) % 2)
              : 1;
          const baseGain =
            plan.gain !== undefined
              ? ev.gain !== undefined
                ? ev.gain * plan.gain
                : plan.gain
              : ev.gain;
          const finalGain =
            baseGain !== undefined
              ? baseGain * amalgamGain
              : amalgamGain !== 1
                ? amalgamGain
                : undefined;
          cycleEvents.push({
            ...ev,
            voiceId,
            time: finalTime,
            duration: finalDur,
            cycle: c,
            ...(plan.synthSound ? { synthSound: plan.synthSound } : {}),
            ...(finalGain !== undefined ? { gain: finalGain } : {}),
            ...(plan.lpf !== undefined ? { lpf: plan.lpf } : {}),
            ...(plan.hpf !== undefined ? { hpf: plan.hpf } : {}),
            ...(finalPan !== undefined ? { pan: finalPan } : {}),
            ...(plan.room !== undefined ? { room: plan.room } : {}),
            ...(plan.delay !== undefined ? { delay: plan.delay } : {}),
            ...(plan.speed !== undefined ? { speed: plan.speed } : {}),
            ...(speedReversed ? { reversed: true } : {}),
            ...(plan.acid ? { acid: true } : {}),
            ...(plan.slide ? { slide: true } : {}),
            ...(plan.accent ? { accent: true } : {}),
            ...(plan.vintage !== undefined ? { vintage: plan.vintage } : {}),
            ...(plan.hyper !== undefined ? { hyper: plan.hyper } : {}),
            ...(plan.fxPlugin ? { fxPlugin: plan.fxPlugin } : {}),
            ...(plan.fxAmount !== undefined ? { fxAmount: plan.fxAmount } : {}),
          });
        };

        if (effectiveRate < 0.999) {
          // Slowed layer (`slow(k)` inside `stack()` or `jux(slow(k))`): stretch 1 source cycle across `slowSpan` cycles
          const slowSpan = Math.max(2, Math.min(16, Math.round(1 / effectiveRate)));
          const srcCycle = Math.floor(localCycle / slowSpan);
          const subIdx = localCycle % slowSpan;
          const sliceStart = subIdx / slowSpan;
          const sliceEnd = (subIdx + 1) / slowSpan;
          const rawEvents: StrudelEvent[] = [];
          evalMiniNode(plan.miniAst, 0, 1, plan.patternType, plan.scaleSpec, srcCycle, voiceId + 1, rawEvents);
          for (const ev of rawEvents) {
            if (ev.time + 1e-9 >= sliceStart && ev.time + 1e-9 < sliceEnd) {
              const stretchedTime = Math.max(0, (ev.time - sliceStart) * slowSpan);
              const stretchedDur = Math.min(1 - stretchedTime, ev.duration * slowSpan);
              pushProcessed(ev, stretchedTime, Math.max(1e-4, stretchedDur));
            }
          }
          return;
        }

        const reps = effectiveRate > 1.001 ? Math.min(8, Math.max(1, Math.round(effectiveRate))) : 1;
        for (let rep = 0; rep < reps; rep++) {
          const effCycle = localCycle * reps + rep;
          const sliceStart = rep / reps;
          const sliceEnd = (rep + 1) / reps;
          const rawEvents: StrudelEvent[] = [];
          evalMiniNode(
            plan.miniAst,
            sliceStart,
            sliceEnd,
            plan.patternType,
            plan.scaleSpec,
            effCycle,
            (voiceId + 1) * 13 + rep,
            rawEvents,
          );
          for (const ev of rawEvents) {
            pushProcessed(ev, ev.time, ev.duration);
          }
        }
      };

      if (plan.jux) {
        // Left channel (-0.6): original layer
        emitLayerChannel(plan.voiceId * 2, plan.subReversed, -0.6, 1.0);
        // Right channel (+0.6): transformed layer (rev, fast(k), or slow(k))
        const rightRev = plan.jux.kind === 'rev' ? !plan.subReversed : plan.subReversed;
        const rightRate =
          plan.jux.kind === 'fast'
            ? plan.jux.factor
            : plan.jux.kind === 'slow'
              ? 1 / plan.jux.factor
              : 1.0;
        emitLayerChannel(plan.voiceId * 2 + 1, rightRev, 0.6, rightRate);
      } else {
        emitLayerChannel(plan.voiceId, plan.subReversed, plan.pan, 1.0);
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

  void hasJux;
  return { ...result };
}

export function validateStrudelPattern(code: string): StrudelValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!code || !code.trim()) {
    errors.push('Pattern code is empty.');
    return {
      valid: false,
      errors,
      warnings,
      pattern: {
        events: [],
        cycles: [[]],
        cycleCount: 1,
        effectiveBarRate: 1.0,
        isValid: false,
        errors,
        rawCode: code || '',
      },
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
    if (ch === '\\' && (inSingle || inDouble) && i + 1 < cleaned.length) {
      i++;
      continue;
    }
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
