import { useContext, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { IdentityContext } from '../contexts/identity';
import { api } from '../lib/api/client';
import { keys } from '../lib/api/keys';
import { bindSongsQueryClient, normalizeSong } from '../lib/api/songs';
import { canonical } from '../lib/address';
import { resolveAccountStorageKey } from '../lib/storage/account';
import { readSongsWithTimestamp, writeSongs } from '../lib/storage/catalog';
import { readTimed, writeTimed } from '../lib/storage/quota';
import type { Song, Folds, Page } from '../lib/schema';

const songsSnapshotMirror = new Map<string, { data: Song[]; updatedAt: number }>();

function readMirroredSongs(scopeKey: string): { data: Song[]; updatedAt: number } | null {
  const hit = songsSnapshotMirror.get(scopeKey);
  if (hit) return hit;
  const fromDisk = readSongsWithTimestamp(scopeKey);
  if (fromDisk) {
    songsSnapshotMirror.set(scopeKey, fromDisk);
  }
  return fromDisk;
}

function writeMirroredSongs(songs: Song[], scopeKey = 'public'): void {
  songsSnapshotMirror.set(scopeKey, { data: songs, updatedAt: Date.now() });
  writeSongs(songs, scopeKey === 'public' ? undefined : scopeKey);
}

export function useSongs(options?: { enabled?: boolean }) {
  const queryClient = useQueryClient();
  bindSongsQueryClient(queryClient);
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '';
  const onEditorRoute = pathname === '/editor' || pathname.startsWith('/editor/');
  const enabled = options?.enabled ?? !onEditorRoute;
  const cached = useMemo(() => readMirroredSongs('public'), []);
  return useQuery({
    queryKey: keys.songs.public,
    enabled,
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<Song[]> => {
      const response = await api.fetch('/api/songs', { signal });
      if (!response.ok) throw new Error('Could not load public songs');
      const raw = await response.json();
      if (!Array.isArray(raw) || raw.some((song) => typeof song.id !== 'string' || song.public !== true)) {
        throw new Error('Invalid public catalogue');
      }
      const songs: Song[] = raw.map(normalizeSong);
      writeMirroredSongs(songs, 'public');
      return songs;
    },
    retry: false,
  });
}

export function useCreatorSongs(creatorAddress?: string | null, limit = 100) {
  const identity = useContext(IdentityContext);
  const canon = canonical(creatorAddress);
  const storageKey = resolveAccountStorageKey(creatorAddress) || canon;
  const mirrorKey = storageKey || canon;
  const cached = useMemo(() => (mirrorKey ? readMirroredSongs(mirrorKey) : null), [mirrorKey]);
  const waitForReconnect = Boolean(
    identity?.isReconnecting && canon && !api.getSignedSessionToken(canon),
  );
  return useQuery({
    queryKey: keys.songs.creator(mirrorKey, limit),
    enabled: Boolean(canon) && !waitForReconnect,
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<Song[]> => {
      if (!canon) return [];
      const res = await api.fetch(
        `/api/songs?creator=${encodeURIComponent(canon)}&limit=${limit}&offset=0`,
        { signal, userAddress: canon }
      );
      const dbSongs = await res.json();
      if (!res.ok) throw new Error(dbSongs?.error || 'Could not load your songs');
      if (!Array.isArray(dbSongs)) throw new Error('Invalid song collection');
      const mapped: Song[] = dbSongs.map(normalizeSong);
      writeMirroredSongs(mapped, mirrorKey);
      return mapped;
    },
    retry: false,
  });
}

export function useMarketFolds(
  foldLimit = 50,
  refetchIntervalMs: number | false = 60 * 60 * 1000,
  windowMinutes = 60
) {
  const cacheKey = `market:folds:${foldLimit}:${windowMinutes}`;
  const cached = useMemo(() => readTimed<Folds>(cacheKey), [cacheKey]);
  return useQuery({
    queryKey: ['market', 'folds', foldLimit, windowMinutes],
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Folds> => {
      const response = await api.fetch(
        `/api/market/folds?limit=${foldLimit}&windowMinutes=${windowMinutes}`,
        { signal }
      );
      if (!response.ok) throw new Error('Could not load market folds');
      const rawFolds = (await response.json()) as Folds;
      const normalizeFoldList = (list: Folds['genres']) =>
        Array.isArray(list)
          ? list.map((fold) => ({
              ...fold,
              songs: Array.isArray(fold.songs) ? fold.songs.map(normalizeSong) : [],
            }))
          : [];
      const folds: Folds = {
        ...rawFolds,
        newReleases: rawFolds?.newReleases
          ? {
              ...rawFolds.newReleases,
              songs: Array.isArray(rawFolds.newReleases.songs)
                ? rawFolds.newReleases.songs.map(normalizeSong)
                : [],
            }
          : rawFolds?.newReleases,
        popular: rawFolds?.popular
          ? {
              ...rawFolds.popular,
              songs: Array.isArray(rawFolds.popular.songs)
                ? rawFolds.popular.songs.map(normalizeSong)
                : [],
            }
          : rawFolds?.popular,
        genres: normalizeFoldList(rawFolds?.genres),
        creators: normalizeFoldList(rawFolds?.creators),
      };
      if (typeof window !== 'undefined') {
        try {
          const stale: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k !== cacheKey && k.startsWith('market:folds:')) stale.push(k);
          }
          for (const k of stale) localStorage.removeItem(k);
        } catch (err) {
          console.warn('[songs] Failed to prune stale market folds cache:', err);
        }
      }
      writeTimed(cacheKey, folds);
      return folds;
    },
    refetchInterval: refetchIntervalMs,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export interface PaginatedSongsOptions {
  sort?: 'new' | 'popular';
  limit?: number;
  offset?: number;
  creator?: string;
  genre?: string;
  search?: string;
  sinceMinutes?: number;
  enabled?: boolean;
  refetchIntervalMs?: number | false;
}

export function usePaginatedSongs(options: PaginatedSongsOptions = {}) {
  const {
    sort = 'new',
    limit = 20,
    offset = 0,
    creator,
    genre,
    search,
    sinceMinutes,
    enabled = true,
    refetchIntervalMs = false,
  } = options;

  return useQuery({
    queryKey: keys.songs.paginated({ sort, limit, offset, creator, genre, search, sinceMinutes }),
    enabled,
    refetchInterval: refetchIntervalMs,
    queryFn: async ({ signal }): Promise<Page> => {
      const params = new URLSearchParams();
      params.set('paginated', 'true');
      params.set('sort', sort);
      params.set('limit', String(limit));
      params.set('offset', String(offset));
      if (creator && creator !== 'all') params.set('creator', creator);
      if (genre && genre !== 'all') params.set('genre', genre);
      if (search && search.trim()) params.set('search', search.trim());
      if (sinceMinutes && sinceMinutes > 0) params.set('sinceMinutes', String(sinceMinutes));

      const response = await api.fetch(`/api/songs?${params.toString()}`, { signal });
      if (!response.ok) throw new Error('Could not query public songs');
      const page = (await response.json()) as Page;
      return {
        ...page,
        items: Array.isArray(page?.items) ? page.items.map(normalizeSong) : [],
      };
    },
    staleTime: 15_000,
    retry: false,
  });
}
