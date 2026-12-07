import type { Song } from '../schema';

/**
 * Exact 1:1 static cover artwork shipped in /public/genres/*.jpeg.
 * Dynamic genres not in this map are generated on-demand by the backend cover-art agent.
 */
export const GENRE_COVERS: Record<string, string> = {
  'acid-techno': '/genres/acid-techno.jpeg',
  'airy-lead-vocals': '/genres/airy-lead-vocals.jpeg',
  'airy-lead-vocals-alt': '/genres/airy-lead-vocals-alt.jpeg',
  'cinematic-strings': '/genres/cinematic-strings.jpeg',
  'crisp-acoustic-drums': '/genres/crisp-acoustic-drums.jpeg',
  electronic: '/genres/electronic.jpeg',
  'funky-electric-guitar': '/genres/funky-electric-guitar.jpeg',
  'lo-fi-tape-saturation': '/genres/lo-fi-tape-saturation.jpeg',
  'lush-backing-harmonies': '/genres/lush-backing-harmonies.jpeg',
  'neural-glitch': '/genres/neural-glitch.jpeg',
  'punchy-808-bass': '/genres/punchy-808-bass.jpeg',
  rock: '/genres/rock.jpeg',
  'warm-analog-synth': '/genres/warm-analog-synth.jpeg',
};

function stripGenrePrefix(input: string): string {
  const lower = input.toLowerCase();
  if (lower.startsWith('genre:')) {
    return input.slice(6).trim();
  }
  return input;
}

export function normalizeGenreSlug(genre?: string | null): string {
  if (!genre || typeof genre !== 'string') return '';
  let s = genre.trim();
  while (s.startsWith('#')) s = s.slice(1);
  s = stripGenrePrefix(s).toLowerCase();
  let out = '';
  let prevDash = true;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      out += s[i];
      prevDash = false;
    } else if (!prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  return out.endsWith('-') ? out.slice(0, -1) : out;
}

export function getGenreCoverImage(genre?: string | null): string | null {
  const slug = normalizeGenreSlug(genre);
  if (!slug) return null;
  return GENRE_COVERS[slug] ?? null;
}

function splitTagParts(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    const ch = i < raw.length ? raw[i] : ',';
    if (ch === ',' || ch === ';' || ch === '|' || ch === '•') {
      if (i > start) parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  return parts;
}

/**
 * Split and normalize comma/semicolon/pipe-separated genre/style strings into clean individual tags.
 */
export function normalizeTags(tags?: string[] | null): string[] {
  if (!tags || !Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    for (const part of splitTagParts(raw)) {
      const trimmed = stripGenrePrefix(part.trim());
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(trimmed);
      }
    }
  }
  return result;
}

export interface TagGroup {
  tags: ReadonlyArray<{ id: string; label: string }>;
}

export function resolveCanonicalGenres(raw: string[], categories: readonly TagGroup[]): string[] {
  const canonicalByLower = new Map<string, string>();
  for (const cat of categories) {
    for (const tag of cat.tags) {
      canonicalByLower.set(tag.id.toLowerCase(), tag.id);
      canonicalByLower.set(tag.label.toLowerCase(), tag.id);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    for (const part of String(item || '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const canonical = canonicalByLower.get(trimmed.toLowerCase()) ?? trimmed;
      const key = canonical.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(canonical);
      }
    }
  }
  return out;
}

export function formatTagSummary(tags: string[]): string {
  if (tags.length === 0) return 'NONE';
  const upper = tags.map((t) => t.toUpperCase());
  if (upper.length <= 2) return upper.join(' · ');
  return `${upper.slice(0, 2).join(' · ')} +${upper.length - 2}`;
}

export function groupSongs(songs: Song[]): Song[][] {
  const groups = new Map<string, Song[]>();
  for (const song of songs) {
    const key = song.family ?? song.id;
    const group = groups.get(key);
    if (group) group.push(song);
    else groups.set(key, [song]);
  }
  return [...groups.values()].map((group) =>
    group.sort((left, right) => {
      const vDiff = (left.version ?? 1) - (right.version ?? 1);
      if (vDiff !== 0) return vDiff;
      const tLeft = Date.parse(left.created_at || '') || 0;
      const tRight = Date.parse(right.created_at || '') || 0;
      if (tLeft !== tRight) return tLeft - tRight;
      return left.id.localeCompare(right.id);
    }),
  );
}
