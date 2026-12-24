import { api } from './client';
import { normalizeSong } from './songs';
import type { Album, Playlist } from '../schema';

function normalizeCollection<TItem>(item: TItem): TItem {
  if (item && typeof item === 'object') {
    const songs = (item as { songs?: unknown[] }).songs;
    if (Array.isArray(songs)) {
      return {
        ...item,
        songs: songs.map(normalizeSong),
      };
    }
  }
  return item;
}

function userHeaders(userAddress?: string, json = false): Record<string, string> {
  return {
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    ...(userAddress ? { 'x-user-address': userAddress } : {}),
  };
}

export function createCollectionApi<TItem>(resource: 'albums' | 'playlists', label: string) {
  const base = `/api/${resource}`;

  return {
    async listPublic(query = '', signal?: AbortSignal): Promise<TItem[]> {
      try {
        const suffix = query ? `?${query}` : '';
        const response = await api.fetch(`${base}${suffix}`, { signal });
        if (!response.ok) return [];
        const items = await response.json();
        return Array.isArray(items) ? (items as TItem[]).map(normalizeCollection) : [];
      } catch {
        return [];
      }
    },

    async listCreator(creatorAddress: string, signal?: AbortSignal): Promise<TItem[]> {
      const response = await api.fetch(`${base}?creator=${encodeURIComponent(creatorAddress)}`, {
        signal,
        headers: userHeaders(creatorAddress),
      });
      if (!response.ok) return [];
      const items = await response.json();
      return Array.isArray(items) ? (items as TItem[]).map(normalizeCollection) : [];
    },

    async get(id: string, userAddress?: string, signal?: AbortSignal): Promise<TItem | null> {
      const response = await api.fetch(`${base}/${encodeURIComponent(id)}`, {
        signal,
        ...(userAddress ? { userAddress, headers: userHeaders(userAddress) } : {}),
      });
      if (!response.ok) return null;
      return normalizeCollection((await response.json()) as TItem);
    },

    async create(payload: Record<string, unknown>, userAddress?: string): Promise<TItem> {
      const res = await api.fetch(base, {
        method: 'POST',
        headers: userHeaders(userAddress, true),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to create ${label}`);
      }
      return normalizeCollection((await res.json()) as TItem);
    },

    async update(id: string, updates: Record<string, unknown>, userAddress?: string): Promise<TItem> {
      const res = await api.fetch(`${base}/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: userHeaders(userAddress, true),
        body: JSON.stringify(updates),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to update ${label}`);
      }
      return normalizeCollection((await res.json()) as TItem);
    },

    async remove(id: string, userAddress?: string): Promise<void> {
      const res = await api.fetch(`${base}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: userHeaders(userAddress),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to delete ${label}`);
      }
    },

    async addSong<TResult = TItem>(
      id: string,
      songId: string,
      userAddress?: string,
      extra?: Record<string, unknown>,
    ): Promise<TResult> {
      const res = await api.fetch(`${base}/${encodeURIComponent(id)}/songs`, {
        method: 'POST',
        headers: userHeaders(userAddress, true),
        body: JSON.stringify({ songId, ...extra }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to add song to ${label}`);
      }
      return (await res.json().catch(() => undefined)) as TResult;
    },

    async removeSong<TResult = TItem>(
      id: string,
      songId: string,
      userAddress?: string,
    ): Promise<TResult> {
      const res = await api.fetch(
        `${base}/${encodeURIComponent(id)}/songs/${encodeURIComponent(songId)}`,
        {
          method: 'DELETE',
          headers: userHeaders(userAddress),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to remove song from ${label}`);
      }
      return (await res.json().catch(() => undefined)) as TResult;
    },

    async reorderSongs(
      id: string,
      songIds: string[],
      userAddress?: string,
    ): Promise<{ success: boolean; albumId: string; song_ids: string[] }> {
      const res = await api.fetch(`${base}/${encodeURIComponent(id)}/songs/order`, {
        method: 'PUT',
        headers: userHeaders(userAddress, true),
        body: JSON.stringify({
          ...(userAddress ? { userAddress } : {}),
          songIds,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to reorder ${label} tracks`);
      }
      return await res.json();
    },

    async recordPlay(id: string): Promise<TItem | null> {
      try {
        const res = await api.fetch(`${base}/${encodeURIComponent(id)}/play`, {
          method: 'POST',
        });
        if (!res.ok) return null;
        return normalizeCollection((await res.json()) as TItem);
      } catch {
        return null;
      }
    },
  };
}

export const albumsApi = createCollectionApi<Album>('albums', 'album');
export const playlistsApi = createCollectionApi<Playlist>('playlists', 'playlist');
