import type { QueryClient } from '@tanstack/react-query';
import { api, API_URL } from './client';
import { keys } from './keys';
import { fetchPublicLyrics, type PublicLyrics } from '../lyrics/api';
import { readCachedAudio, writeCachedAudio } from '../storage/media';
import type { Song } from '../schema';

export interface SongMeta {
  bpm?: number;
  keyScale?: string;
}

interface CacheEntry<T> {
  value: T;
  at: number;
}

const MAX_ENTRIES = 16;
const TTL_MS = 10 * 60 * 1000;

const metaCache = new Map<string, CacheEntry<SongMeta>>();
const lyricsCache = new Map<string, CacheEntry<PublicLyrics>>();
const songCache = new Map<string, CacheEntry<Song>>();
const inflightMeta = new Map<string, Promise<{ song: Song; meta: SongMeta }>>();
const inflightLyrics = new Map<string, Promise<PublicLyrics | null>>();
let activeQueryClient: QueryClient | null = null;

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function bindSongsQueryClient(client: QueryClient | null): void {
  if (client) activeQueryClient = client;
}

export function getSongsQueryClient(): QueryClient | null {
  return activeQueryClient;
}

function prune<T>(map: Map<string, CacheEntry<T>>) {
  while (map.size > MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
    else break;
  }
}

export function normalizeSong(raw: any): Song {
  return {
    ...raw,
    tags: raw.tags ?? [],
    album_ids: Array.isArray(raw.album_ids) ? raw.album_ids : [],
    public: raw.public ?? false,
    image: raw.image || '',
    licenses: raw.licenses ?? 0,
    stream_price: Number(raw.stream_price),
    license_price: Number(raw.license_price),
    url: raw.url ?? '',
  };
}

export function extractSongMeta(data: any): SongMeta {
  const takes: any[] = Array.isArray(data?.takes) ? data.takes : [];
  const baseTake =
    takes.find((t) => t?.is_active && !t?.stem_id) ??
    takes.find((t) => t?.task === 'text2music') ??
    takes.find((t) => t?.is_active) ??
    takes[0];
  const params = (baseTake?.provenance?.parameters ?? {}) as Record<string, any>;
  const submitted = (params.submitted ?? params) as Record<string, any>;
  const resolved = (params.resolved ?? {}) as Record<string, any>;
  const rawBpm = Number(submitted.bpm ?? resolved.bpm);
  const rawKey = String(submitted.keyScale ?? submitted.keyscale ?? resolved.keyscale ?? '').trim();
  return {
    bpm: Number.isFinite(rawBpm) && rawBpm >= 30 && rawBpm <= 260 ? Math.round(rawBpm) : undefined,
    keyScale: rawKey && rawKey.toLowerCase() !== 'unknown' ? rawKey : undefined,
  };
}

export function getCachedSongMeta(songId: string): SongMeta | null {
  const hit = metaCache.get(songId);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) {
    metaCache.delete(songId);
    return null;
  }
  return hit.value;
}

export function setCachedSongMeta(songId: string, value: SongMeta): void {
  metaCache.delete(songId);
  metaCache.set(songId, { value, at: Date.now() });
  prune(metaCache);
}

export function getCachedLyrics(songId: string): PublicLyrics | null {
  const hit = lyricsCache.get(songId);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) {
    lyricsCache.delete(songId);
    return null;
  }
  return hit.value;
}

export function setCachedLyrics(songId: string, value: PublicLyrics): void {
  lyricsCache.delete(songId);
  lyricsCache.set(songId, { value, at: Date.now() });
  prune(lyricsCache);
}

export function getCachedSongRecord(songId: string): Song | null {
  const hit = songCache.get(songId);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) {
    songCache.delete(songId);
    return null;
  }
  return hit.value;
}

export function setCachedSongRecord(song: Song): void {
  if (!song?.id) return;
  songCache.delete(song.id);
  songCache.set(song.id, { value: song, at: Date.now() });
  prune(songCache);
}

