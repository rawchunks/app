import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { draftCanLeave, prepareViews, useGuideOwner } from '@/components/guide/owners';
import type { ManualToolTab } from '@/components/daw/toolbox/toolbox';
import type { Options } from '@/hooks/use-options';
import { api } from '@/lib/api/client';
import { fetchWip, saveWip } from '@/lib/api/editing';
import { keys } from '@/lib/api/keys';
import { fetchSongScore } from '@/lib/daw/client';
import {
  isApplyingHistory,
  isHistoryGestureActive,
  isHydratingFromLoro,
  useDawStore,
} from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { volumeToAutomationNorm } from '@/lib/daw/host';
import { midiHost } from '@/lib/daw/midi';
import { dispatchDawShortcut } from '@/lib/daw/shortcuts';
import { getPhaseLockedGroupIds } from '@/components/daw/clip/stage';
import { secondsPerBar } from '@/lib/daw/snap';
import { interval } from '@/lib/daw/takes';
import type { DAWTrack, Take, TrackType } from '@/lib/daw/types';
import type { LyricsAlignment } from '@/lib/lyrics/api';
import type { Song, Task } from '@/lib/schema';
import { clearWip, readProject, readWip, writeProject, writeWip } from '@/lib/storage/project';
import {
  clearEditorSelection,
  clearWorkstationSong,
  readEditorSelection,
  readWorkstationSong,
  writeWorkstationSong,
} from '@/lib/storage/account';

const deletedSongIds = new Set<string>();

class SongNotFoundError extends Error {
  readonly status = 404;
  constructor(message = 'Song not found') {
    super(message);
    this.name = 'SongNotFoundError';
  }
}

export function isDeletedSong(songId: string): boolean {
  return Boolean(songId && deletedSongIds.has(songId));
}

export function clearDeletedSongMarker(songId?: string): void {
  if (songId) deletedSongIds.delete(songId);
  else deletedSongIds.clear();
}

export function purgeDeletedSongCache(songId: string): void {
  if (!songId) return;
  deletedSongIds.add(songId);
  clearWip(songId);

  if (typeof localStorage !== 'undefined') {
    try {
      const suffix = `:${songId}`;
      const staleKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('project:') && key.endsWith(suffix)) {
          staleKeys.push(key);
        }
      }
      for (const key of staleKeys) {
        localStorage.removeItem(key);
      }

      const rawWorkstation = localStorage.getItem('workstation:editing');
      if (rawWorkstation) {
        let matches = rawWorkstation === songId;
        if (!matches) {
          try {
            const parsed = JSON.parse(rawWorkstation) as { id?: string } | null;
            matches = parsed?.id === songId;
          } catch (err) {
            console.warn('[lifecycle] Invalid workstation cache JSON:', err);
          }
        }
        if (matches) localStorage.removeItem('workstation:editing');
      }
    } catch (err) {
      console.warn('[lifecycle] Could not purge deleted song cache:', err);
    }
  }

  if (readWorkstationSong('editing')?.id === songId) {
    clearWorkstationSong('editing');
  }
  if (readWorkstationSong('video')?.id === songId) {
    clearWorkstationSong('video');
  }
  if (readEditorSelection()?.songId === songId) {
    clearEditorSelection();
  }
}

export function resolveEditorTabQuery(raw: string | null | undefined): ManualToolTab | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (key === 'pattern' || key === 'code') return 'strudel';
  if (
    key === 'mixer' ||
    key === 'keys' ||
    key === 'drums' ||
    key === 'sample' ||
    key === 'dsp' ||
    key === 'history' ||
    key === 'clips' ||
    key === 'spatial'
  ) {
    return key as ManualToolTab;
  }
  return null;
}

export function formatEditorTabQuery(tab: ManualToolTab): string {
  return tab === 'strudel' ? 'pattern' : tab;
}

function hasValidLyricsAlignment(candidate: unknown): candidate is LyricsAlignment {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      Array.isArray((candidate as LyricsAlignment).lines) &&
      (candidate as LyricsAlignment).lines.some((line) => typeof line?.start === 'number'),
  );
}

function prioritizeHistoryTakes(takes: readonly Take[]): Take[] {
  const seen = new Set<string>();
  const ordered: Take[] = [];
  for (const group of [
    takes.filter((t) => t.is_active),
    takes.filter((t) => t.task === 'text2music'),
    takes.filter((t) => t.task === 'extract'),
    takes,
  ]) {
    for (const take of group) {
      if (!seen.has(take.id)) {
        seen.add(take.id);
        ordered.push(take);
      }
    }
  }
  return ordered;
}

function selectInitialAlignment(
  takes: readonly Take[],
  stems: readonly any[] | undefined,
  songUrl?: string | null,
): { alignment: LyricsAlignment | null; source: 'vocals' | 'master' | null } {
  const ordered = prioritizeHistoryTakes(takes);
  const vocalsStemUrl =
    Array.isArray(stems)
      ? (stems.find(
          (s: any) => String(s?.name || s?.stem_type || '').toLowerCase() === 'vocals' && s?.url,
        )?.url ?? null)
      : null;
  const activeMasterUrl =
    ordered.find((t) => t.is_active && (!t.stem_id || t.provenance?.target === 'master'))?.url ??
    songUrl ??
    null;

  const entries: Array<{
    alignment: LyricsAlignment;
    source: 'vocals' | 'master' | null;
    audioUrl: string | null;
  }> = [];

  for (const take of ordered) {
    const params = take.provenance?.parameters as Record<string, any> | undefined;
    const candidate = params?.lyricsAlignment;
    if (!hasValidLyricsAlignment(candidate)) continue;
    const src =
      params?.lyricsAlignmentSource === 'vocals' || params?.lyricsAlignmentSource === 'master'
        ? params.lyricsAlignmentSource
        : null;
    const audioUrl =
      typeof params?.lyricsAlignmentAudioUrl === 'string' && params.lyricsAlignmentAudioUrl
        ? params.lyricsAlignmentAudioUrl
        : null;
    entries.push({ alignment: candidate, source: src, audioUrl });
  }

  if (entries.length === 0) return { alignment: null, source: null };

  // 1. Exact vocals stem audio URL match
  if (vocalsStemUrl) {
    const exactVocals = entries.find((e) => e.audioUrl === vocalsStemUrl);
    if (exactVocals) return { alignment: exactVocals.alignment, source: exactVocals.source ?? 'vocals' };
  }
  // 2. Isolated vocals alignment (e.g. cached vocals-align asset)
  const isolatedVocals = entries.find((e) => e.source === 'vocals');
  if (isolatedVocals) return { alignment: isolatedVocals.alignment, source: 'vocals' };
  // 3. Exact current master URL match
  if (activeMasterUrl) {
    const exactMaster = entries.find((e) => e.audioUrl === activeMasterUrl);
    if (exactMaster) return { alignment: exactMaster.alignment, source: exactMaster.source ?? 'master' };
  }
  // 4. Highest-priority take with valid alignment
  return { alignment: entries[0].alignment, source: entries[0].source };
}

