/**
 * Structured zero-regex CSS color parser for WebGPU & WebGL2 waveform/canvas renderers.
 * Supports 3/4/6/8-digit hex, functional RGB/alpha syntax, single- and two-color `color-mix(...)`,
 * CSS named keywords, `transparent`, and live `var(--token)` resolution.
 */

export type RgbaTuple = [number, number, number, number];

export const NAMED_CSS_RGB: Readonly<Record<string, readonly [number, number, number]>> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  darkslategray: [47, 79, 79],
  dimgray: [105, 105, 105],
  gray: [128, 128, 128],
  darkgray: [169, 169, 169],
  lightgray: [211, 211, 211],
  lime: [0, 255, 0],
  deepskyblue: [0, 191, 255],
  mediumspringgreen: [0, 250, 154],
  springgreen: [0, 255, 127],
  orange: [255, 165, 0],
  orangered: [255, 69, 0],
  deeppink: [255, 20, 147],
  mediumorchid: [186, 85, 211],
  crimson: [220, 20, 60],
  gold: [255, 215, 0],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
  yellow: [255, 255, 0],
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function parseHexByte(s: string, offset: number): number {
  const hi = s.charCodeAt(offset);
  const lo = s.charCodeAt(offset + 1);
  if (!isHexDigit(hi) || !isHexDigit(lo)) return Number.NaN;
  return parseInt(s.slice(offset, offset + 2), 16);
}

function parseHexNibble(s: string, offset: number): number {
  const code = s.charCodeAt(offset);
  if (!isHexDigit(code)) return Number.NaN;
  const v = parseInt(s[offset], 16);
  return (v << 4) | v;
}

function parseHexColor(trimmed: string): RgbaTuple | null {
  if (!trimmed.startsWith('#')) return null;
  const hex = trimmed.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    const r = parseHexNibble(hex, 0);
    const g = parseHexNibble(hex, 1);
    const b = parseHexNibble(hex, 2);
    const a = hex.length === 4 ? parseHexNibble(hex, 3) : 255;
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) return null;
    return [r / 255, g / 255, b / 255, a / 255];
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseHexByte(hex, 0);
    const g = parseHexByte(hex, 2);
    const b = parseHexByte(hex, 4);
    const a = hex.length === 8 ? parseHexByte(hex, 6) : 255;
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) return null;
    return [r / 255, g / 255, b / 255, a / 255];
  }
  return null;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === delimiter && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function splitTopLevelWhitespace(input: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let tokenStart = -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const isSpace = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
    if (ch === '(') {
      if (tokenStart < 0) tokenStart = i;
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (isSpace && depth === 0) {
      if (tokenStart >= 0) {
        tokens.push(input.slice(tokenStart, i));
        tokenStart = -1;
      }
    } else if (tokenStart < 0) {
      tokenStart = i;
    }
  }
  if (tokenStart >= 0) {
    tokens.push(input.slice(tokenStart));
  }
  return tokens;
}

function parseChannelValue(raw: string, isAlpha: boolean): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1).trim());
    return Number.isFinite(pct) ? clamp01(pct / 100) : Number.NaN;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return Number.NaN;
  return isAlpha ? clamp01(num) : clamp01(num / 255);
}

function parseRgbFunction(trimmed: string): RgbaTuple | null {
  const lower = trimmed.toLowerCase();
  const parenIdx = lower.indexOf('(');
  if (parenIdx < 3 || !trimmed.endsWith(')')) return null;
  const fnName = lower.slice(0, parenIdx).trim();
  if (fnName !== 'rgb' && fnName !== 'rgba') return null;

  const inner = trimmed.slice(parenIdx + 1, -1).trim();
  if (!inner) return null;

  let rRaw: string;
  let gRaw: string;
  let bRaw: string;
  let aRaw: string | undefined;

  if (inner.includes(',')) {
    const parts = splitTopLevel(inner, ',');
    if (parts.length !== 3 && parts.length !== 4) return null;
    [rRaw, gRaw, bRaw, aRaw] = parts;
  } else {
    const slashParts = splitTopLevel(inner, '/');
    if (slashParts.length > 2) return null;
    const rgbTokens = splitTopLevelWhitespace(slashParts[0]);
    if (rgbTokens.length !== 3) return null;
    [rRaw, gRaw, bRaw] = rgbTokens;
    aRaw = slashParts[1];
  }

  const r = parseChannelValue(rRaw, false);
  const g = parseChannelValue(gRaw, false);
  const b = parseChannelValue(bRaw, false);
  const a = aRaw !== undefined ? parseChannelValue(aRaw, true) : 1;
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) return null;
  return [r, g, b, a];
}

function parsePercentageToken(token: string): number | null {
  if (!token.endsWith('%')) return null;
  const val = Number(token.slice(0, -1));
  if (!Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, val));
}

