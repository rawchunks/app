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
import { deleteSong } from '@/lib/api/songs';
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
      const res = await fetch(song.url);
      if (!res.ok) throw new Error('Could not download the audio');
      const blob = await res.blob();
      const ext = inferAudioExtension(res.headers.get('content-type') || blob.type, song.url);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${song.title.replace(/\s+/g, '_').toLowerCase()}.${ext}`;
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
  }, [downloadingId]);

  const removeTrack = useCallback(async (songId: string): Promise<boolean> => {
    try {
      await deleteSong(songId, activeAddress ?? undefined);
      store.deleteSong(songId);
      onSongDeleted?.(songId);
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success('Song deleted');
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the song');
      return false;
    }
  }, [activeAddress, onSongDeleted, queryClient]);

  const toggleSongInAlbum = useCallback(
    async (album: Album, song: Song): Promise<{ album_ids: string[]; album_title: string | null } | null> => {
      if (!activeAddress || assigningAlbumId) return null;
      setAssigningAlbumId(album.id);
      try {
        const currentIds = getSongAlbumIds(song, albums);
        const alreadyIn = songInAlbum(song, album);
        let nextIds: string[];
        let nextTitle: string | null;
        if (alreadyIn) {
          await removeSongFromAlbumApi(album.id, song.id, activeAddress);
          nextIds = currentIds.filter((id) => id !== album.id);
          const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
          nextTitle = nextPrimary?.title ?? null;
          toast.success(`Removed from "${album.title}"`);
        } else {
          await addSongToAlbumApi(album.id, song.id, activeAddress);
          nextIds = currentIds.includes(album.id) ? currentIds : [...currentIds, album.id];
          const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? album;
          nextTitle = nextPrimary.title;
          toast.success(`Added to "${album.title}"`);
        }
        const updates = { album_ids: nextIds, album_title: nextTitle };
        store.updateSong(song.id, updates);
        onSongUpdated?.(song.id, updates);
        await invalidateAlbumRelatedCaches(queryClient);
        return updates;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not update album');
        return null;
      } finally {
        setAssigningAlbumId(null);
      }
    },
    [activeAddress, assigningAlbumId, albums, albumsMap, onSongUpdated, queryClient],
  );

  const createAlbumAndAttach = useCallback(
    async (title: string, songToAttach?: Song | null): Promise<Album | null> => {
      const cleanTitle = title.trim();
      if (!activeAddress || !cleanTitle) return null;
      setCreatingAlbum(true);
      try {
        const created = await createAlbumApi(
          { title: cleanTitle, creator: activeAddress, public: false },
          activeAddress,
        );
        if (songToAttach) {
          await addSongToAlbumApi(created.id, songToAttach.id, activeAddress);
          const currentIds = getSongAlbumIds(songToAttach, albums);
          const nextIds = currentIds.includes(created.id) ? currentIds : [...currentIds, created.id];
          const updates = { album_ids: nextIds, album_title: created.title };
          store.updateSong(songToAttach.id, updates);
          onSongUpdated?.(songToAttach.id, updates);
        }
        await invalidateAlbumRelatedCaches(queryClient);
        toast.success(songToAttach ? `Added to "${created.title}"` : 'Created album');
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
    downloadTrack,
    removeTrack,
    toggleSongInAlbum,
    createAlbumAndAttach,
    removeSongFromAlbum,
    removeAlbum,
    toggleAlbumPublic,
  };
}
