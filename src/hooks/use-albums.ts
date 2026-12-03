import { useQuery, type QueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { canonicalAddress, readTimedCache, writeTimedCache } from '../lib/cache';
import type { Album, AlbumReleaseConfig, Song } from '../lib/schema';

export function getSongAlbumIds(song: Song, albums?: Album[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  if (Array.isArray(song.album_ids)) {
    for (const id of song.album_ids) {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  if (Array.isArray(albums)) {
    for (const album of albums) {
      if (Array.isArray(album.song_ids) && album.song_ids.includes(song.id) && !seen.has(album.id)) {
        seen.add(album.id);
        ids.push(album.id);
      }
    }
  }
  return ids;
}

export function songInAlbum(song: Song, album: Album): boolean {
  if (Array.isArray(album.song_ids) && album.song_ids.includes(song.id)) return true;
  if (Array.isArray(song.album_ids) && song.album_ids.includes(album.id)) return true;
  return false;
}

export function resolveAlbumSongs(album: Album, allSongs: Song[]): Song[] {
  const byId = new Map<string, Song>();
  for (const song of allSongs) {
    byId.set(song.id, song);
  }
  const ordered: Song[] = [];
  const seen = new Set<string>();
  if (Array.isArray(album.song_ids) && album.song_ids.length > 0) {
    for (const songId of album.song_ids) {
      const hit = byId.get(songId);
      if (hit && !seen.has(hit.id)) {
        seen.add(hit.id);
        ordered.push(hit);
      }
    }
  }
  if (Array.isArray(album.songs) && album.songs.length > 0) {
    for (const song of album.songs) {
      if (song?.id && !seen.has(song.id)) {
        seen.add(song.id);
        ordered.push(byId.get(song.id) ?? song);
      }
    }
  }
  for (const song of allSongs) {
    if (!seen.has(song.id) && Array.isArray(song.album_ids) && song.album_ids.includes(album.id)) {
      seen.add(song.id);
      ordered.push(song);
    }
  }
  return ordered;
}

export function resolveSongAlbumSummary(
  song: Song,
  albumsMap: Map<string, Album>,
  albumsList?: Album[],
): { primaryAlbum: Album | null; albumIds: string[]; label: string | null } {
  const albumIds = getSongAlbumIds(song, albumsList);
  const resolved = albumIds
    .map((id) => albumsMap.get(id))
    .filter((a): a is Album => Boolean(a));
  const primaryAlbum = resolved[0] ?? null;
  if (resolved.length > 1) {
    return {
      primaryAlbum,
      albumIds,
      label: `${resolved[0].title} +${resolved.length - 1}`,
    };
  }
  return {
    primaryAlbum,
    albumIds,
    label: primaryAlbum?.title || song.album_title || null,
  };
}

export function invalidateAlbumRelatedCaches(queryClient: QueryClient): Promise<void[]> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['albums'] }),
    queryClient.invalidateQueries({ queryKey: ['songs', 'public'] }),
    queryClient.invalidateQueries({ queryKey: ['market', 'folds'] }),
    queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] }),
  ]);
}

export function usePublicAlbums() {
  const cached = readTimedCache<Album[]>('albums:public');
  return useQuery({
    queryKey: ['albums', 'public'],
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Album[]> => {
      try {
        const response = await api.fetch('/api/albums?public=true', { signal });
        if (!response.ok) return [];
        const albums = await response.json();
        const list = Array.isArray(albums) ? albums : [];
        writeTimedCache('albums:public', list);
        return list;
      } catch {
        return [];
      }
    },
    staleTime: 60_000,
  });
}