export interface HydrateOptions {
  song: Song;
  readAddress?: string | null;
  accountId?: string | null;
  scopeRef: MutableRefObject<number>;
  sessionRef: MutableRefObject<boolean>;
  wipHydratedRef: MutableRefObject<boolean>;
  lastWipRef: MutableRefObject<Record<string, unknown> | null>;
  pollTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  pendingSelectionRef: MutableRefObject<{ start: number; end: number } | null>;
  onPollLyrics: (songId: string, attempt?: number) => void;
  onHydrateParameters: (patch: { bpm?: number; keyScale?: string; timeSignature?: string }) => void;
  onResetPrompts: () => void;
}

export function useHydrate({
  song,
  readAddress,
  accountId,
  scopeRef,
  sessionRef,
  wipHydratedRef,
  lastWipRef,
  pollTimersRef,
  pendingSelectionRef,
  onPollLyrics,
  onHydrateParameters,
  onResetPrompts,
}: HydrateOptions) {
  const queryClient = useQueryClient();
  const initProject = useDawStore((s) => s.initProject);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const setTakes = useDawStore((s) => s.setTakes);
  const setCommits = useDawStore((s) => s.setCommits);
  const syncStems = useDawStore((s) => s.syncStems);
  const restoreSession = useDawStore((s) => s.restoreSession);
  const activeSongIdRef = useRef<string | null>(null);
  const songRef = useRef(song);
  songRef.current = song;

  const applyPendingSelection = useCallback(
    (clearAfter = false) => {
      const target = pendingSelectionRef.current;
      if (!target) return;
      const st = useDawStore.getState();
      const totalDur = st.duration > 0 ? st.duration : song.duration || 60;
      const clampedStart = Math.max(0, Math.min(totalDur, target.start));
      const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDur, target.end));
      setSelection({
        start: Number(clampedStart.toFixed(3)),
        end: Number(clampedEnd.toFixed(3)),
      });
      dawEngine.seek(clampedStart);
      setPlayhead(clampedStart, true);
      if (clearAfter) {
        pendingSelectionRef.current = null;
      }
    },
    [song.duration, setSelection, setPlayhead, pendingSelectionRef],
  );

  const evictDeletedSong = useCallback(
    (targetId: string) => {
      purgeDeletedSongCache(targetId);
      wipHydratedRef.current = false;
      lastWipRef.current = null;
      for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
      pollTimersRef.current.clear();
      void queryClient.cancelQueries({ queryKey: ['check', targetId] });
      queryClient.removeQueries({ queryKey: ['check', targetId] });
      queryClient.removeQueries({ queryKey: keys.history.song(targetId) });
      queryClient.removeQueries({ queryKey: ['songs', 'score', targetId] });
    },
    [queryClient, wipHydratedRef, lastWipRef, pollTimersRef],
  );

  const loadSongData = useCallback(
    async ({ hydrateWip = true, force = false } = {}) => {
      if (deletedSongIds.has(song.id)) return;
      const effectiveAddress = readAddress || '';
      const storageAddress = accountId || readAddress || 'public';
      const scope = scopeRef.current;

      const fetchAndHydrateRemoteWip = async (): Promise<boolean> => {
        if (!effectiveAddress) return true;
        try {
          const wipRes = await fetchWip(song.id, effectiveAddress);
          if (wipRes.status === 404) {
            evictDeletedSong(song.id);
            return false;
          }
          if (wipRes.ok) {
            const wipData = await wipRes.json();
            if (wipData?.wip && scope === scopeRef.current && useDawStore.getState().songId === song.id) {
              const remoteUpdatedAt = Number(wipData.wip.updatedAt || 0);
              const localUpdatedAt = Number(lastWipRef.current?.updatedAt || 0);
              if (!lastWipRef.current || remoteUpdatedAt >= localUpdatedAt) {
                lastWipRef.current = wipData.wip;
                writeWip(song.id, wipData.wip);
                useDawStore.getState().hydrateWipSnapshot(wipData.wip);
              }
            }
          }
        } catch (err) {
          console.warn('[lifecycle] Non-fatal remote WIP sync error:', err);
        }
        return true;
      };

      // Prefetch editor lyrics in parallel with /history whenever local cache lacks valid alignment
      const preStore = useDawStore.getState();
      const prefetchedLyrics = Boolean(
        song.url &&
          !hasValidLyricsAlignment(preStore.lyricsAlignment) &&
          preStore.lyrics?.trim() !== '[Instrumental]',
      );
      if (prefetchedLyrics) {
        onPollLyrics(song.id);
      }

      try {
        const history = await queryClient.fetchQuery({
          queryKey: keys.history.song(song.id),
          staleTime: force ? 0 : 15_000,
          queryFn: async () => {
            const response = await api.fetch(
              `/api/editing/history/${song.id}`,
              effectiveAddress ? { userAddress: effectiveAddress } : {},
            );
            if (response.status === 404) {
              evictDeletedSong(song.id);
              throw new SongNotFoundError('Song not found');
            }
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Could not load song history');
            deletedSongIds.delete(song.id);
            return result;
          },
        });
        if (scope !== scopeRef.current || useDawStore.getState().songId !== song.id) return;

        setTakes(history.takes);
        setCommits(history.commits);

        const baseTake =
          history.takes.find((t: Take) => t.task === 'text2music') ??
          history.takes.find((t: Take) => t.is_active);
        const initialLyrics =
          history.takes.find((t: Take) => t.is_active && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
          history.takes.find((t: Take) => t.task === 'text2music' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics ??
          history.takes.find((t: Take) => t.task === 'extract' && t.lyrics && t.lyrics !== '[Instrumental]')?.lyrics;
        const { alignment: initialAlignment, source: alignmentSource } = selectInitialAlignment(
          history.takes,
          history.stems,
          song.url,
        );

        const store = useDawStore.getState();
        if (initialAlignment && (force || !hasValidLyricsAlignment(store.lyricsAlignment))) {
          store.setLyricsAlignment(initialAlignment);
        }

        const hasVocalsStem =
          Array.isArray(history.stems) &&
          history.stems.some(
            (s: any) => String(s.name || s.stem_type || '').toLowerCase() === 'vocals' && s.url,
          );
        const hasPlayableAudio =
          Boolean(song.url) ||
          (Array.isArray(history.stems) && history.stems.some((s: any) => Boolean(s?.url))) ||
          (Array.isArray(history.takes) && history.takes.some((t: any) => Boolean(t?.url)));
        const isInstrumentalSong =
          baseTake?.lyrics === '[Instrumental]' ||
          Boolean((baseTake?.provenance?.parameters as Record<string, any> | undefined)?.submitted?.instrumental);
        const shouldUpgradeToVocalsAlignment = Boolean(
          hasVocalsStem && initialAlignment && alignmentSource === 'master',
        );

        if (initialLyrics) {
          if (!useDawStore.getState().lyrics) {
            store.setLyrics(initialLyrics);
          }
          store.setLyricsStatus({ hasExistingLyrics: true, isTranscribingLyrics: false });
          if (
            (!initialAlignment || shouldUpgradeToVocalsAlignment) &&
            !prefetchedLyrics &&
            hasPlayableAudio &&
            !isInstrumentalSong
          ) {
            onPollLyrics(song.id);
          }
        } else if (!prefetchedLyrics && hasPlayableAudio && !isInstrumentalSong) {
          onPollLyrics(song.id);
        }

        if (baseTake?.provenance?.parameters) {
          const rawParams = baseTake.provenance.parameters as Record<string, any>;
          const submitted = (rawParams.submitted ?? rawParams) as Record<string, any>;
          const resolved = (rawParams.resolved ?? {}) as Record<string, any>;
          const explicitSubmittedLang =
            rawParams.submitted?.vocalLanguage ||
            rawParams.submitted?.vocal_language ||
            resolved.language ||
            resolved.vocalLanguage ||
            resolved.vocal_language;
          if (typeof explicitSubmittedLang === 'string' && explicitSubmittedLang && explicitSubmittedLang !== 'unknown') {
            store.setVocalLanguage(explicitSubmittedLang);
          }

          const rawBpm = submitted.bpm ?? resolved.bpm;
          const rawKey =
            submitted.keyScale ??
            submitted.keyscale ??
            submitted.key_scale ??
            resolved.keyScale ??
            resolved.keyscale ??
            resolved.key_scale;
          const rawTimeSig =
            submitted.timeSignature ??
            submitted.time_signature ??
            submitted.timesignature ??
            resolved.timesignature;

          onHydrateParameters({
            ...(rawBpm ? { bpm: Number(rawBpm) } : {}),
            ...(rawKey && String(rawKey).toLowerCase() !== 'n/a' ? { keyScale: String(rawKey) } : {}),
            ...(rawTimeSig ? { timeSignature: String(rawTimeSig) } : {}),
          });

          const baseBpm = Number(rawBpm);
          if (Number.isFinite(baseBpm) && baseBpm > 0 && useDawStore.getState().bpmSource !== 'user') {
            useDawStore.getState().setBpm(baseBpm, 'song');
            dawEngine.setBpm(baseBpm);
          }
        }

        const completed = new Set(history.takes.map((take: Take) => take.provenance?.taskId).filter(Boolean));
        useDawStore.setState((state) => ({
          operations: state.operations.filter((operation) => !completed.has(operation.id)),
        }));
        const wasPlayingBeforeRestore = useDawStore.getState().isPlaying;
        if (!sessionRef.current) {
          restoreSession(history.commits);
          sessionRef.current = true;
        }
        syncStems(history.stems);
        if (effectiveAddress && Array.isArray(history.stemRefreshTasks) && history.stemRefreshTasks.length > 0) {
          useDawStore.getState().watchStemRefreshTasks(song.id, history.stemRefreshTasks, effectiveAddress);
        }
        if (hydrateWip && lastWipRef.current) {
          useDawStore.getState().hydrateWipSnapshot(lastWipRef.current);
        }
        if (hydrateWip) {
          const wipOk = await fetchAndHydrateRemoteWip();
          if (!wipOk || deletedSongIds.has(song.id)) return;
        }
        if (wasPlayingBeforeRestore && !useDawStore.getState().isPlaying) {
          useDawStore.getState().setPlaying(true);
        }
        wipHydratedRef.current = true;
        applyPendingSelection(true);

        const state = useDawStore.getState();
        const latestSong = songRef.current;
        writeProject(
          {
            song: {
              ...latestSong,
              url: state.tracks.find((track) => track.id === 'master')?.clips[0]?.url ?? latestSong.url,
              duration: state.duration,
            },
            ...history,
            session: {
              tracks: state.tracks,
              originals: state.originals,
              operations: state.operations,
              bpm: state.bpm,
            },
          },
          storageAddress,
        );
      } catch (err) {
        if (err instanceof SongNotFoundError || deletedSongIds.has(song.id)) {
          evictDeletedSong(song.id);
          return;
        }
        console.warn('[lifecycle] Failed to load song history:', err);
        if (hydrateWip) {
          const wipOk = await fetchAndHydrateRemoteWip();
          if (!wipOk || deletedSongIds.has(song.id)) return;
        }
        wipHydratedRef.current = true;
        applyPendingSelection(true);
      }
    },
    [
      song.id,
      song.creator,
      song.url,
      readAddress,
      accountId,
      scopeRef,
      sessionRef,
      wipHydratedRef,
      lastWipRef,
      setTakes,
      setCommits,
      syncStems,
      restoreSession,
      queryClient,
      evictDeletedSong,
      onPollLyrics,
      onHydrateParameters,
      applyPendingSelection,
    ],
  );

  // Initialize DAW Engine and Project Store on mount / song change
  useEffect(() => {
    const isNewSong = activeSongIdRef.current !== song.id;
    if (isNewSong) {
      dawEngine.resetProject();
      activeSongIdRef.current = song.id;
      wipHydratedRef.current = false;
      lastWipRef.current = null;
      onResetPrompts();
    } else if (sessionRef.current) {
      return;
    }

    const initialDur = typeof song.duration === 'number' && song.duration > 0 ? song.duration : 60;
    const cached =
      (accountId ? readProject(song.id, accountId) : null) ??
      (readAddress ? readProject(song.id, readAddress) : null) ??
      (song.creator ? readProject(song.id, song.creator) : null) ??
      readProject(song.id, 'public');
    sessionRef.current = Boolean(
      cached?.session || cached?.commits.some((commit) => Array.isArray(commit.timeline_snapshot?.tracks)),
    );
    initProject(song.id, song.title, initialDur, song.url, cached ?? undefined);

    try {
      const parsedLocalWip = readWip(song.id);
      if (parsedLocalWip) {
        lastWipRef.current = parsedLocalWip;
        useDawStore.getState().hydrateWipSnapshot(parsedLocalWip);
      }
    } catch (err) {
      console.warn('[lifecycle] Non-fatal local WIP hydration error:', err);
    }

    if (isNewSong) {
      const parsed = readEditorSelection();
      if (parsed) {
        const matchesTarget =
          parsed.songId === song.id ||
          (Boolean(parsed.family) && (song.family === parsed.family || song.basis === parsed.songId));
        if (matchesTarget) {
          pendingSelectionRef.current = { start: parsed.start, end: parsed.end };
          clearEditorSelection();
        }
      }
    }
    applyPendingSelection(false);

    const master = useDawStore.getState().tracks.find((track) => track.id === 'master')?.clips[0];
    if (master) {
      void dawEngine.loadClip('master', master.id, master.url, master.startTime, master.offset, master.duration);
    }
  }, [
    song.id,
    song.title,
    song.duration,
    song.url,
    song.creator,
    song.family,
    song.basis,
    readAddress,
    accountId,
    initProject,
    applyPendingSelection,
    sessionRef,
    wipHydratedRef,
    lastWipRef,
    pendingSelectionRef,
    onResetPrompts,
  ]);

  useEffect(() => {
    let lastEmitMs = 0;
    let lastSec = -1;
    dawEngine.setTimeCallback((seconds) => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const playing = useDawStore.getState().isPlaying;
      if (!playing || Math.abs(seconds - lastSec) > 0.3 || now - lastEmitMs >= 120) {
        lastEmitMs = now;
        lastSec = seconds;
        setPlayhead(seconds);
      }
    });
  }, [setPlayhead]);

  // Fetch structured SongScore (sections, chords, beats, time signature) via React Query cache
  useEffect(() => {
    if (!song.id || deletedSongIds.has(song.id)) return;
    let cancelled = false;
    const targetSongId = song.id;
    const targetUrl = song.url;
    const scope = scopeRef.current;

    void queryClient
      .fetchQuery({
        queryKey: keys.songs.score(targetSongId, targetUrl),
        staleTime: 300_000,
        queryFn: ({ signal }) => fetchSongScore(targetSongId, signal),
      })
      .then((score) => {
        if (cancelled || scope !== scopeRef.current) return;
        const st = useDawStore.getState();
        if (st.songId !== targetSongId) return;
        st.setSongScore(score);
        if (
          Array.isArray(score.timeSignature) &&
          score.timeSignature[0] >= 2 &&
          score.timeSignature[1] >= 2
        ) {
          useDawStore.setState({ timeSignature: score.timeSignature });
          dawEngine.setTimeSignature(score.timeSignature[0], score.timeSignature[1]);
        }
        if (score.bpm > 0 && st.bpmSource === 'unknown') {
          st.setBpm(score.bpm, 'song');
          dawEngine.setBpm(score.bpm);
        }
        if (score.key && !st.keyScale) {
          useDawStore.setState({ keyScale: score.key });
        }
      })
      .catch((err) => {
        console.warn('[lifecycle] Song score unavailable:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [song.id, song.url, readAddress, scopeRef, queryClient]);

  useEffect(() => {
    return () => {
      activeSongIdRef.current = null;
      dawEngine.resetProject();
      for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
      pollTimersRef.current.clear();
    };
  }, [song.id, pollTimersRef]);

  useEffect(() => {
    void loadSongData();
  }, [loadSongData]);

  return { loadSongData };
}

export interface AutosaveOptions {
  song: Song;
  readAddress?: string | null;
  accountId?: string | null;
  wipHydratedRef: MutableRefObject<boolean>;
  lastWipRef: MutableRefObject<Record<string, unknown> | null>;
}

export function useAutosave({
  song,
  readAddress,
  accountId,
  wipHydratedRef,
  lastWipRef,
}: AutosaveOptions) {
  const songRef = useRef(song);
  songRef.current = song;

  useEffect(() => {
    const songId = song.id;
    const songCreator = song.creator;
    const storageAddress = accountId || readAddress || 'public';
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingHistoryBase: ReturnType<typeof useDawStore.getState> | null = null;
    let dirty = false;

    const persistLocalAndRemote = (
      state: ReturnType<typeof useDawStore.getState>,
      syncRemote = true,
      keepalive = false,
    ) => {
      if (!wipHydratedRef.current || state.songId !== songId || deletedSongIds.has(songId)) return;
      const latestSong = songRef.current;
      const cached =
        (accountId ? readProject(songId, accountId) : null) ??
        (readAddress ? readProject(songId, readAddress) : null) ??
        (songCreator ? readProject(songId, songCreator) : null) ??
        readProject(songId, 'public');
      const masterUrl =
        state.tracks.find((track) => track.id === 'master')?.clips[0]?.url ?? cached?.song.url ?? latestSong.url;
      const updatedSong = { ...(cached?.song ?? latestSong), url: masterUrl, duration: state.duration };
      const updatedStems = (cached?.stems ?? []).map((stem) =>
        stem.name?.toLowerCase() === 'master' || stem.id.startsWith('stem-master') || stem.id.startsWith('stm-master')
          ? { ...stem, url: masterUrl }
          : stem,
      );
      writeProject(
        {
          song: updatedSong,
          stems: updatedStems,
          takes: state.takes,
          commits: state.commits,
          session: {
            tracks: state.tracks,
            originals: state.originals,
            operations: state.operations,
            bpm: state.bpm,
            controlRoom: state.controlRoom,
          },
        },
        storageAddress,
      );

      const savedEditing = readWorkstationSong('editing');
      if (savedEditing?.id === songId) {
        writeWorkstationSong('editing', { ...savedEditing, url: masterUrl, duration: state.duration });
      }

      const wipSnapshot = {
        ...state.buildWipSnapshot(),
        updatedAt: Date.now(),
      };
      lastWipRef.current = wipSnapshot;
      writeWip(songId, wipSnapshot);

      if (syncRemote && readAddress) {
        const body = {
          ...wipSnapshot,
          userAddress: readAddress,
          wip: wipSnapshot,
        };
        const req = keepalive
          ? api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
              method: 'PUT',
              userAddress: readAddress,
              keepalive: true,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            })
          : saveWip(songId, body, readAddress);
        void req
          .then((res) => {
            if (res.status === 404) {
              purgeDeletedSongCache(songId);
              wipHydratedRef.current = false;
              lastWipRef.current = null;
            }
          })
          .catch((err) => {
            console.warn('[lifecycle] Remote WIP autosave failed:', err);
          });
      }
    };

    const opsStatusSignature = (ops: ReturnType<typeof useDawStore.getState>['operations']): string =>
      ops.map((op) => `${op.id}:${op.status}`).join('|');

    const cancelPendingPassiveHistory = () => {
      if (historyTimer) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
      pendingHistoryBase = null;
    };

    const unsub = useDawStore.subscribe((state, previous) => {
      if (!wipHydratedRef.current || state.songId !== songId) return;
      if (
        isHydratingFromLoro() ||
        isApplyingHistory() ||
        isHistoryGestureActive() ||
        state.past !== previous.past ||
        state.future !== previous.future
      ) {
        cancelPendingPassiveHistory();
      } else if (
        state.tracks !== previous.tracks ||
        state.bpm !== previous.bpm ||
        state.originals !== previous.originals ||
        state.sectionEdits !== previous.sectionEdits ||
        state.automationLanes !== previous.automationLanes ||
        state.modRoutes !== previous.modRoutes ||
        state.auxReturns !== previous.auxReturns ||
        state.auxBuses !== previous.auxBuses ||
        state.tempoMap !== previous.tempoMap ||
        state.meterMap !== previous.meterMap ||
        state.markers !== previous.markers ||
        state.vcaGroups !== previous.vcaGroups ||
        state.modMacros !== previous.modMacros ||
        state.modSources !== previous.modSources ||
        state.globalModRoutes !== previous.globalModRoutes ||
        state.midiMappings !== previous.midiMappings ||
        state.metronomeEnabled !== previous.metronomeEnabled ||
        state.countInBars !== previous.countInBars ||
        state.dimSolo !== previous.dimSolo ||
        state.monoMaster !== previous.monoMaster ||
        state.controlRoom !== previous.controlRoom
      ) {
        if (!pendingHistoryBase) pendingHistoryBase = previous;
        if (historyTimer) clearTimeout(historyTimer);
        historyTimer = setTimeout(() => {
          const base = pendingHistoryBase;
          pendingHistoryBase = null;
          historyTimer = null;
          if (
            base &&
            wipHydratedRef.current &&
            !isHydratingFromLoro() &&
            !isApplyingHistory() &&
            !isHistoryGestureActive() &&
            useDawStore.getState().songId === songId
          ) {
            useDawStore.getState().recordPassiveHistory(base);
          }
        }, 220);
      }
      const opsChanged =
        state.operations !== previous.operations &&
        opsStatusSignature(state.operations) !== opsStatusSignature(previous.operations);
      if (
        state.tracks !== previous.tracks ||
        state.takes !== previous.takes ||
        state.commits !== previous.commits ||
        opsChanged ||
        state.originals !== previous.originals ||
        state.bpm !== previous.bpm ||
        state.sectionEdits !== previous.sectionEdits ||
        state.automationLanes !== previous.automationLanes ||
        state.modRoutes !== previous.modRoutes ||
        state.auxReturns !== previous.auxReturns ||
        state.auxBuses !== previous.auxBuses ||
        state.tempoMap !== previous.tempoMap ||
        state.meterMap !== previous.meterMap ||
        state.markers !== previous.markers ||
        state.vcaGroups !== previous.vcaGroups ||
        state.modMacros !== previous.modMacros ||
        state.modSources !== previous.modSources ||
        state.globalModRoutes !== previous.globalModRoutes ||
        state.midiMappings !== previous.midiMappings ||
        state.metronomeEnabled !== previous.metronomeEnabled ||
        state.countInBars !== previous.countInBars ||
        state.dimSolo !== previous.dimSolo ||
        state.monoMaster !== previous.monoMaster ||
        state.controlRoom !== previous.controlRoom
      ) {
        dirty = true;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveTimer = null;
          dirty = false;
          persistLocalAndRemote(useDawStore.getState(), Boolean(readAddress), false);
        }, 500);
      }
    });

    const handleFlush = () => {
      if (!dirty) return;
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      dirty = false;
      persistLocalAndRemote(useDawStore.getState(), Boolean(readAddress), true);
    };
    window.addEventListener('pagehide', handleFlush);
    window.addEventListener('beforeunload', handleFlush);

    return () => {
      window.removeEventListener('pagehide', handleFlush);
      window.removeEventListener('beforeunload', handleFlush);
      if (historyTimer) {
        clearTimeout(historyTimer);
        historyTimer = null;
      }
      pendingHistoryBase = null;
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        if (dirty) {
          dirty = false;
          persistLocalAndRemote(useDawStore.getState(), Boolean(readAddress), true);
        }
      }
      unsub();
    };
  }, [song.id, song.creator, readAddress, accountId, wipHydratedRef, lastWipRef]);
}

