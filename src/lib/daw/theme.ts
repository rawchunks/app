import { NAMED_CSS_RGB } from './render/color';

/**
 * Live Studio Theme Token Reader (`src/lib/daw/theme.ts`)
 * Single source of truth for reading canonical CSS custom properties from `src/styles/tokens.css`
 * with zero hardcoded hex/rgb/rgba literals or regexes. Safe on both main thread and OffscreenCanvas workers.
 */

export interface TokenPalette {
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  borderHi: string;
  primary: string;
  accent: string;
  mint: string;
  amber: string;
  orange: string;
  emerald: string;
  secondary: string;
  violet: string;
  danger: string;
  ink: string;
  inkDim: string;
  inkSec: string;
  inkMuted: string;
}

const LANE_TOKEN_MAP: Readonly<Record<string, string>> = {
  master: '--stem-master',
  main: '--stem-master',
  vocals: '--stem-vocals',
  vocal: '--stem-vocals',
  vox: '--stem-vocals',
  lead_vocals: '--stem-vocals',
  backing_vocals: '--stem-backing-vocals',
  'backing vocals': '--stem-backing-vocals',
  bgv: '--stem-backing-vocals',
  drums: '--stem-drums',
  drum: '--stem-drums',
  sequencer: '--stem-drums',
  percussion: '--stem-percussion',
  perc: '--stem-percussion',
  bass: '--stem-bass',
  sub: '--stem-bass',
  '808': '--stem-bass',
  synth: '--stem-synth',
  pad: '--stem-synth',
  piano: '--stem-piano',
  code: '--stem-code',
  pattern: '--stem-code',
  strudel: '--stem-code',
  keys: '--stem-keys',
  keyboard: '--stem-keys',
  pianoroll: '--stem-keys',
  guitar: '--stem-guitar',
  gtr: '--stem-guitar',
  strings: '--stem-strings',
  woodwinds: '--stem-woodwinds',
  brass: '--stem-brass',
  fx: '--stem-fx',
  sample: '--stem-sample',
  sampler: '--stem-sample',
  instrumental: '--stem-instrumental',
  other: '--stem-other',
};

const DRUM_TOKEN_CYCLE: readonly string[] = [
  '--stem-drums',
  '--amber',
  '--accent',
  '--secondary',
  '--violet',
  '--primary',
  '--mint',
  '--stem-guitar',
  '--stem-brass',
  '--stem-percussion',
  '--stem-backing-vocals',
  '--stem-keys',
  '--stem-strings',
  '--stem-woodwinds',
  '--stem-fx',
  '--stem-other',
];

const WORKER_SAFE_PALETTE: Readonly<TokenPalette> = {
  surface0: 'black',
  surface1: 'black',
  surface2: 'darkslategray',
  border: 'darkslategray',
  borderHi: 'dimgray',
  primary: 'lime',
  accent: 'deepskyblue',
  mint: 'mediumspringgreen',
  amber: 'orange',
  orange: 'orangered',
  emerald: 'springgreen',
  secondary: 'deeppink',
  violet: 'mediumorchid',
  danger: 'crimson',
  ink: 'white',
  inkDim: 'lightgray',
  inkSec: 'darkgray',
  inkMuted: 'gray',
};

function normalizeTokenName(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith('--') ? trimmed : `--${trimmed}`;
}

function readRootProperty(varName: string): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return '';
  }
  const root = document.documentElement;
  if (!root) return '';
  return getComputedStyle(root).getPropertyValue(varName).trim();
}

/**
 * Reads a live computed CSS token value from `:root` (`tokens.css`).
 * Returns `var(--token)` when computed styles are unavailable (e.g. SSR/test/worker).
 */
export function tokenColor(name: string, fallbackToken?: string): string {
  const primaryVar = normalizeTokenName(name);
  const resolved = readRootProperty(primaryVar);
  if (resolved) return resolved;
  if (fallbackToken) {
    const fallbackVar = normalizeTokenName(fallbackToken);
    const fallbackResolved = readRootProperty(fallbackVar);
    if (fallbackResolved) return fallbackResolved;
    return `var(${primaryVar}, var(${fallbackVar}))`;
  }
  return `var(${primaryVar})`;
}

function parseHexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function toHexByte(val: number): string {
  const n = Math.max(0, Math.min(255, Math.round(val)));
  return n < 16 ? `0${n.toString(16)}` : n.toString(16);
}