export function useCreatorAlbums(creatorAddress?: string | null) {
  const addr = canonicalAddress(creatorAddress);
  const cacheKey = addr ? `albums:creator:${addr}` : '';
  const cached = cacheKey ? readTimedCache<Album[]>(cacheKey) : null;
  return useQuery({
    queryKey: ['albums', 'creator', addr],
    enabled: Boolean(addr),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Album[]> => {
      if (!addr) return [];
      const response = await api.fetch(`/api/albums?creator=${encodeURIComponent(addr)}`, {
        signal,
        headers: { 'x-user-address': addr },
      });
      if (!response.ok) return [];
      const albums = await response.json();
      const list = Array.isArray(albums) ? albums : [];
      if (cacheKey) writeTimedCache(cacheKey, list);
      return list;
    },
    staleTime: 60_000,
  });
}

export function useAlbumDetail(albumId?: string | null, userAddress?: string | null) {
  const addr = canonicalAddress(userAddress);
  return useQuery({
    queryKey: ['albums', 'detail', albumId, addr || 'public'],
    enabled: Boolean(albumId),
    queryFn: async ({ signal }): Promise<Album | null> => {
      if (!albumId) return null;
      const response = await api.fetch(`/api/albums/${encodeURIComponent(albumId)}`, {
        signal,
        ...(addr ? { userAddress: addr, headers: { 'x-user-address': addr } } : {}),
      });
      if (!response.ok) return null;
      return (await response.json()) as Album;
    },
    staleTime: 60_000,
  });
}

export async function createAlbumApi(
  data: {
    title: string;
    creator: string;
    description?: string | null;
    concept?: string | null;
    genre?: string | null;
    cover?: string | null;
    gallery?: string[];
    release_config?: AlbumReleaseConfig | null;
    public?: boolean;
  },
  userAddress?: string,
): Promise<Album> {
  const effectiveUser = userAddress || data.creator;
  const res = await api.fetch('/api/albums', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(effectiveUser ? { 'x-user-address': effectiveUser } : {}),
    },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to create album');
  }
  return await res.json();
}

export async function updateAlbumApi(
  id: string,
  updates: {
    title?: string;
    description?: string | null;
    concept?: string | null;
    genre?: string | null;
    cover?: string | null;
    gallery?: string[];
    release_config?: AlbumReleaseConfig | null;
    public?: boolean;
  },
  userAddress?: string,
): Promise<Album> {
  const res = await api.fetch(`/api/albums/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(userAddress ? { 'x-user-address': userAddress } : {}),
    },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to update album');
  }
  return await res.json();
}

export async function deleteAlbumApi(id: string, userAddress?: string): Promise<void> {
  const res = await api.fetch(`/api/albums/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      ...(userAddress ? { 'x-user-address': userAddress } : {}),
    },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to delete album');
  }
}

export async function addSongToAlbumApi(
  albumId: string,
  songId: string,
  userAddress?: string,
  position?: number,
): Promise<void> {
  const res = await api.fetch(`/api/albums/${encodeURIComponent(albumId)}/songs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(userAddress ? { 'x-user-address': userAddress } : {}),
    },
    body: JSON.stringify(position !== undefined ? { songId, position } : { songId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to add song to album');
  }
}

export async function removeSongFromAlbumApi(
  albumId: string,
  songId: string,
  userAddress?: string,
): Promise<void> {
  const res = await api.fetch(
    `/api/albums/${encodeURIComponent(albumId)}/songs/${encodeURIComponent(songId)}`,
    {
      method: 'DELETE',
      headers: {
        ...(userAddress ? { 'x-user-address': userAddress } : {}),
      },
    },
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to remove song from album');
  }
}

export async function reorderAlbumSongsApi(
  albumId: string,
  songIds: string[],
  userAddress?: string,
): Promise<{ success: boolean; albumId: string; song_ids: string[] }> {
  const res = await api.fetch(`/api/albums/${encodeURIComponent(albumId)}/songs/order`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(userAddress ? { 'x-user-address': userAddress } : {}),
    },
    body: JSON.stringify({
      ...(userAddress ? { userAddress } : {}),
      songIds,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to reorder album tracks');
  }
  return await res.json();
}
