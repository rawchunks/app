import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { bus } from '@/lib/bus';
import { canonical } from '@/lib/address';
import { api } from '@/lib/api/client';
import {
  bindSongsQueryClient,
  extractSongMeta,
  fetchSong,
  forkVersion,
  normalizeSong,
  setCachedSongMeta,
  setCachedSongRecord,
} from '@/lib/api/songs';
import { editorPath, videoPath } from '@/lib/routes';
import {
  clearEditorSelection,
  clearWorkstationSong,
  readWorkstationSong,
  resolveAccountStorageKey,
  writeEditorSelection,
  writeWorkstationSong,
  type WorkstationKind,
} from '@/lib/storage/account';
import { readSongs } from '@/lib/storage/catalog';
import { readProject, writeProject } from '@/lib/storage/project';
import { store } from '@/lib/store';
import type { Song } from '@/lib/schema';

export interface SelectionRange {
  start: number;
  end: number;
}

export function readCachedWorkstationSong(
  id: string | null,
  readAddress?: string | null,
): Song | null {
  if (!id) return null;
  const storageKey = resolveAccountStorageKey(readAddress);
  if (storageKey) {
    const project = readProject(id, storageKey);
    if (project?.song) return project.song;
    const mySongs = readSongs(storageKey) ?? (readAddress && readAddress !== storageKey ? readSongs(readAddress) : null);
    const hit = mySongs?.find((s) => s.id === id);
    if (hit) return hit;
  }
  const publicProject = readProject(id, 'public');
  if (publicProject?.song) return publicProject.song;
  const fromActive = store.getState().activeSong;
  if (fromActive?.id === id) return fromActive;
  const fromTrack = store.getState().tracks.find((t) => t.song.id === id)?.song;
  if (fromTrack) return fromTrack;
  const saved = readWorkstationSong('video') ?? readWorkstationSong('editing');
  if (saved?.id === id) return saved;
  return null;
}

export interface UseWorkstationOptions {
  kind: WorkstationKind;
  active: boolean;
  songId: string | null;
  setSongId: (id: string | null) => void;
  readAddress?: string | null;
  isReconnecting?: boolean;
}