export function useSchedule() {
  useEffect(() => {
    type SynthSnap = {
      type: DAWTrack['type'];
      instrumentKind: DAWTrack['instrumentKind'];
      mounted: boolean | undefined;
      muted: boolean | undefined;
      solo: boolean | undefined;
      activeVersionId: string | undefined;
      notes: DAWTrack['pianoRollNotes'];
      midiNotes: DAWTrack['midiNotes'];
      voices: DAWTrack['sequencerVoices'];
      drumPattern: DAWTrack['drumPattern'];
      code: DAWTrack['strudelCode'];
      patternCode: DAWTrack['patternCode'];
      samplerZones: DAWTrack['samplerZones'];
      devices: DAWTrack['devices'];
    };
    const lastScheduled = new Map<string, SynthSnap>();

    const syncSynthTracks = (tracks: readonly DAWTrack[]) => {
      const seenIds = new Set<string>();
      for (const track of tracks) {
        if (
          track.type !== 'pianoroll' &&
          track.type !== 'sequencer' &&
          track.type !== 'strudel' &&
          !track.instrumentKind
        ) {
          continue;
        }
        seenIds.add(track.id);
        const muted = track.mixer?.muted ?? track.muted;
        const solo = track.mixer?.solo ?? track.solo;
        const prev = lastScheduled.get(track.id);
        if (
          prev &&
          prev.type === track.type &&
          prev.instrumentKind === track.instrumentKind &&
          prev.mounted === track.mounted &&
          prev.muted === muted &&
          prev.solo === solo &&
          prev.activeVersionId === track.activeVersionId &&
          prev.notes === track.pianoRollNotes &&
          prev.midiNotes === track.midiNotes &&
          prev.voices === track.sequencerVoices &&
          prev.drumPattern === track.drumPattern &&
          prev.code === track.strudelCode &&
          prev.patternCode === track.patternCode &&
          prev.samplerZones === track.samplerZones &&
          prev.devices === track.devices
        ) {
          continue;
        }
        lastScheduled.set(track.id, {
          type: track.type,
          instrumentKind: track.instrumentKind,
          mounted: track.mounted,
          muted,
          solo,
          activeVersionId: track.activeVersionId,
          notes: track.pianoRollNotes,
          midiNotes: track.midiNotes,
          voices: track.sequencerVoices,
          drumPattern: track.drumPattern,
          code: track.strudelCode,
          patternCode: track.patternCode,
          samplerZones: track.samplerZones,
          devices: track.devices,
        });
        dawEngine.scheduleTrack(track);
      }
      for (const id of lastScheduled.keys()) {
        if (!seenIds.has(id)) lastScheduled.delete(id);
      }
    };

    syncSynthTracks(useDawStore.getState().tracks);
    return useDawStore.subscribe((state, prev) => {
      if (state.tracks !== prev.tracks) {
        syncSynthTracks(state.tracks);
      }
    });
  }, []);
}