export function patchCachedSongRecord(
  songId: string,
  updates: Partial<Song>,
  queryClient: QueryClient | null = activeQueryClient,
): void {
  if (!songId) return;
  const existing = songCache.get(songId)?.value;
  if (existing) {
    const merged: Song = { ...existing, ...updates };
    songCache.delete(songId);
    songCache.set(songId, { value: merged, at: Date.now() });
    prune(songCache);
  } else {
    songCache.delete(songId);
  }
  if (updates.url !== undefined || updates.duration !== undefined) {
    lyricsCache.delete(songId);
  }
  if (queryClient) {
    queryClient.setQueriesData<Song>(
      { queryKey: ['songs', 'detail', songId] },
      (prev) => (prev ? { ...prev, ...updates } : prev),
    );
    queryClient.setQueriesData<Song[]>(
      { queryKey: keys.songs.creatorAll },
      (prev) => (Array.isArray(prev) ? prev.map((s) => (s.id === songId ? { ...s, ...updates } : s)) : prev),
    );
    queryClient.setQueryData<Song[]>(keys.songs.public, (prev) =>
      Array.isArray(prev) ? prev.map((s) => (s.id === songId ? { ...s, ...updates } : s)) : prev,
    );
    void queryClient.invalidateQueries({ queryKey: ['songs', 'detail', songId] });
    void queryClient.invalidateQueries({ queryKey: keys.history.song(songId) });
    if (updates.url !== undefined) {
      void queryClient.invalidateQueries({ queryKey: ['songs', 'score', songId] });
      void queryClient.invalidateQueries({ queryKey: keys.songs.lyrics(songId) });
    }
  }
}

export function clearSongPrefetchCache(): void {
  metaCache.clear();
  lyricsCache.clear();
  songCache.clear();
  inflightMeta.clear();
  inflightLyrics.clear();
}

export async function fetchSong(
  id: string,
  options?: { userAddress?: string; creatorSlug?: string; signal?: AbortSignal },
): Promise<{ song: Song; meta: SongMeta; raw: any }> {
  const qs = options?.creatorSlug?.trim() ? `?creator=${encodeURIComponent(options.creatorSlug.trim())}` : '';
  const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}${qs}`, {
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.song) {
    throw new Error(data?.error || 'Could not load the song');
  }
  const song = data.song as Song;
  const meta = extractSongMeta(data);
  setCachedSongRecord(song);
  setCachedSongMeta(song.id, meta);
  return { song, meta, raw: data };
}

export async function patchSong(
  id: string,
  updates: Record<string, unknown>,
  userAddress?: string,
): Promise<Song> {
  const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    ...(userAddress ? { userAddress } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result?.error || 'Could not update song');
  }
  if (result?.id) setCachedSongRecord(result as Song);
  return result as Song;
}

export async function forkVersion(id: string, userAddress?: string): Promise<Song> {
  const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}/version`, {
    method: 'POST',
    ...(userAddress ? { userAddress } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result?.id) {
    throw new Error(result?.error || 'Could not create version');
  }
  setCachedSongRecord(result as Song);
  return result as Song;
}

export async function deleteSong(id: string, userAddress?: string): Promise<void> {
  const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...(userAddress ? { userAddress } : {}),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result?.error || 'Could not delete song');
  }
  songCache.delete(id);
  metaCache.delete(id);
  lyricsCache.delete(id);
}

function isApiOriginAudio(url: string): boolean {
  try {
    const base = typeof window !== 'undefined' ? window.location.href : API_URL;
    return new URL(url, base).origin === new URL(API_URL).origin;
  } catch (err) {
    console.warn('[songs] Could not parse download URL origin:', err);
    return false;
  }
}