function parseColorMixArg(
  arg: string,
  depth: number,
): { color: RgbaTuple; pct: number | null; isTransparent: boolean } | null {
  const tokens = splitTopLevelWhitespace(arg.trim());
  if (tokens.length === 0) return null;

  let pct: number | null = null;
  const colorTokens: string[] = [];
  for (const tok of tokens) {
    const maybePct = parsePercentageToken(tok);
    if (maybePct !== null && pct === null) {
      pct = maybePct;
    } else {
      colorTokens.push(tok);
    }
  }
  if (colorTokens.length === 0) return null;

  const colorStr = colorTokens.join(' ');
  const isTransparent = colorStr.toLowerCase() === 'transparent';
  const parsed = isTransparent ? ([0, 0, 0, 0] as RgbaTuple) : parseCssColorRgbaInternal(colorStr, depth + 1);
  if (!parsed) return null;
  return { color: parsed, pct, isTransparent };
}

function parseColorMixFunction(trimmed: string, depth: number): RgbaTuple | null {
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('color-mix(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(10, -1).trim();
  const args = splitTopLevel(inner, ',');
  if (args.length !== 3) return null;

  const left = parseColorMixArg(args[1], depth);
  const right = parseColorMixArg(args[2], depth);
  if (!left || !right) return null;

  let p1 = left.pct;
  let p2 = right.pct;
  if (p1 === null && p2 === null) {
    p1 = 50;
    p2 = 50;
  } else if (p1 !== null && p2 === null) {
    p2 = 100 - p1;
  } else if (p1 === null && p2 !== null) {
    p1 = 100 - p2;
  }

  let w1 = (p1 ?? 50) / 100;
  let w2 = (p2 ?? 50) / 100;
  let alphaMultiplier = 1;
  const sum = w1 + w2;
  if (sum <= 0) return [0, 0, 0, 0];
  if (sum < 1) {
    alphaMultiplier = sum;
  }
  w1 /= sum;
  w2 /= sum;

  if (right.isTransparent && !left.isTransparent) {
    const [r, g, b, a] = left.color;
    return [r, g, b, clamp01(a * w1 * alphaMultiplier)];
  }
  if (left.isTransparent && !right.isTransparent) {
    const [r, g, b, a] = right.color;
    return [r, g, b, clamp01(a * w2 * alphaMultiplier)];
  }

  const [r1, g1, b1, a1] = left.color;
  const [r2, g2, b2, a2] = right.color;
  const outA = clamp01((a1 * w1 + a2 * w2) * alphaMultiplier);
  const premulDenom = a1 * w1 + a2 * w2;
  if (premulDenom <= 1e-6) {
    return [0, 0, 0, 0];
  }
  return [
    clamp01((r1 * a1 * w1 + r2 * a2 * w2) / premulDenom),
    clamp01((g1 * a1 * w1 + g2 * a2 * w2) / premulDenom),
    clamp01((b1 * a1 * w1 + b2 * a2 * w2) / premulDenom),
    outA,
  ];
}

function parseVarFunction(trimmed: string, depth: number): RgbaTuple | null {
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('var(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(4, -1).trim();
  const parts = splitTopLevel(inner, ',');
  const tokenName = parts[0]?.trim();
  if (
    tokenName &&
    tokenName.startsWith('--') &&
    typeof document !== 'undefined' &&
    document.documentElement &&
    typeof getComputedStyle === 'function'
  ) {
    const resolved = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
    if (resolved) {
      const parsed = parseCssColorRgbaInternal(resolved, depth + 1);
      if (parsed) return parsed;
    }
  }
  if (parts.length > 1) {
    return parseCssColorRgbaInternal(parts.slice(1).join(',').trim(), depth + 1);
  }
  return null;
}

function parseNamedKeyword(trimmed: string): RgbaTuple | null {
  const rgb = NAMED_CSS_RGB[trimmed.toLowerCase()];
  if (!rgb) return null;
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1];
}

function parseCssColorRgbaInternal(color: string, depth: number): RgbaTuple | null {
  if (depth > 4 || typeof color !== 'string') return null;
  const trimmed = color.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'transparent') return [0, 0, 0, 0];

  return (
    parseHexColor(trimmed) ??
    parseRgbFunction(trimmed) ??
    parseColorMixFunction(trimmed, depth) ??
    parseVarFunction(trimmed, depth) ??
    parseNamedKeyword(trimmed)
  );
}

/**
 * Parses a CSS color string into normalized `[r, g, b, a]` in `[0, 1]`.
 * Never uses regular expressions and never silently turns stem colors into neon green.
 */
export function parseCssColorRgba(color: string): RgbaTuple {
  return parseCssColorRgbaInternal(color, 0) ?? [1, 1, 1, 1];
}
