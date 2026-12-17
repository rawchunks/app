import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  addSongToAlbumApi,
  createAlbumApi,
  deleteAlbumApi,
  getSongAlbumIds,
  invalidateAlbumRelatedCaches,
  removeSongFromAlbumApi,
  songInAlbum,
  updateAlbumApi,
} from './use-albums';
import { deleteSong, loadDownloadableAudio } from '@/lib/api/songs';
import { inferAudioExtension } from '@/lib/audio/media';
import { store } from '@/lib/store';
import type { Album, Song } from '@/lib/schema';

export interface UseCatalogOptions {
  activeAddress?: string | null;
  albums: Album[];
  songs?: Song[];
  onSongUpdated?: (songId: string, updates: Partial<Song>) => void;
  onSongDeleted?: (songId: string) => void;
  onAlbumDeleted?: (album: Album) => void;
}

async function runBatched<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const slots = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        const value = await worker(items[idx]);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(slots);
  return results;
}

export function useCatalog({
  activeAddress,
  albums,
  songs = [],
  onSongUpdated,
  onSongDeleted,
  onAlbumDeleted,
}: UseCatalogOptions) {
  const queryClient = useQueryClient();
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [assigningAlbumId, setAssigningAlbumId] = useState<string | null>(null);
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [togglingAlbumId, setTogglingAlbumId] = useState<string | null>(null);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const downloadRef = useRef<{ link: HTMLAnchorElement; url: string } | null>(null);

  const albumsMap = useMemo(() => {
    const map = new Map<string, Album>();
    for (const album of albums) map.set(album.id, album);
    return map;
  }, [albums]);

  useEffect(() => () => {
    if (downloadRef.current) {
      downloadRef.current.link.remove();
      URL.revokeObjectURL(downloadRef.current.url);
      downloadRef.current = null;
    }
  }, []);

  const downloadTrack = useCallback(async (song: Song): Promise<boolean> => {
    if (downloadingId) return false;
    if (!song.url) {
      toast.error('No audio file available for this song.');
      return false;
    }
    setDownloadingId(song.id);
    try {
      const { blob, contentType } = await loadDownloadableAudio(song.url, activeAddress ?? undefined);
      const ext = inferAudioExtension(contentType || blob.type, song.url);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${song.title.trim().split(' ').filter(Boolean).join('_').toLowerCase()}.${ext}`;
      if (downloadRef.current) {
        downloadRef.current.link.remove();
        URL.revokeObjectURL(downloadRef.current.url);
      }
      downloadRef.current = { link: anchor, url };
      document.body.appendChild(anchor);
      anchor.click();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the audio');
      return false;
    } finally {
      setDownloadingId(null);
    }
  }, [activeAddress, downloadingId]);

  const removeTracks = useCallback(
    async (songIds: readonly string[]): Promise<{ deleted: string[]; failed: number }> => {
      const unique = Array.from(new Set(songIds.filter(Boolean)));
      if (unique.length === 0) return { deleted: [], failed: 0 };
      setBatchDeleting(true);
      try {
        const results = await runBatched(unique, 4, async (songId) => {
          await deleteSong(songId, activeAddress ?? undefined);
          return songId;
        });
        const deleted: string[] = [];
        let firstError: unknown = null;
        for (const r of results) {
          if (r.status === 'fulfilled') {
            deleted.push(r.value);
            store.deleteSong(r.value);
            onSongDeleted?.(r.value);
          } else if (!firstError) {
            firstError = r.reason;
          }
        }
        const failed = unique.length - deleted.length;
        if (deleted.length > 0) {
          await invalidateAlbumRelatedCaches(queryClient);
        }
        if (deleted.length > 0 && failed === 0) {
          toast.success(deleted.length === 1 ? 'Song deleted' : `Deleted ${deleted.length} songs`);
        } else if (deleted.length > 0 && failed > 0) {
          toast.warning(`Deleted ${deleted.length} songs; ${failed} could not be deleted`);
        } else if (failed > 0) {
          toast.error(
            firstError instanceof Error ? firstError.message : 'Could not delete the song',
          );
        }
        return { deleted, failed };
      } finally {
        setBatchDeleting(false);
      }
    },
    [activeAddress, onSongDeleted, queryClient],
  );

  const removeTrack = useCallback(
    async (songId: string): Promise<boolean> => {
      const { deleted } = await removeTracks([songId]);
      return deleted.length > 0;
    },
    [removeTracks],
  );

  const toggleSongsInAlbum = useCallback(
    async (
      album: Album,
      targetSongs: readonly Song[],
    ): Promise<Map<string, { album_ids: string[]; album_title: string | null }>> => {
      const updatedMap = new Map<string, { album_ids: string[]; album_title: string | null }>();
      if (!activeAddress || assigningAlbumId || targetSongs.length === 0) return updatedMap;
      setAssigningAlbumId(album.id);
      try {
        const allIn = targetSongs.every((song) => songInAlbum(song, album));
        const toProcess = allIn
          ? targetSongs
          : targetSongs.filter((song) => !songInAlbum(song, album));
        const results = await runBatched(toProcess, 5, async (song) => {
          if (allIn) {
            await removeSongFromAlbumApi(album.id, song.id, activeAddress);
          } else {
            await addSongToAlbumApi(album.id, song.id, activeAddress);
          }
          return song;
        });

        let succeeded = 0;
        let firstError: unknown = null;
        for (const r of results) {
          if (r.status === 'fulfilled') {
            succeeded++;
            const song = r.value;
            const currentIds = getSongAlbumIds(song, albums);
            const nextIds = allIn
              ? currentIds.filter((id) => id !== album.id)
              : currentIds.includes(album.id)
                ? currentIds
                : [...currentIds, album.id];
            const nextPrimary =
              nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? (allIn ? null : album);
            const updates = { album_ids: nextIds, album_title: nextPrimary?.title ?? null };
            store.updateSong(song.id, updates);
            onSongUpdated?.(song.id, updates);
            updatedMap.set(song.id, updates);
          } else if (!firstError) {
            firstError = r.reason;
          }
        }

        const failed = toProcess.length - succeeded;
        if (succeeded > 0) {
          await invalidateAlbumRelatedCaches(queryClient);
          if (targetSongs.length === 1) {
            toast.success(
              allIn ? `Removed from "${album.title}"` : `Added to "${album.title}"`,
            );
          } else if (failed === 0) {
            toast.success(
              allIn
                ? `Removed ${succeeded} tracks from "${album.title}"`
                : `Added ${succeeded} tracks to "${album.title}"`,
            );
          } else {
            toast.warning(
              allIn
                ? `Removed ${succeeded} tracks from "${album.title}"; ${failed} failed`
                : `Added ${succeeded} tracks to "${album.title}"; ${failed} failed`,
            );
          }
        } else if (failed > 0) {
          toast.error(firstError instanceof Error ? firstError.message : 'Could not update album');
        }
        return updatedMap;
      } finally {
        setAssigningAlbumId(null);
      }
    },
    [activeAddress, assigningAlbumId, albums, albumsMap, onSongUpdated, queryClient],
  );

  const toggleSongInAlbum = useCallback(
    async (
      album: Album,
      song: Song,
    ): Promise<{ album_ids: string[]; album_title: string | null } | null> => {
      const updated = await toggleSongsInAlbum(album, [song]);
      return updated.get(song.id) ?? null;
    },
    [toggleSongsInAlbum],
  );

  const createAlbumAndAttachSongs = useCallback(
    async (title: string, targetSongs: readonly Song[] = []): Promise<Album | null> => {
      const cleanTitle = title.trim();
      if (!activeAddress || !cleanTitle) return null;
      setCreatingAlbum(true);
      try {
        const created = await createAlbumApi(
          { title: cleanTitle, creator: activeAddress, public: false },
          activeAddress,
        );
        let attached = 0;
        if (targetSongs.length > 0) {
          const results = await runBatched(targetSongs, 5, async (song) => {
            await addSongToAlbumApi(created.id, song.id, activeAddress);
            return song;
          });
          for (const r of results) {
            if (r.status === 'fulfilled') {
              attached++;
              const song = r.value;
              const currentIds = getSongAlbumIds(song, albums);
              const nextIds = currentIds.includes(created.id)
                ? currentIds
                : [...currentIds, created.id];
              const updates = { album_ids: nextIds, album_title: created.title };
              store.updateSong(song.id, updates);
              onSongUpdated?.(song.id, updates);
            }
          }
        }
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success(
          attached > 1
            ? `Added ${attached} tracks to "${created.title}"`
            : attached === 1
              ? `Added to "${created.title}"`
              : 'Created album',
        );
        return created;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not create album');
        return null;
      } finally {
        setCreatingAlbum(false);
      }
    },
    [activeAddress, albums, onSongUpdated, queryClient],
  );

  const createAlbumAndAttach = useCallback(
    async (title: string, songToAttach?: Song | null): Promise<Album | null> =>
      createAlbumAndAttachSongs(title, songToAttach ? [songToAttach] : []),
    [createAlbumAndAttachSongs],
  );

  const removeSongFromAlbum = useCallback(
    async (albumId: string, songId: string): Promise<boolean> => {
      if (!activeAddress) return false;
      try {
        await removeSongFromAlbumApi(albumId, songId, activeAddress);
        const target = songs.find((s) => s.id === songId);
        if (target) {
          const nextIds = getSongAlbumIds(target, albums).filter((id) => id !== albumId);
          const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
          const updates = { album_ids: nextIds, album_title: nextPrimary?.title ?? null };
          store.updateSong(songId, updates);
          onSongUpdated?.(songId, updates);
        }
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success('Track removed from album');
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not remove track from album');
        return false;
      }
    },
    [activeAddress, songs, albums, albumsMap, onSongUpdated, queryClient],
  );

  const removeAlbum = useCallback(
    async (album: Album): Promise<boolean> => {
      if (!activeAddress) return false;
      try {
        await deleteAlbumApi(album.id, activeAddress);
        for (const s of songs) {
          if (songInAlbum(s, album)) {
            const nextIds = getSongAlbumIds(s, albums).filter((id) => id !== album.id);
            const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
            const updates = { album_ids: nextIds, album_title: nextPrimary?.title ?? null };
            store.updateSong(s.id, updates);
            onSongUpdated?.(s.id, updates);
          }
        }
        onAlbumDeleted?.(album);
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success(`Deleted album "${album.title}"`);
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not delete album');
        return false;
      }
    },
    [activeAddress, songs, albums, albumsMap, onSongUpdated, onAlbumDeleted, queryClient],
  );

  const toggleAlbumPublic = useCallback(
    async (album: Album): Promise<boolean> => {
      if (!activeAddress || togglingAlbumId === album.id) return false;
      setTogglingAlbumId(album.id);
      try {
        const nextPublic = !album.public;
        await updateAlbumApi(album.id, { public: nextPublic }, activeAddress);
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success(
          nextPublic
            ? `Album "${album.title}" is now PUBLIC`
            : `Album "${album.title}" is now PRIVATE`,
        );
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not update album visibility');
        return false;
      } finally {
        setTogglingAlbumId(null);
      }
    },
    [activeAddress, togglingAlbumId, queryClient],
  );

  return {
    albumsMap,
    downloadingId,
    assigningAlbumId,
    creatingAlbum,
    togglingAlbumId,
    batchDeleting,
    downloadTrack,
    removeTrack,
    removeTracks,
    toggleSongInAlbum,
    toggleSongsInAlbum,
    createAlbumAndAttach,
    createAlbumAndAttachSongs,
    removeSongFromAlbum,
    removeAlbum,
    toggleAlbumPublic,
  };
}
