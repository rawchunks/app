import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { draftCanLeave, prepareViews, useGuideOwner } from '@/components/guide/owners';
import type { ManualToolTab } from '@/components/daw/toolbox/toolbox';
import type { Options } from '@/hooks/use-options';
import { api } from '@/lib/api/client';
import { fetchWip, saveWip } from '@/lib/api/editing';
import { fetchSongScore } from '@/lib/daw/client';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dispatchDawShortcut } from '@/lib/daw/shortcuts';
import { interval } from '@/lib/daw/takes';
import type { Take, TrackType } from '@/lib/daw/types';
import type { Song, Task } from '@/lib/schema';
import { readProject, readWip, writeProject, writeWip } from '@/lib/storage/project';
import {
  clearEditorSelection,
  readEditorSelection,
  readWorkstationSong,
  writeWorkstationSong,
} from '@/lib/storage/account';

export interface HydrateOptions {
  song: Song;
  readAddress?: string | null;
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

  const loadSongData = useCallback(
    async ({ hydrateWip = true } = {}) => {
      const effectiveAddress = readAddress || song.creator || '';
      const storageAddress = readAddress || song.creator || 'public';
      const scope = scopeRef.current;

      const fetchAndHydrateRemoteWip = async () => {
        try {
          const wipRes = await fetchWip(song.id, effectiveAddress || undefined);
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
        } catch {
          // Non-fatal remote WIP sync error
        }
      };

      try {
        const history = await queryClient.fetchQuery({
          queryKey: ['history', song.id, effectiveAddress || 'public'],
          staleTime: 0,
          queryFn: async () => {
            const response = await api.fetch(
              `/api/editing/history/${song.id}`,
              effectiveAddress ? { userAddress: effectiveAddress } : {},
            );
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Could not load song history');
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
        const initialAlignment =
          history.takes
            .map((t: Take) => (t.provenance?.parameters as Record<string, any> | undefined)?.lyricsAlignment)
            .find((a: any) => a && Array.isArray(a.lines) && a.lines.some((l: any) => typeof l?.start === 'number')) ??
          null;
        const alignmentSource =
          history.takes
            .map((t: Take) => (t.provenance?.parameters as Record<string, any> | undefined)?.lyricsAlignmentSource)
            .find((s: any) => s === 'vocals' || s === 'master') ?? null;

        const store = useDawStore.getState();
        if (initialAlignment) {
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
          if ((!initialAlignment || shouldUpgradeToVocalsAlignment) && hasPlayableAudio && !isInstrumentalSong) {
            onPollLyrics(song.id);
          }
        } else if (hasPlayableAudio && !isInstrumentalSong) {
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
        if (Array.isArray(history.stemRefreshTasks) && history.stemRefreshTasks.length > 0) {
          useDawStore.getState().watchStemRefreshTasks(song.id, history.stemRefreshTasks, effectiveAddress);
        }
        if (hydrateWip && lastWipRef.current) {
          useDawStore.getState().hydrateWipSnapshot(lastWipRef.current);
        }
        if (hydrateWip) await fetchAndHydrateRemoteWip();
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
      } catch {
        if (hydrateWip) await fetchAndHydrateRemoteWip();
        wipHydratedRef.current = true;
        applyPendingSelection(true);
      }
    },
    [
      song.id,
      song.creator,
      song.url,
      readAddress,
      scopeRef,
      sessionRef,
      wipHydratedRef,
      lastWipRef,
      setTakes,
      setCommits,
      syncStems,
      restoreSession,
      queryClient,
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
    } catch {
      // Non-fatal local WIP error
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

  // Fetch structured SongScore (sections, chords, beats, time signature) on mount / song change
  useEffect(() => {
    if (!song.id) return;
    const ctrl = new AbortController();
    const targetSongId = song.id;
    const scope = scopeRef.current;

    void fetchSongScore(targetSongId, ctrl.signal)
      .then((score) => {
        if (ctrl.signal.aborted || scope !== scopeRef.current) return;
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
      .catch(() => {
        // Non-fatal: song may not have completed musical analysis yet
      });

    return () => {
      ctrl.abort();
    };
  }, [song.id, scopeRef]);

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
  wipHydratedRef: MutableRefObject<boolean>;
  lastWipRef: MutableRefObject<Record<string, unknown> | null>;
}

export function useAutosave({ song, readAddress, wipHydratedRef, lastWipRef }: AutosaveOptions) {
  const songRef = useRef(song);
  songRef.current = song;

  useEffect(() => {
    const songId = song.id;
    const songCreator = song.creator;
    const storageAddress = readAddress || songCreator || 'public';
    let saveTimer: ReturnType<typeof setTimeout> | null = null;

    const persistLocalAndRemote = (
      state: ReturnType<typeof useDawStore.getState>,
      syncRemote = true,
      keepalive = false,
    ) => {
      if (!wipHydratedRef.current || state.songId !== songId) return;
      const latestSong = songRef.current;
      const cached =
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

      if (syncRemote) {
        const body = {
          ...wipSnapshot,
          userAddress: storageAddress,
          wip: wipSnapshot,
        };
        const req = keepalive
          ? api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
              method: 'PUT',
              ...(readAddress ? { userAddress: readAddress } : {}),
              keepalive: true,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            })
          : saveWip(songId, body, readAddress || undefined);
        void req.catch(() => {});
      }
    };

    const unsub = useDawStore.subscribe((state, previous) => {
      if (!wipHydratedRef.current || state.songId !== songId) return;
      if (
        state.tracks !== previous.tracks ||
        state.bpm !== previous.bpm ||
        state.originals !== previous.originals ||
        state.sectionEdits !== previous.sectionEdits ||
        state.masterEq !== previous.masterEq ||
        state.automationLanes !== previous.automationLanes ||
        state.modRoutes !== previous.modRoutes
      ) {
        useDawStore.getState().recordPassiveHistory(previous);
      }
      if (
        state.tracks !== previous.tracks ||
        state.takes !== previous.takes ||
        state.commits !== previous.commits ||
        state.operations !== previous.operations ||
        state.originals !== previous.originals ||
        state.bpm !== previous.bpm ||
        state.sectionEdits !== previous.sectionEdits ||
        state.masterEq !== previous.masterEq ||
        state.automationLanes !== previous.automationLanes ||
        state.modRoutes !== previous.modRoutes
      ) {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveTimer = null;
          persistLocalAndRemote(useDawStore.getState(), true, false);
        }, 500);
      }
    });

    const handleFlush = () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      persistLocalAndRemote(useDawStore.getState(), true, true);
    };
    window.addEventListener('pagehide', handleFlush);
    window.addEventListener('beforeunload', handleFlush);

    return () => {
      window.removeEventListener('pagehide', handleFlush);
      window.removeEventListener('beforeunload', handleFlush);
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        persistLocalAndRemote(useDawStore.getState(), true, true);
      }
      unsub();
    };
  }, [song.id, song.creator, readAddress, wipHydratedRef, lastWipRef]);
}

export function useSchedule() {
  const tracks = useDawStore((s) => s.tracks);
  const lastScheduledSynthRef = useRef<Map<string, string>>(new Map());

  const synthScheduleSignature = useMemo(
    () =>
      tracks
        .filter((t) => t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel')
        .map((t) =>
          JSON.stringify({
            id: t.id,
            type: t.type,
            mounted: t.mounted,
            muted: t.mixer?.muted ?? t.muted,
            solo: t.mixer?.solo ?? t.solo,
            activeVersionId: t.activeVersionId,
            notes: t.pianoRollNotes,
            voices: t.sequencerVoices,
            code: t.strudelCode,
          }),
        )
        .join('|'),
    [tracks],
  );

  useEffect(() => {
    const currentMap = new Map<string, string>();
    for (const track of useDawStore.getState().tracks) {
      if (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel') {
        const trackSig = JSON.stringify({
          type: track.type,
          mounted: track.mounted,
          muted: track.mixer?.muted ?? track.muted,
          solo: track.mixer?.solo ?? track.solo,
          activeVersionId: track.activeVersionId,
          notes: track.pianoRollNotes,
          voices: track.sequencerVoices,
          code: track.strudelCode,
        });
        currentMap.set(track.id, trackSig);
        if (lastScheduledSynthRef.current.get(track.id) !== trackSig) {
          dawEngine.scheduleTrack(track);
        }
      }
    }
    lastScheduledSynthRef.current = currentMap;
  }, [synthScheduleSignature]);
}

export interface ShortcutsOptions {
  songDuration?: number;
  selectedTrackId: string;
  onUndo: () => void;
  onRedo: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onDelete: () => void;
  onOpenCommit: () => void;
  onTogglePlay: () => void;
  onAuditionSelection: () => void;
  onToggleLoop: () => void;
  onReturnToZero: () => void;
  onEditSection: () => void;
  onToggleHelp: () => void;
}

export function useShortcuts(options: ShortcutsOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const opts = optionsRef.current;
      const st = useDawStore.getState();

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
        onNudgePlayhead: (dir, coarse) => {
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
          const beatSec = 60 / activeBpm;
          const step = coarse ? beatSec * 4 : beatSec;
          const next = Math.max(0, Math.min(totalDur, st.playhead + dir * step));
          dawEngine.seek(next);
          st.setPlayhead(next, true);
        },
        onNudgeSelection: (dir, coarse) => {
          if (!st.selection) return;
          const activeBpm = st.bpm > 0 ? st.bpm : 120;
          const totalDur = st.duration > 0 ? st.duration : opts.songDuration || 60;
          const beatSec = 60 / activeBpm;
          const step = coarse ? beatSec * 4 : beatSec;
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
      const selId = state.selectedTrackId;
      const sel =
        state.selection && state.selection.end > state.selection.start + 0.05
          ? state.selection
          : null;
      const isLaneSelected = Boolean(
        selId &&
          selId !== 'master' &&
          state.tracks.some((t) => t.id === selId && !t.activeTakeId),
      );

      if (isLaneSelected && selId) {
        if (sel) {
          const cur = dawEngine.getCurrentTime();
          const insideSelection = cur >= sel.start - 0.05 && cur < sel.end - 0.1;
          if (!insideSelection) {
            setPlayhead(sel.start, true);
          }
          if (state.loop) {
            dawEngine.setLoop(true, sel.start, sel.end);
          }
          await dawEngine.audition.auditionSelection(
            sel.start,
            sel.end,
            selId,
            state.loop,
            true,
          );
        } else {
          dawEngine.auditionTrack(selId);
        }
        return;
      }

      if (sel) {
        const cur = dawEngine.getCurrentTime();
        const insideSelection = cur >= sel.start - 0.05 && cur < sel.end - 0.1;
        if (!insideSelection) {
          setPlayhead(sel.start, true);
        }
        if (state.loop) {
          dawEngine.setLoop(true, sel.start, sel.end);
        }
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
      toast.error(error instanceof Error ? error.message : 'Could not play the arrangement');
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
        .catch((error) => toast.error(error instanceof Error ? error.message : 'Could not play the section'));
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

  const handleAddTrack = useCallback(
    (type: TrackType) => {
      const store = useDawStore.getState();
      if (type === 'pianoroll' || type === 'sequencer' || type === 'strudel') {
        const existing = store.tracks.find((t) => t.type === type);
        if (existing) setSelectedTrackId(existing.id);
        if (type === 'pianoroll') setActiveTool('keys');
        if (type === 'sequencer') setActiveTool('drums');
        if (type === 'strudel') setActiveTool('strudel');
        store.setActiveWorkbenchTab('instruments');
      } else if (type === 'sample') {
        const existing = store.tracks.find((t) => t.type === 'sample' && !t.activeTakeId);
        if (existing) setSelectedTrackId(existing.id);
        setActiveTool('sample');
        store.setActiveWorkbenchTab('instruments');
      } else {
        const created = addTrack(type);
        setSelectedTrackId(created.id);
      }
      setMobileFocus('toolbox');
    },
    [addTrack, setSelectedTrackId, setActiveTool, setMobileFocus],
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
      const effectsStep = /^X[1-5]$/.test(step.id);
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
          if (effectsStep && next && /^X[1-5]$/.test(next.id)) return;
          if (draftCanLeave('commit')) result.leave?.();
        },
      };
    },
  });
}
