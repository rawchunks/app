export type TrackRole = 'master' | 'vocals' | 'drums' | 'bass' | 'guitar' | 'keys' | 'other';

export interface StemSpec {
  readonly key: string;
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
    color: '#38bdf8',
    code: 'BGV',
    label: 'BACKING VOCALS',
    role: 'vocals',
    exact: ['backing vocals', 'backing_vocals'],
    keywords: [],
    requireAll: ['backing', 'vocal'],
  },
  {
    key: 'vocals',
    color: '#00f0ff',
    code: 'VOC',
    label: 'VOCALS',
    role: 'vocals',
    exact: ['vocals', 'vocal'],
    keywords: ['vocal', 'vox', 'sing'],
  },
  {
    key: 'percussion',
    color: '#fb923c',
    code: 'PER',
    label: 'PERCUSSION',
    role: 'drums',
    exact: ['percussion'],
    keywords: ['percussion', 'perc'],
  },
  {
    key: 'drums',
    color: '#ff5500',
    code: 'DRM',
    label: 'DRUMS',
    role: 'drums',
    exact: ['drums', 'drum', 'drum seq', 'sequencer'],
    keywords: ['drum', 'sequencer', 'beat'],
  },
  {
    key: 'bass',
    color: '#ffb700',
    code: 'BAS',
    label: 'BASS',
    role: 'bass',
    exact: ['bass'],
    keywords: ['bass', 'sub', '808'],
  },
  {
    key: 'code',
    color: '#d946ef',
    code: 'COD',
    label: 'CODE',
    role: 'keys',
    exact: ['strudel', 'code', 'live code'],
    keywords: ['strudel', 'code'],
  },
  {
    key: 'synth',
    color: '#d946ef',
    code: 'SYN',
    label: 'SYNTH',
    role: 'keys',
    exact: ['synth'],
    keywords: ['synth', 'pad'],
  },
  {
    key: 'keys',
    color: '#ec4899',
    code: 'KEY',
    label: 'KEYS',
    role: 'keys',
    exact: ['keyboard', 'keys', 'keys synth', 'pianoroll'],
    keywords: ['key', 'piano'],
  },
  {
    key: 'guitar',
    color: '#10b981',
    code: 'GTR',
    label: 'GUITAR',
    role: 'guitar',
    exact: ['guitar'],
    keywords: ['guitar', 'gtr'],
  },
  {
    key: 'strings',
    color: '#f43f5e',
    code: 'STR',
    label: 'STRINGS',
    role: 'other',
    exact: ['strings'],
    keywords: ['string'],
  },
  {
    key: 'woodwinds',
    color: '#2dd4bf',
    code: 'WIN',
    label: 'WOODWINDS',
    role: 'other',
    exact: ['woodwinds'],
    keywords: ['woodwind', 'flute', 'sax'],
  },
  {
    key: 'brass',
    color: '#facc15',
    code: 'BRS',
    label: 'BRASS',
    role: 'other',
    exact: ['brass'],
    keywords: ['brass', 'horn', 'trumpet'],
  },
  {
    key: 'fx',
    color: '#818cf8',
    code: 'FX',
    label: 'FX',
    role: 'other',
    exact: ['fx'],
    keywords: ['fx', 'sfx'],
  },
  {
    key: 'sample',
    color: '#00e676',
    code: 'SMP',
    label: 'SAMPLE',
    role: 'other',
    exact: ['sample', 'sampler'],
    keywords: ['sample'],
  },
  {
    key: 'master',
    color: '#a855f7',
    code: 'MST',
    label: 'MASTER',
    role: 'master',
    exact: ['master', 'main'],
    keywords: ['master', 'main'],
  },
  {
    key: 'instrumental',
    color: '#3b82f6',
    code: 'INS',
    label: 'INSTRUMENTAL',
    role: 'other',
    exact: ['instrumental'],
    keywords: ['instrumental'],
  },
  {
    key: 'other',
    color: '#00e676',
    code: 'OTH',
    label: 'OTHER',
    role: 'other',
    exact: ['other'],
    keywords: ['other'],
  },
] as const;

export const STEM_PALETTE = {
  master: '#a855f7',
  vocals: '#00f0ff',
  backing_vocals: '#38bdf8',
  drums: '#ff5500',
  percussion: '#fb923c',
  bass: '#ffb700',
  synth: '#d946ef',
  keys: '#ec4899',
  guitar: '#10b981',
  strings: '#f43f5e',
  woodwinds: '#2dd4bf',
  brass: '#facc15',
  fx: '#818cf8',
  other: '#00e676',
  instrumental: '#3b82f6',
} as const;

export type StemType = keyof typeof STEM_PALETTE;

function matchSpec(text: string): StemSpec | undefined {
  const normalized = (text || '').trim().toLowerCase();
  if (!normalized) return undefined;
  const spaced = normalized.replace(/_/g, ' ');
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
    if (tail.length > 0 && /^\d+$/.test(tail)) {
      return { base: trimmed.slice(0, lastSpace).trim().toLowerCase(), suffix: tail };
    }
  }
  return { base: trimmed.toLowerCase(), suffix: null };
}

export function getStemColor(name: string): string {
  return matchSpec(name)?.color ?? STEM_PALETTE.other;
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
