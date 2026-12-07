import { onPurge, writeLru } from '../storage/quota';
import { mergeMonotonicWip } from './wip';
import type { Score, Wip } from './types';

const VIDEO_BUNDLE_CACHE_PREFIX = 'video-bundle:';
const MAX_LOCALSTORAGE_VIDEO_BUNDLES = 2;

const inMemoryBundles = new Map<string, { score: Score; wip: Wip }>();

function hasValidScoreAnalysis(score: Score | undefined): score is Score {
  const firstBar = score?.bars?.[0];
  return Boolean(
    score &&
      Array.isArray(score.segments) &&
      typeof firstBar?.centroidHz === 'number' &&
      Array.isArray(firstBar?.chroma),
  );
}

export function readCachedVideoBundle(songId: string): { score: Score; wip: Wip } | null {
  if (!songId) return null;
  const mem = inMemoryBundles.get(songId);
  if (mem) return mem;
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { score?: Score; wip?: Wip };
    if (
      parsed?.score?.songId === songId &&
      parsed?.wip?.songId === songId &&
      hasValidScoreAnalysis(parsed.score)
    ) {
      const entry = { score: parsed.score, wip: parsed.wip };
      inMemoryBundles.set(songId, entry);
      return entry;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function clearCachedBundle(songId: string): void {
  if (!songId) return;
  inMemoryBundles.delete(songId);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(`${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`);
  } catch {
    // ignore storage errors
  }
}

export function clearAllVideoBundles(): void {
  inMemoryBundles.clear();
  if (typeof window === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(VIDEO_BUNDLE_CACHE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) window.localStorage.removeItem(k);
  } catch {
    // ignore storage errors
  }
}

onPurge(clearAllVideoBundles);

export function writeCachedVideoBundle(
  songId: string,
  score: Score | null,
  wip: Wip | null,
  opts?: { force?: boolean },
): void {
  if (!songId || !score || !wip) return;
  const existing = inMemoryBundles.get(songId) ?? readCachedVideoBundle(songId);
  const safeWip = !opts?.force && existing?.wip ? mergeMonotonicWip(existing.wip, wip) : wip;
  const entry = { score, wip: safeWip };
  inMemoryBundles.set(songId, entry);
  if (typeof window === 'undefined') return;
  writeLru(
    VIDEO_BUNDLE_CACHE_PREFIX,
    `${VIDEO_BUNDLE_CACHE_PREFIX}${songId}`,
    { ...entry, updatedAt: Date.now() },
    MAX_LOCALSTORAGE_VIDEO_BUNDLES,
    window.localStorage,
  );
}