export interface ShortcutsOptions {
  songDuration?: number;
  selectedTrackId: string;
  onUndo: () => void;
  onRedo: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: (overlay?: boolean) => void;
  onDelete: () => void;
  onOpenCommit: () => void;
  onTogglePlay: () => void;
  onAuditionSelection: () => void;
  onToggleLoop: () => void;
  onReturnToZero: () => void;
  onEditSection: () => void;
  onToggleHelp: () => void;
  onTogglePalette?: () => void;
}

const EFFECTS_GUIDE_STEPS: ReadonlySet<string> = new Set(['X1', 'X2', 'X3', 'X4', 'X5']);

export function useShortcuts(options: ShortcutsOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const opts = optionsRef.current;
      const st = useDawStore.getState();

      // Cmd/Ctrl+K: Toggle centered Command Palette
      if (
        !e.defaultPrevented &&
        !e.isComposing &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key.toLowerCase() === 'k' || e.code === 'KeyK')
      ) {
        if (opts.onTogglePalette) {
          e.preventDefault();
          opts.onTogglePalette();
          return;
        }
      }

      dispatchDawShortcut(e, {
        onUndo: opts.onUndo,
        onRedo: opts.onRedo,
        onCut: opts.onCut,
        onCopy: opts.onCopy,
        onPaste: opts.onPaste,
        onDelete: opts.onDelete,
        onSave: opts.onOpenCommit,
        onSelectAll: () => {
          const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
          st.setSelection({ start: 0, end: Number(totalDur.toFixed(3)) });
        },
        onTogglePlay: opts.onTogglePlay,
        onAuditionSelection: opts.onAuditionSelection,
        onToggleLoop: opts.onToggleLoop,
        onReturnToZero: opts.onReturnToZero,
        onToggleMetronome: () => {
          st.toggleMetronome();
          const enabled = useDawStore.getState().metronomeEnabled;
          toast.message(enabled ? 'Metronome Click On' : 'Metronome Click Off');
        },
        onToggleRecord: () => {
          if (dawEngine.isRecording()) {
            void dawEngine.stopRecording().catch((err: unknown) => {
              toast.error(sanitizeUiError(err, 'Could not stop recording'));
            });
          } else {
            const armed = st.tracks.filter((t) => t.id !== 'master' && Boolean(t.armed ?? t.recordArmed));
            if (armed.length === 0) {
              const targetId =
                opts.selectedTrackId && opts.selectedTrackId !== 'master'
                  ? opts.selectedTrackId
                  : st.tracks.find((t) => t.id !== 'master')?.id;
              if (targetId) {
                st.toggleTrackArm(targetId, true);
              }
            }
            void dawEngine.startRecording({ countInBars: st.countInBars }).catch((err: unknown) => {
              toast.error(sanitizeUiError(err, 'Could not start recording'));
            });
          }
        },
        onSplitClip: () => {
          const targetId = opts.selectedTrackId || st.selectedTrackId || 'master';
          const track = st.tracks.find((t) => t.id === targetId);
          const tSec = Number((dawEngine.getCurrentTime() || st.playhead || 0).toFixed(3));
          const clip = track?.clips.find((c) => tSec > c.startTime + 0.04 && tSec < c.startTime + c.duration - 0.04);
          if (track && clip) {
            const splitRes = st.splitClipAt(track.id, clip.id, tSec);
            if (splitRes) {
              const lockedIds = getPhaseLockedGroupIds();
              let groupSplits = 0;
              if (lockedIds.includes(track.id)) {
                for (const peerId of lockedIds) {
                  if (peerId === track.id) continue;
                  if (st.splitClipAt(peerId, null, tSec)) {
                    groupSplits += 1;
                  }
                }
              }
              toast.success(
                groupSplits > 0
                  ? `Phase-locked split (${groupSplits + 1} tracks) at ${tSec.toFixed(1)}s`
                  : `Split ${track.name} at ${tSec.toFixed(1)}s`,
              );
            }
          } else {
            toast.info('Place playhead inside a clip to split');
          }
        },
        onToggleAutomation: () => {
          const next = !st.automationVisible;
          st.setAutomationVisible(next);
          if (next) {
            st.setStageTool('select');
            const targetId = opts.selectedTrackId || st.selectedTrackId || 'master';
            const exists = st.automationLanes.some(
              (l) => l.trackId === targetId && l.param === 'volume',
            );
            if (!exists) {
              const track = st.tracks.find((t) => t.id === targetId);
              const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
              const initNorm = Number(
                volumeToAutomationNorm(track?.mixer?.volume ?? track?.volume ?? 1).toFixed(3),
              );
              st.upsertAutomationLane({
                id: `auto-${targetId}-volume`,
                trackId: targetId,
                param: 'volume',
                mode: track?.autoMode ?? 'read',
                visible: true,
                trimOffset: 0,
                trimDb: 0,
                points: [
                  { id: 'pt-start', time: 0, value: initNorm },
                  { id: 'pt-end', time: Number(totalDur.toFixed(2)), value: initNorm },
                ],
              });
            }
          }
        },
        onCaptureAutomation: () => {
          const targetId = opts.selectedTrackId || st.selectedTrackId || 'master';
          const tSec = Number((dawEngine.getCurrentTime() || st.playhead || 0).toFixed(3));
          st.captureAutomationSnapshot(targetId, tSec);
          const trackName = st.tracks.find((t) => t.id === targetId)?.name ?? 'Track';
          toast.success(`Captured ${trackName} automation at ${tSec.toFixed(1)}s`);
        },
        onNudgePlayhead: (dir, coarse) => {
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
          const beatSec = 60 / activeBpm;
          const barSec = secondsPerBar(activeBpm, st.timeSignature);
          const step = coarse ? barSec : beatSec;
          const next = Math.max(0, Math.min(totalDur, st.playhead + dir * step));
          dawEngine.seek(next);
          st.setPlayhead(next, true);
        },
        onNudgeSelection: (dir, coarse) => {
          if (!st.selection) return;
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
          const beatSec = 60 / activeBpm;
          const barSec = secondsPerBar(activeBpm, st.timeSignature);
          const step = coarse ? barSec : beatSec;
          const span = Math.max(0.5, st.selection.end - st.selection.start);
          const nextStart = Math.max(
            0,
            Math.min(Math.max(0, totalDur - span), st.selection.start + dir * step),
          );
          const nextEnd = Math.min(totalDur, nextStart + span);
          st.setSelection({
            start: Number(nextStart.toFixed(3)),
            end: Number(nextEnd.toFixed(3)),
          });
        },
        onToggleMute: () => {
          const targetId = opts.selectedTrackId || 'master';
          const track = st.tracks.find((t) => t.id === targetId);
          if (track) {
            const currentMuted = track.mixer?.muted ?? track.muted ?? false;
            st.updateTrackMixer(targetId, { muted: !currentMuted });
          }
        },
        onToggleSolo: () => {
          const targetId = opts.selectedTrackId || 'master';
          const track = st.tracks.find((t) => t.id === targetId);
          if (track) {
            const currentSolo = track.mixer?.solo ?? track.solo ?? false;
            st.updateTrackMixer(targetId, { solo: !currentSolo });
          }
        },
        onEditSection: opts.onEditSection,
        onClearSelection: () => st.setSelection(null),
        onExitTool: () => {
          let exited = false;
          if (midiHost.getLearnTarget()) {
            midiHost.cancelLearn();
            exited = true;
          }
          if (st.stageTool !== 'select') {
            st.setStageTool('select');
            exited = true;
          }
          if (st.spectralViewMode !== 'wave' || st.spectralMode !== 'wave' || st.spectralDeltaAudition) {
            dawEngine.stopAuditionBuffer();
            st.setSpectralDeltaAudition(false);
            st.setSpectralViewMode('wave');
            exited = true;
          }
          return exited;
        },
        onToggleHelp: opts.onToggleHelp,
        hasSelection: () => {
          const sel = useDawStore.getState().selection;
          return Boolean(sel && sel.end > sel.start + 0.01);
        },
        hasClipboard: () => Boolean(useDawStore.getState().clipboard?.clips.length),
      });
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}