export function useWorkstation({
  kind,
  active,
  songId,
  setSongId,
  readAddress,
  isReconnecting = false,
}: UseWorkstationOptions) {
  const queryClient = useQueryClient();
  bindSongsQueryClient(queryClient);
  const storageKey = resolveAccountStorageKey(readAddress);
  const [song, setSong] = useState<Song | null>(() => readCachedWorkstationSong(songId, storageKey || readAddress));
  const [error, setError] = useState<string | null>(null);

  const syncFromHistory = useCallback(
    (nextId: string | null) => {
      setError(null);
      setSong((current) =>
        current?.id === nextId ? current : readCachedWorkstationSong(nextId, storageKey || readAddress),
      );
    },
    [storageKey, readAddress],
  );

  // Sync URL when loaded song ID diverges from route ID
  useEffect(() => {
    if (!active || !song || song.id === songId) return;
    setSongId(song.id);
    const nextPath = kind === 'editing' ? editorPath(song.id) : videoPath(song.id);
    window.history.replaceState(null, '', nextPath);
  }, [active, kind, song, songId, setSongId]);

  // Load workstation song when route is active and song is not hydrated
  useEffect(() => {
    if (!active || song) return;
    if (!songId) {
      setError(
        kind === 'editing'
          ? 'Choose a song from Workspace to open the editor'
          : 'Choose a song from Workspace to open Video Studio',
      );
      return;
    }
    if (!readAddress && isReconnecting) {
      return;
    }

    const controller = new AbortController();
    let mounted = true;
    setError(null);

    const hydrateLoaded = (loaded: Song, raw: any) => {
      if (!mounted || controller.signal.aborted) return;
      setSong(loaded);
      writeWorkstationSong(kind, loaded);
      if (kind === 'editing' && Array.isArray(raw?.stems) && Array.isArray(raw?.takes)) {
        const projectOwner = storageKey || readAddress || 'public';
        const existing = readProject(loaded.id, projectOwner);
        writeProject(
          {
            song: loaded,
            stems: raw.stems,
            takes: raw.takes,
            commits: Array.isArray(raw?.commits) ? raw.commits : (existing?.commits ?? []),
            ...(existing?.session ? { session: existing.session } : {}),
          },
          projectOwner,
        );
      }
    };

    const loadPublicOrAuthed = async () => {
      if (readAddress) {
        const { song: loaded, raw } = await fetchSong(songId, {
          userAddress: readAddress,
          signal: controller.signal,
        });
        hydrateLoaded(loaded, raw);
        return;
      }
      const response = await api.fetch(`/api/songs/${encodeURIComponent(songId)}`, {
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        if (!mounted || controller.signal.aborted) return;
        setError(
          kind === 'editing'
            ? 'Connect your wallet to open this song'
            : 'Connect the creator wallet to direct this video',
        );
        return;
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.song) {
        throw new Error(data?.error || 'Could not open this song');
      }
      const loaded = normalizeSong(data.song);
      setCachedSongRecord(loaded);
      setCachedSongMeta(loaded.id, extractSongMeta(data));
      hydrateLoaded(loaded, data);
    };

    void loadPublicOrAuthed().catch((err) => {
      if (!mounted || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not open this song');
    });

    return () => {
      mounted = false;
      controller.abort();
    };
  }, [active, kind, song, songId, readAddress, storageKey, isReconnecting]);

  // Auto-fork minted songs before entering the audio editor (preserving similarity range carry-over!)
  useEffect(() => {
    if (kind !== 'editing' || !active || !song?.metadata_cid || !readAddress) return;
    let current = true;
    setError(null);

    void forkVersion(song.id, readAddress)
      .then((forked) => {
        if (!current) return;
        setSong(forked);
        const canon = canonical(readAddress);
        if (canon) {
          queryClient.setQueriesData<Song[]>(
            { queryKey: ['songs', 'creator', canon] },
            (prev) => (Array.isArray(prev) ? [forked, ...prev.filter((item) => item.id !== forked.id)] : prev),
          );
        }
        writeWorkstationSong('editing', forked);
        setSongId(forked.id);
        window.history.replaceState(null, '', editorPath(forked.id));
      })
      .catch((err) => {
        if (current) setError(err instanceof Error ? err.message : 'Could not open a song version');
      });

    return () => {
      current = false;
    };
  }, [kind, active, song, readAddress, queryClient, setSongId]);

  const open = useCallback(
    (target: Song, initialSelection?: SelectionRange) => {
      setError(null);
      setSongId(target.id);
      setSong(target);
      writeWorkstationSong(kind, target);
      if (kind === 'editing') {
        if (
          initialSelection &&
          Number.isFinite(initialSelection.start) &&
          Number.isFinite(initialSelection.end)
        ) {
          writeEditorSelection({
            songId: target.id,
            family: target.family ?? target.id,
            start: initialSelection.start,
            end: initialSelection.end,
          });
        } else {
          clearEditorSelection();
        }
      }
    },
    [kind, setSongId],
  );

  const wasActiveRef = useRef(active);

  const teardownEditingAudio = useCallback(() => {
    if (kind !== 'editing') return;
    bus.release('daw');
    void import('@/lib/daw/engine')
      .then(({ dawEngine }) => {
        dawEngine.stopTransport();
        dawEngine.resetProject();
      })
      .catch((err) => {
        console.warn('[workstation] Failed to stop editor audio engine:', err);
      });
  }, [kind]);

  // Immediately stop audio & free WASM memory whenever leaving /editor
  useEffect(() => {
    if (kind !== 'editing') return;
    if (wasActiveRef.current && !active) {
      teardownEditingAudio();
    }
    wasActiveRef.current = active;
  }, [kind, active, teardownEditingAudio]);

  useEffect(() => {
    if (kind !== 'editing') return;
    return () => {
      if (wasActiveRef.current) {
        teardownEditingAudio();
      }
    };
  }, [kind, teardownEditingAudio]);

  const close = useCallback(() => {
    teardownEditingAudio();
    setSong(null);
    setError(null);
    if (kind === 'video') setSongId(null);
    clearWorkstationSong(kind);
  }, [kind, setSongId, teardownEditingAudio]);

  const update = useCallback(
    (updated: Song) => {
      setSong(updated);
      writeWorkstationSong(kind, updated);
    },
    [kind],
  );

  const reset = useCallback(() => {
    teardownEditingAudio();
    setSong(null);
    setError(null);
  }, [teardownEditingAudio]);

  return {
    song,
    error,
    open,
    close,
    update,
    reset,
    syncFromHistory,
  };
}