export async function loadDownloadableAudio(
  url: string,
  userAddress?: string,
): Promise<{ blob: Blob; contentType: string }> {
  const cached = await readCachedAudio(url);
  if (cached && cached.byteLength > 0) {
    const inferredType = url.toLowerCase().includes('.mp3')
      ? 'audio/mpeg'
      : url.toLowerCase().includes('.flac')
        ? 'audio/flac'
        : 'audio/wav';
    return { blob: new Blob([cached], { type: inferredType }), contentType: inferredType };
  }
  const response = isApiOriginAudio(url)
    ? await api.fetch(url, userAddress ? { userAddress } : undefined)
    : await fetch(url);
  if (!response.ok) throw new Error('Could not download audio');
  const contentType = response.headers?.get?.('content-type') || 'audio/wav';
  const buf = await response.arrayBuffer();
  void writeCachedAudio(url, buf, contentType);
  return { blob: new Blob([buf], { type: contentType }), contentType };
}

export async function downloadSong(url: string, filename: string, userAddress?: string): Promise<void> {
  const { blob } = await loadDownloadableAudio(url, userAddress);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function fetchSongProjectDedup(
  idOrSlug: string,
  options?: {
    creatorSlug?: string;
    userAddress?: string;
    isPrivate?: boolean;
    queryClient?: QueryClient | null;
    signal?: AbortSignal;
  },
): Promise<{ song: Song; meta: SongMeta }> {
  const cleanCreator = options?.creatorSlug?.trim() || '';
  const key = cleanCreator ? `${idOrSlug}|${cleanCreator.toLowerCase()}` : idOrSlug;
  const cachedSong = getCachedSongRecord(idOrSlug);
  const cachedMeta = getCachedSongMeta(idOrSlug);
  if (cachedSong && cachedMeta) {
    return Promise.resolve({ song: cachedSong, meta: cachedMeta });
  }

  let shared = inflightMeta.get(key);
  if (!shared) {
    const qs = cleanCreator ? `?creator=${encodeURIComponent(cleanCreator)}` : '';
    const path = `/api/songs/${encodeURIComponent(idOrSlug)}${qs}`;
    const viewer = options?.userAddress?.trim() || '';
    const qc = options?.queryClient ?? activeQueryClient;

    shared = (async () => {
      let res: Response;
      if (!options?.isPrivate) {
        res = await api.fetch(path);
        if ((res.status === 401 || res.status === 403 || res.status === 404) && viewer) {
          res = await api.fetch(path, { userAddress: viewer });
        }
      } else {
        res = await api.fetch(path, viewer ? { userAddress: viewer } : undefined);
      }

      let data: any = null;
      try {
        data = await res.json();
      } catch (parseErr) {
        console.warn('[songs] Failed to parse song detail JSON:', parseErr);
      }

      const rec = Array.isArray(data) ? data[0] : (data?.song || (data?.id ? data : null));
      if (!res.ok || !rec?.id) {
        throw new Error(data?.error || 'Track not found');
      }

      const fetchedSong = rec as Song;
      const meta = extractSongMeta(data);
      setCachedSongRecord(fetchedSong);
      setCachedSongMeta(fetchedSong.id, meta);
      if (fetchedSong.id !== idOrSlug) {
        setCachedSongMeta(idOrSlug, meta);
      }
      qc?.setQueryData(keys.songs.detail(fetchedSong.id, viewer || undefined), fetchedSong);
      qc?.setQueryData(keys.songs.meta(fetchedSong.id), meta);
      return { song: fetchedSong, meta };
    })().finally(() => {
      if (inflightMeta.get(key) === shared) {
        inflightMeta.delete(key);
      }
    });
    inflightMeta.set(key, shared);
  }

  return raceWithSignal(shared, options?.signal);
}

export function fetchLyricsDedup(
  songIdOrSlug: string,
  options?: {
    creatorSlug?: string | null;
    userAddress?: string | null;
    isPrivate?: boolean;
    queryClient?: QueryClient | null;
    signal?: AbortSignal;
    bypassCache?: boolean;
  },
): Promise<PublicLyrics | null> {
  const cleanCreator = options?.creatorSlug?.trim() || '';
  const normalizedCreator =
    cleanCreator && cleanCreator.toLowerCase() !== 'song' ? cleanCreator : '';
  const key = normalizedCreator
    ? `${songIdOrSlug}|${normalizedCreator.toLowerCase()}`
    : songIdOrSlug;

  if (!options?.bypassCache) {
    const cached = getCachedLyrics(songIdOrSlug);
    if (cached && (cached.status === 'cached' || cached.status === 'none')) {
      return Promise.resolve(cached);
    }
  }

  let shared = inflightLyrics.get(key);
  if (!shared) {
    const qc = options?.queryClient ?? activeQueryClient;
    shared = fetchPublicLyrics(songIdOrSlug, {
      creatorSlug: normalizedCreator || undefined,
      userAddress: options?.userAddress || undefined,
      isPrivate: options?.isPrivate,
    })
      .then((data) => {
        if (data && (data.status === 'cached' || data.status === 'none')) {
          setCachedLyrics(songIdOrSlug, data);
          if (data.songId && data.songId !== songIdOrSlug) {
            setCachedLyrics(data.songId, data);
          }
          qc?.setQueryData(keys.songs.lyrics(data.songId || songIdOrSlug), data);
        }
        return data;
      })
      .finally(() => {
        if (inflightLyrics.get(key) === shared) {
          inflightLyrics.delete(key);
        }
      });
    inflightLyrics.set(key, shared);
  }

  return raceWithSignal(shared, options?.signal);
}

export function prefetchSong(
  queryClient: QueryClient | null,
  song: Song | null | undefined,
  userAddress?: string,
): void {
  if (queryClient) bindSongsQueryClient(queryClient);
  if (!song?.id || typeof window === 'undefined') return;
  setCachedSongRecord(song);
  queryClient?.setQueryData(keys.songs.detail(song.id, userAddress), song);

  if (song.image && song.image.trim()) {
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = song.image;
    } catch { /* Ignore image preload failure */ }
  }

  if (!getCachedSongMeta(song.id) && !inflightMeta.has(song.id)) {
    const p = api
      .fetch(`/api/songs/${encodeURIComponent(song.id)}`, !song.public && userAddress ? { userAddress } : undefined)
      .then(async (res) => {
        if (!res.ok) return null;
        const data = await res.json();
        const rec = Array.isArray(data) ? data[0] : (data?.song || data);
        if (rec?.id) {
          setCachedSongRecord(rec as Song);
          queryClient?.setQueryData(keys.songs.detail(song.id, userAddress), rec as Song);
        }
        const meta = extractSongMeta(data);
        setCachedSongMeta(song.id, meta);
        queryClient?.setQueryData(keys.songs.meta(song.id), meta);
        return meta;
      })
      .catch(() => null)
      .finally(() => {
        inflightMeta.delete(song.id);
      });
    inflightMeta.set(song.id, p);
  }

  const cachedLyrics = getCachedLyrics(song.id);
  if ((!cachedLyrics || cachedLyrics.status === 'transcribing') && !inflightLyrics.has(song.id)) {
    const p = fetchPublicLyrics(song.id, {
      userAddress: userAddress || undefined,
      isPrivate: !song.public,
    })
      .then((data) => {
        if (data?.status === 'cached' || data?.status === 'none') {
          setCachedLyrics(song.id, data);
          if (data.songId && data.songId !== song.id) {
            setCachedLyrics(data.songId, data);
          }
          queryClient?.setQueryData(keys.songs.lyrics(song.id), data);
        }
        return data;
      })
      .catch(() => null)
      .finally(() => {
        inflightLyrics.delete(song.id);
      });
    inflightLyrics.set(song.id, p);
  }
}
