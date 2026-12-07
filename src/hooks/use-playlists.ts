import { useQuery } from '@tanstack/react-query';
import { playlistsApi } from '../lib/api/collections';
import { keys } from '../lib/api/keys';
import { canonical } from '../lib/address';
import { readTimed, writeTimed } from '../lib/storage/quota';
import type { Playlist } from '../lib/schema';

export function usePublicPlaylists(limit = 50) {
  const cacheKey = `playlists:public:${limit}`;
  const cached = readTimed<Playlist[]>(cacheKey);
  return useQuery({
    queryKey: keys.playlists.public(limit),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Playlist[]> => {
      const list = await playlistsApi.listPublic(`limit=${limit}`, signal);
      if (list.length > 0) writeTimed(cacheKey, list);
      return list;
    },
    staleTime: 60_000,
  });
}

export function useCreatorPlaylists(creatorAddress?: string | null) {
  const addr = canonical(creatorAddress);
  const cacheKey = addr ? `playlists:creator:${addr}` : '';
  const cached = cacheKey ? readTimed<Playlist[]>(cacheKey) : null;
  return useQuery({
    queryKey: keys.playlists.creator(addr),
    enabled: Boolean(addr),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<Playlist[]> => {
      if (!addr) return [];
      const list = await playlistsApi.listCreator(addr, signal);
      if (cacheKey) writeTimed(cacheKey, list);
      return list;
    },
    staleTime: 60_000,
  });
}

export function usePlaylistDetail(playlistId?: string | null) {
  const id = playlistId?.trim() || '';
  return useQuery({
    queryKey: keys.playlists.detail(id),
    enabled: Boolean(id),
    queryFn: async ({ signal }): Promise<Playlist | null> => {
      if (!id) return null;
      return playlistsApi.get(id, undefined, signal);
    },
    staleTime: 15_000,
  });
}

export function createPlaylistApi(
  data: {
    title: string;
    creator: string;
    description?: string | null;
    cover?: string | null;
    song_ids?: string[];
    songs?: string[];
    public?: boolean;
  },
  userAddress?: string,
): Promise<Playlist> {
  return playlistsApi.create(
    {
      title: data.title,
      creator: data.creator,
      description: data.description ?? null,
      cover: data.cover ?? null,
      song_ids: data.song_ids ?? data.songs ?? [],
      public: data.public ?? false,
    },
    userAddress || data.creator,
  );
}

export function updatePlaylistApi(
  id: string,
  updates: {
    title?: string;
    description?: string | null;
    cover?: string | null;
    song_ids?: string[];
    public?: boolean;
  },
  userAddress?: string,
): Promise<Playlist> {
  return playlistsApi.update(id, updates, userAddress);
}

export function addSongToPlaylistApi(
  id: string,
  songId: string,
  userAddress?: string,
): Promise<Playlist> {
  return playlistsApi.addSong<Playlist>(id, songId, userAddress);
}

export function removeSongFromPlaylistApi(
  id: string,
  songId: string,
  userAddress?: string,
): Promise<Playlist> {
  return playlistsApi.removeSong<Playlist>(id, songId, userAddress);
}

export function deletePlaylistApi(id: string, userAddress?: string): Promise<void> {
  return playlistsApi.remove(id, userAddress);
}

export function recordPlaylistPlayApi(id: string): Promise<Playlist | null> {
  return playlistsApi.recordPlay(id);
}
