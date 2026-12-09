import { tokenColor } from './theme';

export type TrackRole = 'master' | 'vocals' | 'drums' | 'bass' | 'guitar' | 'keys' | 'other';

export interface StemSpec {
  readonly key: string;
  readonly token: string;
  readonly color: string;
  readonly code: string;
  readonly label: string;
  readonly role: TrackRole;
  readonly exact: readonly string[];
  readonly keywords: readonly string[];
  readonly requireAll?: readonly string[];
}

export const STEMS: readonly StemSpec[] = [
  {
    key: 'backing_vocals',
    token: '--stem-backing-vocals',
    color: 'var(--stem-backing-vocals)',
    code: 'BGV',
    label: 'BACKING VOCALS',
    role: 'vocals',
    exact: ['backing vocals', 'backing_vocals'],
    keywords: [],
    requireAll: ['backing', 'vocal'],
  },
  {
    key: 'vocals',
    token: '--stem-vocals',
    color: 'var(--stem-vocals)',
    code: 'VOC',
    label: 'VOCALS',
    role: 'vocals',
    exact: ['vocals', 'vocal'],
    keywords: ['vocal', 'vox', 'sing'],
  },
  {
    key: 'percussion',
    token: '--stem-percussion',
    color: 'var(--stem-percussion)',
    code: 'PER',
    label: 'PERCUSSION',
    role: 'drums',
    exact: ['percussion'],
    keywords: ['percussion', 'perc'],
  },
  {
    key: 'drums',
    token: '--stem-drums',
    color: 'var(--stem-drums)',
    code: 'DRM',
    label: 'DRUMS',
    role: 'drums',
    exact: ['drums', 'drum', 'drum seq', 'sequencer'],
    keywords: ['drum', 'sequencer', 'beat'],
  },
  {
    key: 'bass',
    token: '--stem-bass',
    color: 'var(--stem-bass)',
    code: 'BAS',
    label: 'BASS',
    role: 'bass',
    exact: ['bass'],
    keywords: ['bass', 'sub', '808'],
  },
  {
    key: 'code',
    token: '--stem-code',
    color: 'var(--stem-code)',
    code: 'COD',
    label: 'CODE',
    role: 'keys',
    exact: ['strudel', 'code', 'live code'],
    keywords: ['strudel', 'code'],
  },
  {
    key: 'synth',
    token: '--stem-synth',
    color: 'var(--stem-synth)',
    code: 'SYN',
    label: 'SYNTH',
    role: 'keys',
    exact: ['synth'],
    keywords: ['synth', 'pad'],
  },
  {
    key: 'piano',
    token: '--stem-piano',
    color: 'var(--stem-piano)',
    code: 'PNO',
    label: 'PIANO',
    role: 'keys',
    exact: ['piano', 'grand piano', 'electric piano'],
    keywords: ['piano'],
  },
  {
    key: 'keys',
    token: '--stem-keys',
    color: 'var(--stem-keys)',
    code: 'KEY',
    label: 'KEYS',
    role: 'keys',
    exact: ['keyboard', 'keys', 'keys synth', 'pianoroll'],
    keywords: ['key'],
  },
  {
    key: 'guitar',
    token: '--stem-guitar',
    color: 'var(--stem-guitar)',
    code: 'GTR',
    label: 'GUITAR',
    role: 'guitar',
    exact: ['guitar'],
    keywords: ['guitar', 'gtr'],
  },
  {
    key: 'strings',
    token: '--stem-strings',
    color: 'var(--stem-strings)',
    code: 'STR',
    label: 'STRINGS',
    role: 'other',
    exact: ['strings'],
    keywords: ['string'],
  },
  {
    key: 'woodwinds',
    token: '--stem-woodwinds',
    color: 'var(--stem-woodwinds)',
    code: 'WIN',
    label: 'WOODWINDS',
    role: 'other',
    exact: ['woodwinds'],
    keywords: ['woodwind', 'flute', 'sax'],
  },
  {
    key: 'brass',
    token: '--stem-brass',
    color: 'var(--stem-brass)',
    code: 'BRS',
    label: 'BRASS',
    role: 'other',
    exact: ['brass'],
    keywords: ['brass', 'horn', 'trumpet'],
  },
  {
    key: 'fx',
    token: '--stem-fx',
    color: 'var(--stem-fx)',
    code: 'FX',
    label: 'FX',
    role: 'other',
    exact: ['fx'],
    keywords: ['fx', 'sfx'],
  },
  {
    key: 'sample',
    token: '--stem-sample',
    color: 'var(--stem-sample)',
    code: 'SMP',
    label: 'SAMPLE',
    role: 'other',
    exact: ['sample', 'sampler'],
    keywords: ['sample'],
  },
  {
    key: 'master',
    token: '--stem-master',
    color: 'var(--stem-master)',
    code: 'MST',
    label: 'MASTER',
    role: 'master',
    exact: ['master', 'main'],
    keywords: ['master', 'main'],
  },
  {
    key: 'instrumental',
    token: '--stem-instrumental',
    color: 'var(--stem-instrumental)',
    code: 'INS',
    label: 'INSTRUMENTAL',
    role: 'other',
    exact: ['instrumental'],
    keywords: ['instrumental'],
  },
  {
    key: 'other',
    token: '--stem-other',
    color: 'var(--stem-other)',
    code: 'OTH',
    label: 'OTHER',
    role: 'other',
    exact: ['other'],
    keywords: ['other'],
  },
] as const;