export interface CommandsOptions {
  songDuration?: number;
  setActiveTool: Dispatch<SetStateAction<ManualToolTab>>;
  setMobileFocus: Dispatch<SetStateAction<'toolbox' | 'studio'>>;
  setTask: Dispatch<SetStateAction<Task>>;
  promptInputRef: RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
}

export function useCommands({
  songDuration,
  setActiveTool,
  setMobileFocus,
  setTask,
  promptInputRef,
}: CommandsOptions) {
  const loop = useDawStore((s) => s.loop);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const setPlaying = useDawStore((s) => s.setPlaying);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setLoop = useDawStore((s) => s.setLoop);
  const setSelection = useDawStore((s) => s.setSelection);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const storeUndo = useDawStore((s) => s.undo);
  const storeRedo = useDawStore((s) => s.redo);
  const storeCarveSelection = useDawStore((s) => s.carveSelection);
  const storeCopySelection = useDawStore((s) => s.copySelection);
  const storeCutSelection = useDawStore((s) => s.cutSelection);
  const storePasteClipboard = useDawStore((s) => s.pasteClipboard);

  const handleUndo = useCallback(() => {
    if (storeUndo()) toast.message('Undone');
  }, [storeUndo]);

  const handleRedo = useCallback(() => {
    if (storeRedo()) toast.message('Redone');
  }, [storeRedo]);

  const handleCutSegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCutSelection()) toast.success(`Cut ${(sel.end - sel.start).toFixed(1)}s segment`);
  }, [storeCutSelection]);

  const handleCopySegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCopySelection()) toast.success(`Copied ${(sel.end - sel.start).toFixed(1)}s segment`);
  }, [storeCopySelection]);

  const handlePasteSegment = useCallback(
    (overlay = true) => {
      const clip = useDawStore.getState().clipboard;
      if (!clip) {
        toast.info('Clipboard is empty');
        return;
      }
      if (storePasteClipboard(undefined, undefined, overlay)) {
        toast.success(`Pasted ${clip.duration.toFixed(1)}s layer`);
      }
    },
    [storePasteClipboard],
  );

  const handleDeleteSegment = useCallback(() => {
    const sel = useDawStore.getState().selection;
    if (!sel || sel.end <= sel.start + 0.01) {
      toast.info('Select a timeline segment first');
      return;
    }
    if (storeCarveSelection()) toast.success(`Deleted ${(sel.end - sel.start).toFixed(1)}s segment`);
  }, [storeCarveSelection]);

  const handleTogglePlay = useCallback(async () => {
    const state = useDawStore.getState();
    if (state.isPlaying) {
      dawEngine.pauseTransport();
      setPlaying(false);
      return;
    }
    try {
      const sel =
        state.selection && state.selection.end > state.selection.start + 0.05
          ? state.selection
          : null;

      if (sel) {
        const cur = dawEngine.getCurrentTime();
        const insideSelection = cur >= sel.start - 0.05 && cur < sel.end - 0.1;
        if (!insideSelection) {
          setPlayhead(sel.start, true);
        }
        if (state.loop) {
          dawEngine.setLoop(true, sel.start, sel.end);
        }
        dawEngine.clearAuditionFilter();
        await dawEngine.audition.auditionSelection(
          sel.start,
          sel.end,
          'master',
          state.loop,
          true,
        );
        return;
      }

      dawEngine.clearAuditionFilter();
      await dawEngine.startTransport(false);
    } catch (error) {
      setPlaying(false);
      toast.error(sanitizeUiError(error, 'Could not play the arrangement'));
    }
  }, [setPlaying, setPlayhead]);

  const handleStop = useCallback(() => {
    dawEngine.stopTransport();
    setPlaying(false);
    setPlayhead(0);
  }, [setPlaying, setPlayhead]);

  const handleReturnToZero = useCallback(() => {
    dawEngine.seek(0);
    setPlayhead(0, true);
  }, [setPlayhead]);

  const handleToggleLoop = useCallback(() => {
    const nextLoop = !loop;
    setLoop(nextLoop);
    if (selection) {
      dawEngine.setLoop(nextLoop, selection.start, selection.end);
    } else {
      dawEngine.setLoop(nextLoop, 0, duration > 0 ? duration : songDuration || 60);
    }
  }, [loop, selection, duration, songDuration, setLoop]);

  const handleAuditionSelection = useCallback(() => {
    const st = useDawStore.getState();
    const sel = st.selection;
    if (sel && sel.end > sel.start + 0.05) {
      void dawEngine.audition
        .auditionSelection(sel.start, sel.end, st.selectedTrackId || 'master', false)
        .catch((error) => toast.error(sanitizeUiError(error, 'Could not play the section')));
    }
  }, []);

  const handleEditSection = useCallback(() => {
    if (useDawStore.getState().selection) {
      setTask('edit');
      useDawStore.getState().setActiveRightTab('create');
      setMobileFocus('studio');
      requestAnimationFrame(() => {
        promptInputRef.current?.focus();
        promptInputRef.current?.select();
      });
    } else {
      toast.error('Select a region on the timeline first to edit');
    }
  }, [setTask, setMobileFocus, promptInputRef]);

  const handleCreateInstrumentTrack = useCallback(
    (kind: 'keys' | 'drums' | 'pattern' | 'sampler', name?: string) => {
      const store = useDawStore.getState();
      const created = store.addInstrumentTrack(kind, name);
      setSelectedTrackId(created.id);
      if (kind === 'keys') setActiveTool('keys');
      else if (kind === 'drums') setActiveTool('drums');
      else if (kind === 'pattern') setActiveTool('strudel');
      else setActiveTool('sample');
      store.setActiveWorkbenchTab('instruments');
      setMobileFocus('toolbox');
      return created;
    },
    [setSelectedTrackId, setActiveTool, setMobileFocus],
  );

  const handleAddTrack = useCallback(
    (type: TrackType, options?: { createNew?: boolean; name?: string }) => {
      const store = useDawStore.getState();
      if (type === 'pianoroll' || type === 'sequencer' || type === 'strudel') {
        const kind =
          type === 'pianoroll' ? 'keys' : type === 'sequencer' ? 'drums' : 'pattern';
        if (options?.createNew) {
          handleCreateInstrumentTrack(kind, options.name);
          return;
        }
        const matchesType = (t: DAWTrack) => t.type === type || t.instrumentKind === kind;
        const currentSelected = store.tracks.find(
          (t) => t.id === store.selectedTrackId && matchesType(t),
        );
        const existing = currentSelected ?? store.tracks.find(matchesType);
        if (existing) setSelectedTrackId(existing.id);
        if (type === 'pianoroll') setActiveTool('keys');
        else if (type === 'sequencer') setActiveTool('drums');
        else setActiveTool('strudel');
        store.setActiveWorkbenchTab('instruments');
      } else if (type === 'sample') {
        if (options?.createNew) {
          handleCreateInstrumentTrack('sampler', options.name);
          return;
        }
        const matchesSample = (t: DAWTrack) =>
          (t.type === 'sample' || t.instrumentKind === 'sampler') && !t.activeTakeId;
        const currentSelected = store.tracks.find(
          (t) => t.id === store.selectedTrackId && matchesSample(t),
        );
        const existing = currentSelected ?? store.tracks.find(matchesSample);
        if (existing) setSelectedTrackId(existing.id);
        setActiveTool('sample');
        store.setActiveWorkbenchTab('instruments');
      } else {
        const created = addTrack(type, options?.name);
        setSelectedTrackId(created.id);
      }
      setMobileFocus('toolbox');
    },
    [addTrack, handleCreateInstrumentTrack, setSelectedTrackId, setActiveTool, setMobileFocus],
  );

  const handleSelectTrack = useCallback(
    (trackId: string) => {
      setSelectedTrackId(trackId);
      if (trackId === 'master') return;
      const st = useDawStore.getState();
      const selectedTake = st.takes.find((t) => t.id === trackId);
      if (selectedTake && selectedTake.url) {
        const mounted = st.tracks.find((track) => track.id === trackId && track.id === track.activeTakeId);
        const region = mounted?.clips.length
          ? {
              start: Math.min(...mounted.clips.map((clip) => clip.startTime)),
              end: Math.max(...mounted.clips.map((clip) => clip.startTime + clip.duration)),
            }
          : interval(selectedTake, st.duration);
        if (region && (!st.selection || st.selection.start < region.start || st.selection.end > region.end)) {
          setSelection(region);
        }
      }
    },
    [setSelectedTrackId, setSelection],
  );

  return {
    handleUndo,
    handleRedo,
    handleCutSegment,
    handleCopySegment,
    handlePasteSegment,
    handleDeleteSegment,
    handleTogglePlay,
    handleStop,
    handleReturnToZero,
    handleToggleLoop,
    handleAuditionSelection,
    handleEditSection,
    handleAddTrack,
    handleCreateInstrumentTrack,
    handleSelectTrack,
  };
}

