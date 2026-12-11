import { useContext, useMemo } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { IdentityContext } from '../contexts/identity';
import { api } from '../lib/api/client';
import { albumsApi } from '../lib/api/collections';
import { keys } from '../lib/api/keys';
import { canonical } from '../lib/address';
import { readTimed, writeTimed } from '../lib/storage/quota';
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
    queryClient.invalidateQueries({ queryKey: keys.albums.all }),
    queryClient.invalidateQueries({ queryKey: keys.songs.public }),
    queryClient.invalidateQueries({ queryKey: keys.market.all }),
    queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] }),
  ]);
}

export function usePublicAlbums() {
  const cached = useMemo(() => readTimed<Album[]>('albums:public'), []);
  return useQuery({
    queryKey: keys.albums.public,
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Album[]> => {
      const list = await albumsApi.listPublic('public=true', signal);
      if (list.length > 0) writeTimed('albums:public', list);
      return list;
    },
    staleTime: 60_000,
  });
}

export function useCreatorAlbums(creatorAddress?: string | null) {
  const identity = useContext(IdentityContext);
  const addr = canonical(creatorAddress);
  const cacheKey = addr ? `albums:creator:${addr}` : '';
  const cached = useMemo(() => (cacheKey ? readTimed<Album[]>(cacheKey) : null), [cacheKey]);
  const waitForReconnect = Boolean(
    identity?.isReconnecting && addr && !api.getSignedSessionToken(addr),
  );
  return useQuery({
    queryKey: keys.albums.creator(addr),
    enabled: Boolean(addr) && !waitForReconnect,
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Album[]> => {
      if (!addr) return [];
      const list = await albumsApi.listCreator(addr, signal);
      if (cacheKey) writeTimed(cacheKey, list);
      return list;
    },
    staleTime: 60_000,
  });
}

export function useAlbumDetail(albumId?: string | null, userAddress?: string | null) {
  const addr = canonical(userAddress);
  return useQuery({
    queryKey: keys.albums.detail(albumId, addr),
    enabled: Boolean(albumId),
    queryFn: async ({ signal }): Promise<Album | null> => {
      if (!albumId) return null;
      return albumsApi.get(albumId, addr || undefined, signal);
    },
    staleTime: 60_000,
  });
}

export function createAlbumApi(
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
  return albumsApi.create(data, userAddress || data.creator);
}

export function updateAlbumApi(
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
  return albumsApi.update(id, updates, userAddress);
}

export function deleteAlbumApi(id: string, userAddress?: string): Promise<void> {
  return albumsApi.remove(id, userAddress);
}

export async function addSongToAlbumApi(
  albumId: string,
  songId: string,
  userAddress?: string,
  position?: number,
): Promise<void> {
  await albumsApi.addSong<void>(
    albumId,
    songId,
    userAddress,
    position !== undefined ? { position } : undefined,
  );
}

export async function removeSongFromAlbumApi(
  albumId: string,
  songId: string,
  userAddress?: string,
): Promise<void> {
  await albumsApi.removeSong<void>(albumId, songId, userAddress);
}

export function reorderAlbumSongsApi(
  albumId: string,
  songIds: string[],
  userAddress?: string,
): Promise<{ success: boolean; albumId: string; song_ids: string[] }> {
  return albumsApi.reorderSongs(albumId, songIds, userAddress);
}
