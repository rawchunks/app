import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import {
  canonicalAddress,
  readSongsWithTimestamp,
  readTimedCache,
  writeSongs,
  writeTimedCache,
} from '../lib/cache';
import type { Song, Folds, Page } from '../lib/schema';

export function useSongs() {
  const cached = readSongsWithTimestamp('public');
  return useQuery({
    queryKey: ['songs', 'public'],
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<Song[]> => {
      const response = await api.fetch('/api/songs', { signal });
      if (!response.ok) throw new Error('Could not load public songs');
      const songs = await response.json();
      if (!Array.isArray(songs) || songs.some((song) => typeof song.id !== 'string' || song.public !== true)) {
        throw new Error('Invalid public catalogue');
      }
      writeSongs(songs);
      return songs;
    },
    retry: false,
  });
}

export function useCreatorSongs(creatorAddress?: string | null, limit = 100) {
  const canon = canonicalAddress(creatorAddress);
  const cached = canon ? readSongsWithTimestamp(canon) : null;
  return useQuery({
    queryKey: ['songs', 'creator', canon, limit],
    enabled: Boolean(canon),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    staleTime: 60_000,
    refetchOnMount: 'always',
    queryFn: async ({ signal }): Promise<Song[]> => {
      if (!canon) return [];
      const res = await api.fetch(
        `/api/songs?creator=${encodeURIComponent(canon)}&limit=${limit}&offset=0`,
        { signal, userAddress: canon }
      );
      const dbSongs = await res.json();
      if (!res.ok) throw new Error(dbSongs?.error || 'Could not load your songs');
      if (!Array.isArray(dbSongs)) throw new Error('Invalid song collection');
      const mapped: Song[] = dbSongs.map((s: any) => ({
        ...s,
        tags: s.tags ?? [],
        album_ids: Array.isArray(s.album_ids) ? s.album_ids : [],
        public: s.public ?? false,
        image: s.image || '',
        licenses: s.licenses ?? 0,
        stream_price: Number(s.stream_price),
        license_price: Number(s.license_price),
        url: s.url ?? '',
      }));
      writeSongs(mapped, canon);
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
  const cached = readTimedCache<Folds>(cacheKey);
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
      const folds = (await response.json()) as Folds;
      if (typeof window !== 'undefined') {
        try {
          const stale: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k !== cacheKey && k.startsWith('market:folds:')) stale.push(k);
          }
          for (const k of stale) localStorage.removeItem(k);
        } catch { }
      }
      writeTimedCache(cacheKey, folds);
      return folds;
    },
    refetchInterval: refetchIntervalMs,
    staleTime: 60_000,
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
    queryKey: ['songs', 'paginated', { sort, limit, offset, creator, genre, search, sinceMinutes }],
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
      return await response.json();
    },
    staleTime: 15_000,
    retry: false,
  });
}

const MIME_TO_AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
};

const KNOWN_AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'webm', 'opus']);

export function inferAudioExtension(contentType?: string | null, sourceUrl?: string | null): string {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  if (mime && MIME_TO_AUDIO_EXT[mime]) {
    return MIME_TO_AUDIO_EXT[mime];
  }
  if (sourceUrl) {
    try {
      const parsed = new URL(sourceUrl, typeof window !== 'undefined' ? window.location.origin : 'https://rawchunks.space');
      const segment = parsed.pathname.split('/').pop() || '';
      const dot = segment.lastIndexOf('.');
      if (dot > 0) {
        const ext = segment.slice(dot + 1).toLowerCase();
        if (KNOWN_AUDIO_EXTS.has(ext)) return ext;
      }
    } catch {
      // Ignore malformed URL
    }
  }
  return 'mp3';
}