export const STEM_PALETTE = {
  master: 'var(--stem-master)',
  vocals: 'var(--stem-vocals)',
  backing_vocals: 'var(--stem-backing-vocals)',
  drums: 'var(--stem-drums)',
  percussion: 'var(--stem-percussion)',
  bass: 'var(--stem-bass)',
  synth: 'var(--stem-synth)',
  piano: 'var(--stem-piano)',
  keys: 'var(--stem-keys)',
  guitar: 'var(--stem-guitar)',
  strings: 'var(--stem-strings)',
  woodwinds: 'var(--stem-woodwinds)',
  brass: 'var(--stem-brass)',
  fx: 'var(--stem-fx)',
  other: 'var(--stem-other)',
  instrumental: 'var(--stem-instrumental)',
} as const;

export type StemType = keyof typeof STEM_PALETTE;

function isAsciiDigits(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function matchSpec(text: string): StemSpec | undefined {
  const normalized = (text || '').trim().toLowerCase();
  if (!normalized) return undefined;
  const spaced = normalized.split('_').join(' ');
  for (const spec of STEMS) {
    if (spec.exact.includes(normalized) || spec.exact.includes(spaced)) return spec;
  }
  for (const spec of STEMS) {
    if (spec.requireAll && spec.requireAll.every((token) => normalized.includes(token))) {
      return spec;
    }
    if (spec.keywords.some((kw) => normalized.includes(kw))) {
      return spec;
    }
  }
  return undefined;
}

function splitTrackSuffix(raw: string): { base: string; suffix: string | null } {
  const trimmed = raw.trim();
  const lastSpace = trimmed.lastIndexOf(' ');
  if (lastSpace > 0) {
    const tail = trimmed.slice(lastSpace + 1);
    if (isAsciiDigits(tail)) {
      return { base: trimmed.slice(0, lastSpace).trim().toLowerCase(), suffix: tail };
    }
  }
  return { base: trimmed.toLowerCase(), suffix: null };
}

export function getStemColor(name: string): string {
  const spec = matchSpec(name);
  return tokenColor(spec?.token ?? '--stem-other');
}

export function inferTrackRole(name?: string, id?: string): TrackRole {
  const combined = `${name || ''} ${id || ''}`.trim();
  const matched = matchSpec(combined);
  if (!matched || matched.role === 'other') return 'master';
  return matched.role;
}

export function formatTrackBadgeCode(trackItem: { id?: string; name?: string; type?: string }): string {
  if (trackItem.id === 'master') return 'MST';
  const raw = (trackItem.name || trackItem.type || '').trim();
  const { base, suffix } = splitTrackSuffix(raw);
  const matched = matchSpec(base) ?? (trackItem.type ? matchSpec(trackItem.type) : undefined);
  const code = matched?.code ?? base.slice(0, 3).toUpperCase();
  return suffix ? `${code} ${suffix}` : code;
}

export function formatTrackBadgeFull(trackItem: { id?: string; name?: string; type?: string }): string {
  if (trackItem.id === 'master') return 'MASTER';
  const raw = (trackItem.name || trackItem.type || '').trim();
  const { base, suffix } = splitTrackSuffix(raw);
  if (base === 'live code') return suffix ? `LIVE CODE ${suffix}` : 'LIVE CODE';
  const matched = matchSpec(base) ?? (trackItem.type ? matchSpec(trackItem.type) : undefined);
  const full = matched?.label ?? (base.toUpperCase() || 'TRACK');
  return suffix ? `${full} ${suffix}` : full;
}