export interface EditorGuideOptions {
  songId: string;
  mobileFocus: 'toolbox' | 'studio';
  setMobileFocus: Dispatch<SetStateAction<'toolbox' | 'studio'>>;
  activeTool: ManualToolTab;
  setActiveTool: Dispatch<SetStateAction<ManualToolTab>>;
  task: Task;
  setTask: Dispatch<SetStateAction<Task>>;
  selectedQuality: string;
  setSelectedQuality: Dispatch<SetStateAction<string>>;
  isCommitModalOpen: boolean;
  setIsCommitModalOpen: Dispatch<SetStateAction<boolean>>;
  selection: { start: number; end: number } | null;
  editing?: Options['editing'];
}

export function useEditorGuide({
  songId,
  mobileFocus,
  setMobileFocus,
  activeTool,
  setActiveTool,
  task,
  setTask,
  selectedQuality,
  setSelectedQuality,
  isCommitModalOpen,
  setIsCommitModalOpen,
  selection,
  editing,
}: EditorGuideOptions) {
  const guideView = { mobileFocus, activeTool, task, selectedQuality, isCommitModalOpen };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'editor',
    scope: songId,
    handles: (step) =>
      step.id.startsWith('E') ||
      step.id.startsWith('I') ||
      step.id.startsWith('T') ||
      step.id.startsWith('R') ||
      step.id.startsWith('H') ||
      ['keys', 'drums', 'code', 'sample', 'fx', 'mixer'].includes(step.owner),
    prepare: ({ step, bind }) => {
      const patch: Partial<typeof guideView> = {};
      const effectsStep = EFFECTS_GUIDE_STEPS.has(step.id);
      const entryView = effectsStep
        ? {
            ...guideView,
            activeTool: bind('effects-entry-tool', activeTool) as ManualToolTab,
            mobileFocus: bind('effects-entry-panel', mobileFocus) as typeof mobileFocus,
          }
        : guideView;
      patch.mobileFocus = step.owner === 'ai' || step.id === 'E4' ? 'studio' : 'toolbox';
      const tool = ({
        keys: 'keys',
        drums: 'drums',
        code: 'strudel',
        sample: 'sample',
        fx: 'dsp',
        mixer: 'mixer',
      } as const)[step.owner as 'keys'];
      if (tool) patch.activeTool = tool;
      if (step.id === 'X5' && !document.querySelector('[data-guide="fx.module.sculpt"].active-module')) {
        patch.activeTool = 'mixer';
      }
      if (step.id === 'T3' || step.id === 'H3') patch.activeTool = 'history';
      const operation = ({
        I3: 'edit',
        I4: 'lego',
        I5: 'extend',
        I6: 'complete',
        I7: 'remix',
        I8: 'extract',
      } as const)[step.id as 'I3'];
      if (operation && !(step.id === 'I3' && !selection)) {
        patch.task = operation;
        const modes = editing?.tasks.find((action) => action.id === operation)?.modes;
        if (modes?.length && !modes.includes(selectedQuality)) patch.selectedQuality = modes[0];
      }
      if (step.id === 'H2') patch.isCommitModalOpen = true;
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          mobileFocus: setMobileFocus,
          activeTool: setActiveTool,
          task: setTask,
          selectedQuality: setSelectedQuality,
          isCommitModalOpen: setIsCommitModalOpen,
        },
        patch,
        entryView,
      );
      return {
        ...result,
        canLeave: () => draftCanLeave('commit'),
        leave: (next) => {
          if (effectsStep && next && EFFECTS_GUIDE_STEPS.has(next.id)) return;
          if (draftCanLeave('commit')) result.leave?.();
        },
      };
    },
  });
}