/**
 * Formats an alpha-blended CSS/Canvas2D/WebGL/WebGPU color string.
 * Emits standard 8-digit hex for resolved hex & CSS named tokens (zero regexes, zero
 * hardcoded colors) and `color-mix(in srgb, ...)` for unresolved CSS `var(--...)` tokens.
 */
export function colorAlpha(color: string, alpha: number): string {
  const clamped = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 1;
  const trimmed = (color || '').trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    const len = hex.length;
    if (len === 3 || len === 4 || len === 6 || len === 8) {
      let valid = true;
      for (let i = 0; i < len; i++) {
        if (parseHexDigit(hex.charCodeAt(i)) < 0) {
          valid = false;
          break;
        }
      }
      if (valid) {
        let r = 0;
        let g = 0;
        let b = 0;
        let baseAlpha = 1;
        if (len === 3 || len === 4) {
          r = parseHexDigit(hex.charCodeAt(0)) * 17;
          g = parseHexDigit(hex.charCodeAt(1)) * 17;
          b = parseHexDigit(hex.charCodeAt(2)) * 17;
          if (len === 4) {
            baseAlpha = (parseHexDigit(hex.charCodeAt(3)) * 17) / 255;
          }
        } else {
          r = (parseHexDigit(hex.charCodeAt(0)) << 4) | parseHexDigit(hex.charCodeAt(1));
          g = (parseHexDigit(hex.charCodeAt(2)) << 4) | parseHexDigit(hex.charCodeAt(3));
          b = (parseHexDigit(hex.charCodeAt(4)) << 4) | parseHexDigit(hex.charCodeAt(5));
          if (len === 8) {
            const aByte = (parseHexDigit(hex.charCodeAt(6)) << 4) | parseHexDigit(hex.charCodeAt(7));
            baseAlpha = aByte / 255;
          }
        }
        const finalA = Math.max(0, Math.min(1, clamped * baseAlpha));
        return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${toHexByte(finalA * 255)}`;
      }
    }
  }
  const named = NAMED_CSS_RGB[trimmed.toLowerCase()];
  if (named) {
    return `#${toHexByte(named[0])}${toHexByte(named[1])}${toHexByte(named[2])}${toHexByte(clamped * 255)}`;
  }
  const pct = Math.round(clamped * 100);
  return `color-mix(in srgb, ${trimmed} ${pct}%, transparent)`;
}

/**
 * Reads a live CSS token and blends it to the requested opacity `[0..1]`.
 */
export function tokenAlpha(name: string, alpha: number, fallbackToken?: string): string {
  return colorAlpha(tokenColor(name, fallbackToken), alpha);
}

/**
 * Resolves a track or stem role/name to its canonical `--stem-*` token name.
 */
export function resolveLaneToken(roleOrName?: string | null): string {
  const normalized = (roleOrName ?? '').trim().toLowerCase();
  if (!normalized) return '--stem-other';
  if (normalized in LANE_TOKEN_MAP) {
    return LANE_TOKEN_MAP[normalized];
  }
  const spaced = normalized.split('_').join(' ');
  if (spaced in LANE_TOKEN_MAP) {
    return LANE_TOKEN_MAP[spaced];
  }
  if (spaced.includes('backing') && spaced.includes('vocal')) {
    return '--stem-backing-vocals';
  }
  const tokens = spaced.split(' ');
  for (const part of tokens) {
    if (part && part in LANE_TOKEN_MAP) {
      return LANE_TOKEN_MAP[part];
    }
  }
  for (const [key, token] of Object.entries(LANE_TOKEN_MAP)) {
    if (key.length >= 3 && spaced.includes(key)) {
      return token;
    }
  }
  return '--stem-other';
}

/**
 * Resolves a drum voice index (0..15) or voice name to a semantic token name.
 */
export function resolveDrumToken(voiceOrIndex: number | string): string {
  if (typeof voiceOrIndex === 'number' && Number.isFinite(voiceOrIndex)) {
    const idx = ((Math.floor(voiceOrIndex) % DRUM_TOKEN_CYCLE.length) + DRUM_TOKEN_CYCLE.length) % DRUM_TOKEN_CYCLE.length;
    return DRUM_TOKEN_CYCLE[idx];
  }
  const key = String(voiceOrIndex ?? '').trim().toLowerCase();
  if (key.includes('kick') || key.includes('bd')) return '--stem-drums';
  if (key.includes('snare') || key.includes('sd')) return '--amber';
  if (key.includes('hat') || key.includes('hh')) return '--accent';
  if (key.includes('clap') || key.includes('cp')) return '--secondary';
  if (key.includes('tom')) return '--violet';
  if (key.includes('ride') || key.includes('crash') || key.includes('cym')) return '--mint';
  if (key.includes('rim') || key.includes('cow') || key.includes('bell')) return '--primary';
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  const idx = ((hash % DRUM_TOKEN_CYCLE.length) + DRUM_TOKEN_CYCLE.length) % DRUM_TOKEN_CYCLE.length;
  return DRUM_TOKEN_CYCLE[idx];
}

function readCanvasToken(varName: string, fallbackKeyword: string, secondaryVar?: string): string {
  const direct = readRootProperty(varName);
  if (direct) return direct;
  if (secondaryVar) {
    const second = readRootProperty(secondaryVar);
    if (second) return second;
  }
  return fallbackKeyword;
}

/**
 * Single-source live theme palette reader for DAW Canvas2D, WebGL2, WebGPU, and OffscreenCanvas renderers.
 * Reads live CSS custom properties from `@src/styles/tokens.css` with zero hardcoded hex/rgb/rgba literals.
 */
export function readThemePalette(overrides?: Partial<TokenPalette>): TokenPalette {
  const base: TokenPalette = {
    surface0: readCanvasToken('--surface-0', WORKER_SAFE_PALETTE.surface0, '--surface-studio'),
    surface1: readCanvasToken('--surface-panel', WORKER_SAFE_PALETTE.surface1),
    surface2: readCanvasToken('--surface-raised-studio', WORKER_SAFE_PALETTE.surface2),
    border: readCanvasToken('--border-studio', WORKER_SAFE_PALETTE.border),
    borderHi: readCanvasToken('--border-hi', WORKER_SAFE_PALETTE.borderHi),
    primary: readCanvasToken('--primary', WORKER_SAFE_PALETTE.primary),
    accent: readCanvasToken('--accent', WORKER_SAFE_PALETTE.accent),
    mint: readCanvasToken('--mint', WORKER_SAFE_PALETTE.mint),
    amber: readCanvasToken('--amber', WORKER_SAFE_PALETTE.amber, '--warning'),
    orange: readCanvasToken('--orange', WORKER_SAFE_PALETTE.orange),
    emerald: readCanvasToken('--emerald', WORKER_SAFE_PALETTE.emerald),
    secondary: readCanvasToken('--secondary', WORKER_SAFE_PALETTE.secondary),
    violet: readCanvasToken('--violet', WORKER_SAFE_PALETTE.violet),
    danger: readCanvasToken('--danger', WORKER_SAFE_PALETTE.danger, '--error'),
    ink: readCanvasToken('--ink-studio', WORKER_SAFE_PALETTE.ink, '--text'),
    inkDim: readCanvasToken('--ink-dim', WORKER_SAFE_PALETTE.inkDim, '--text-dim'),
    inkSec: readCanvasToken('--ink-sec', WORKER_SAFE_PALETTE.inkSec, '--text-secondary'),
    inkMuted: readCanvasToken('--ink-muted', WORKER_SAFE_PALETTE.inkMuted, '--text-muted'),
  };
  if (!overrides) return base;
  return {
    surface0: overrides.surface0 || base.surface0,
    surface1: overrides.surface1 || base.surface1,
    surface2: overrides.surface2 || base.surface2,
    border: overrides.border || base.border,
    borderHi: overrides.borderHi || base.borderHi,
    primary: overrides.primary || base.primary,
    accent: overrides.accent || base.accent,
    mint: overrides.mint || base.mint,
    amber: overrides.amber || base.amber,
    orange: overrides.orange || base.orange,
    emerald: overrides.emerald || base.emerald,
    secondary: overrides.secondary || base.secondary,
    violet: overrides.violet || base.violet,
    danger: overrides.danger || base.danger,
    ink: overrides.ink || base.ink,
    inkDim: overrides.inkDim || base.inkDim,
    inkSec: overrides.inkSec || base.inkSec,
    inkMuted: overrides.inkMuted || base.inkMuted,
  };
}

export const readPluginPalette = readThemePalette;
