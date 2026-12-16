import { toast } from 'sonner';
import type { QueryClient } from '@tanstack/react-query';
import { api, hasPromoCreditsOnly, hasStreamBudget } from '../api/client';
import { compose } from '../api/compose';
import { clearSongPrefetchCache, prefetchSong } from '../api/songs';
import { audio } from '../audio/deck';
import { bus } from '../bus';
import { openGate, type GateOptions } from '../gate';
import type { Song } from '../schema';
import {
  getAccountSuffix,
  getViewerAddresses,
  isCreatorOfSong as checkCreatorOfSong,
  isSongAllowedForAccount as checkSongAllowedForAccount,
  type IdentitySlice,
} from './identity';
import {
  buildCombinedQueue,
  derivePlaybackContext,
  getPublicCatalog,
  persistQueueState,
  QUEUE_STORAGE_KEYS,
  readAccountScopedQueue,
  type BootQueueAndAudio,
  type PlaybackContext,
  type QueueSlice,
  type RepeatMode,
  type TransitionDirection,
} from './queue';
import {
  createSleepController,
  readSleepPromptFallback,
  SLEEP_TIMER_EXPIRED_KEY,
  type SleepSlice,
  type SleepTimerMode,
} from './sleep';
import { createStreamController } from './stream';
import type { StudioSlice } from './studio';

export interface Preview {
  url: string;
  start: number;
  end: number;
  duration: number;
}

export interface Prompt {
  song: Song;
  ended: boolean;
  targetSec?: number;
}

export interface PlayerSlice {
  activeSong: Song | null;
  isPlaying: boolean;
  playhead: number;
  duration: number;
  volume: number;
  muted: boolean;
  isPreview: boolean;
  previewWindow: Preview | null;
  previewPrompt: Prompt | null;
}

export function extractPreview(song: Song | null | undefined): Preview | null {
  const sn = song?.snippet;
  if (!song?.public || !sn || typeof sn.url !== 'string' || !sn.url.trim()) return null;
  const total =
    typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0
      ? song.duration
      : 180;
  const start = Number.isFinite(sn.start) && sn.start >= 0 ? sn.start : 0;
  const rawDur =
    Number.isFinite(sn.duration) && sn.duration > 0
      ? sn.duration
      : Number.isFinite(sn.end) && sn.end > start
        ? sn.end - start
        : 18;
  const duration = Math.max(0.5, rawDur);
  const end =
    Number.isFinite(sn.end) && sn.end > start
      ? Math.min(total, sn.end)
      : Math.min(total, start + duration);
  return {
    url: sn.url.trim(),
    start,
    end,
    duration,
  };
}

export type AppState = IdentitySlice & StudioSlice & SleepSlice & QueueSlice & PlayerSlice;

export interface PlayerActions {
  updateSong: (id: string, updates: Partial<Song>) => void;
  deleteSong: (id: string) => void;
  setActiveSong: (
    song: Song | null,
    contextSongs?: Song[],
    playlistId?: string | null,
    contextId?: string | null,
    forceRestart?: boolean,
    contextMeta?: Partial<PlaybackContext>,
    direction?: TransitionDirection,
  ) => void;
  playCollection: (
    songs: Song[],
    contextId: string,
    playlistId?: string | null,
    contextMeta?: Partial<PlaybackContext>,
  ) => Promise<boolean>;
  playSong: (
    song: Song,
    contextSongs?: Song[],
    playlistId?: string | null,
    contextId?: string | null,
    restart?: boolean,
    contextMeta?: Partial<PlaybackContext>,
    initialOffsetSec?: number,
  ) => Promise<boolean>;
  playQueueIndex: (index: number) => Promise<boolean>;
  playNext: (song: Song) => void;
  addToQueue: (song: Song) => void;
  removeFromQueue: (index: number) => void;
  moveQueueItem: (fromIndex: number, toIndex: number) => void;
  clearUserQueue: () => void;
  clearQueue: () => void;
  peekNextSong: () => Song | null;
  playNextTrack: (fromAutoAdvance?: boolean) => Promise<boolean>;
  playPreviousTrack: () => Promise<boolean>;
  setRepeatMode: (mode: RepeatMode) => void;
  setShuffle: (shuffle: boolean) => void;
  toggleAutoplay: () => void;
  setSleepTimer: (mode: SleepTimerMode | null) => void;
  reactivateSleepTimer: () => void;
  dismissSleepTimerPrompt: () => void;
  clearUserWorkspace: (broadcast?: boolean) => void;
  isCreatorOfSong: (
    song: Song | null | undefined,
    additionalAddresses?: (string | null | undefined)[],
  ) => boolean;
  setPlaying: (isPlaying: boolean, initialOffsetSec?: number) => Promise<boolean>;
  setPlayhead: (time: number) => void;
  setVolume: (volume: number) => void;
  toggleMuted: () => void;
  unlockFullTrack: (targetSongSec?: number) => Promise<boolean>;
  openPreviewPrompt: (ended?: boolean, targetSongSec?: number) => void;
  dismissPreviewPrompt: () => void;
  replayPreview: () => Promise<boolean>;
  setUserAddress: (
    userAddress: string,
    evmAddress?: string | null,
    svmAddress?: string | null,
  ) => void;
  closeSessionPlayback: (token: string | null) => Promise<boolean>;
}

export interface PlayerHooks {
  getQueryClient: () => QueryClient | null;
  onSongUpdated: (id: string, updates: Partial<Song>) => void;
  onSongDeleted: (id: string) => void;
}

export function createPlayerController(
  boot: BootQueueAndAudio,
  get: () => AppState,
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void,
  hooks: PlayerHooks,
): PlayerActions {
  let authorizedSongId: string | null = null;
  let playRequestId = 0;
  let streamResumeArmed = false;
  let lastBroadcastAt = 0;
  let pendingAutoAdvanceOverlap = false;
  let userSeekedWhilePaused = false;
  let autoCrossfadedSongId: string | null = null;
  let preloadedNextKey: string | null = null;
  let preloadedNextUrl: string | null = null;
  let playCountedSongId: string | null = null;
  let playedHistory: Song[] = [];
  let contextOriginSongs: Song[] = [...boot.contextOriginSongs];
  let loadedAccountKey = boot.loadedAccountKey;
  let pendingUpgradeOffset: number | null = null;

  const pushPlayedHistory = (song: Song | null | undefined) => {
    if (!song || !song.id) return;
    playedHistory = [song, ...playedHistory.filter((s) => s.id !== song.id)].slice(0, 50);
  };

  const accountSuffix = (overrideAddress?: string | null) =>
    getAccountSuffix(get(), loadedAccountKey, overrideAddress);

  const isCreatorOfSong = (
    song: Song | null | undefined,
    additionalAddresses?: (string | null | undefined)[],
  ) => checkCreatorOfSong(get(), loadedAccountKey, song, additionalAddresses);

  const isSongAllowedForAccount = (
    song: Song | null | undefined,
    additionalAddresses?: (string | null | undefined)[],
    strictExplicit = false,
  ) => checkSongAllowedForAccount(get(), loadedAccountKey, song, additionalAddresses, strictExplicit);

  const combinedQueue = (
    activeSong: Song | null,
    userQueue: Song[],
    contextQueue: Song[],
    additionalAddresses?: (string | null | undefined)[],
    strictExplicit = false,
  ) =>
    buildCombinedQueue(
      get(),
      loadedAccountKey,
      activeSong,
      userQueue,
      contextQueue,
      additionalAddresses,
      strictExplicit,
    );

  const persistCurrentQueue = (
    overrides?: Partial<{
      queue: Song[];
      userQueue: Song[];
      contextQueue: Song[];
      activeSong: Song | null;
      playbackContext: PlaybackContext | null;
    }>,
  ) => {
    const st = get();
    persistQueueState(st, loadedAccountKey, {
      queue: overrides?.queue ?? st.queue,
      userQueue: overrides?.userQueue ?? st.userQueue,
      contextQueue: overrides?.contextQueue ?? st.contextQueue,
      activeSong: overrides && 'activeSong' in overrides ? overrides.activeSong! : st.activeSong,
      playhead: st.playhead,
      duration: st.duration,
      activePlaylistId: st.activePlaylistId,
      activeContextId: st.activeContextId,
      playbackContext:
        overrides && 'playbackContext' in overrides ? overrides.playbackContext! : st.playbackContext,
    });
  };

  const isCurrentContextPrivate = (): boolean => {
    const st = get();
    if (st.playbackContext?.isPrivate) return true;
    if (st.activeSong && !st.activeSong.public) return true;
    return false;
  };

  const resumeAfterGate = (options: GateOptions) => {
    void openGate(options).then((ready) => {
      if (!ready || streamResumeArmed) return;
      streamResumeArmed = true;
      void setPlaying(true).finally(() => {
        streamResumeArmed = false;
      });
    });
  };

  const updateSong = (id: string, updates: Partial<Song>) => {
    set((state) => ({
      tracks: state.tracks.map((track) =>
        track.song.id === id ? { ...track, song: { ...track.song, ...updates } } : track,
      ),
      queue: state.queue.map((s) => (s.id === id ? { ...s, ...updates } : s)),
      userQueue: state.userQueue.map((s) => (s.id === id ? { ...s, ...updates } : s)),
      contextQueue: state.contextQueue.map((s) => (s.id === id ? { ...s, ...updates } : s)),
      activeSong:
        state.activeSong?.id === id ? { ...state.activeSong, ...updates } : state.activeSong,
    }));
    hooks.onSongUpdated(id, updates);
  };

  const stream = createStreamController({
    getState: () => get(),
    setPaused: () => set({ isPlaying: false }),
    incrementPlayRequestId: () => {
      playRequestId++;
    },
    clearAuthorizedSongId: (songId?: string) => {
      if (!songId || authorizedSongId === songId) authorizedSongId = null;
    },
    getAccountSuffix: () => accountSuffix(),
    getViewerAddresses: () => getViewerAddresses(get(), loadedAccountKey),
    isCreatorOfSong: (song) => isCreatorOfSong(song),
    resumeAfterGate,
    updateSong,
  });

  const sleep = createSleepController({
    get: () => get(),
    set: (partial) => set(partial),
    pausePlayback: () => {
      void setPlaying(false);
    },
  });

  const peekNextSong = (): Song | null => {
    const { userQueue, contextQueue, repeatMode, autoplay, activeSong } = get();
    if (userQueue.length === 0 && contextQueue.length === 0 && !activeSong) return null;
    if (repeatMode === 'one' && activeSong) return activeSong;
    if (userQueue.length > 0) return userQueue[0];
    if (contextQueue.length > 0) return contextQueue[0];

    const isPrivate = isCurrentContextPrivate();
    if (repeatMode === 'all') {
      const origin = contextOriginSongs.filter((s) => s && isSongAllowedForAccount(s));
      const candidate = origin.find((s) => s.id !== activeSong?.id) ?? origin[0];
      if (candidate) return candidate;
      const historyCandidate = [...playedHistory]
        .reverse()
        .find((s) => s && isSongAllowedForAccount(s) && (!isPrivate || !s.public));
      if (historyCandidate) return historyCandidate;
      return activeSong;
    }

    if (!isPrivate && autoplay) {
      const playedIds = new Set([activeSong?.id, ...playedHistory.map((s) => s.id)]);
      const unplayedCatalog = getPublicCatalog().filter((s) => !playedIds.has(s.id));
      if (unplayedCatalog.length > 0) return unplayedCatalog[0];
    }

    return null;
  };

  const prefetchUpcomingMetadata = () => {
    const nextCandidate = peekNextSong();
    const st = get();
    if (nextCandidate && nextCandidate.id !== st.activeSong?.id) {
      prefetchSong(hooks.getQueryClient(), nextCandidate, st.userAddress || st.evmAddress || undefined);
    }
  };

  const isFreePublicSong = (song: Song | null | undefined): boolean =>
    Boolean(song?.public) && typeof song?.stream_price === 'number' && song.stream_price <= 0;

  const canPlayFullSong = (
    song: Song | null | undefined,
    additionalAddresses?: (string | null | undefined)[],
  ): boolean => {
    if (!song) return false;
    if (isCreatorOfSong(song, additionalAddresses)) return true;
    if (isFreePublicSong(song)) return true;
    if (compose.keys.currentToken()) return true;
    return hasStreamBudget();
  };

  const fetchSongPreview = async (song: Song): Promise<Preview | null> => {
    const inline = extractPreview(song);
    if (inline) return inline;
    if (!song.public || !song.id) return null;
    try {
      const res = await api.fetch(`/api/snippets/${encodeURIComponent(song.id)}`);
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      const sn = data?.snippet;
      if (!sn || typeof sn.url !== 'string' || !sn.url.trim()) return null;
      updateSong(song.id, { snippet: sn });
      return extractPreview({ ...song, snippet: sn });
    } catch {
      return null;
    }
  };

  const shouldAutoAdvancePreview = (st: AppState): boolean => {
    if (st.previewPrompt) return false;
    if (st.repeatMode === 'one') return true;
    if (st.playbackContext?.domain === 'song') return false;
    return Boolean(peekNextSong());
  };

  const resolvePlayableUrl = (song: Song | null | undefined, preferPreview = false): string | null => {
    if (!song) return null;
    const usePreviewUrl = preferPreview || !canPlayFullSong(song);
    return usePreviewUrl
      ? extractPreview(song)?.url ?? null
      : song.url && !song.url.endsWith('/stream')
        ? song.url
        : null;
  };

  const preloadUpcomingTrack = () => {
    const nextCandidate = peekNextSong();
    const st = get();
    if (!nextCandidate || nextCandidate.id === st.activeSong?.id) return;
    prefetchSong(hooks.getQueryClient(), nextCandidate, st.userAddress || st.evmAddress || undefined);
    const preloadUrl = resolvePlayableUrl(nextCandidate, st.isPreview);
    const nextKey = preloadUrl ? `${nextCandidate.id}|${preloadUrl}` : null;
    if (nextKey && nextKey !== preloadedNextKey && preloadUrl) {
      preloadedNextKey = nextKey;
      preloadedNextUrl = preloadUrl;
      audio.preloadNext(preloadUrl);
    }
  };

  const deleteSong = (id: string) => {
    const st = get();
    const nextUserQueue = st.userQueue.filter((s) => s.id !== id);
    const nextContextQueue = st.contextQueue.filter((s) => s.id !== id);
    const activeRemoved = st.activeSong?.id === id;
    if (activeRemoved) {
      stream.finishPlayback();
      audio.stopImmediate();
      authorizedSongId = null;
    }
    const nextActive = activeRemoved ? null : st.activeSong;
    const combined = combinedQueue(nextActive, nextUserQueue, nextContextQueue);
    set({
      tracks: st.tracks.filter((track) => track.song.id !== id),
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
      activeSong: nextActive,
      ...(activeRemoved ? { isPreview: false, previewWindow: null, previewPrompt: null } : {}),
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: nextActive,
    });
    hooks.onSongDeleted(id);
  };

  const setActiveSong = (
    song: Song | null,
    contextSongs?: Song[],
    playlistId?: string | null,
    contextId?: string | null,
    forceRestart = false,
    contextMeta?: Partial<PlaybackContext>,
    direction: TransitionDirection = 'direct',
  ) => {
    const st = get();
    const isSameSong = Boolean(song && st.activeSong?.id === song.id);
    if (!isSameSong && st.activeSong && direction !== 'prev') {
      pushPlayedHistory(st.activeSong);
    }
    if (!isSameSong || forceRestart) stream.finishPlayback();

    playRequestId++;

    if (!song) {
      audio.reset();
    } else if (!isSameSong || forceRestart) {
      audio.stopImmediate();
    }

    const incomingUrl = resolvePlayableUrl(song, st.isPreview);
    const incomingIsStandby = Boolean(incomingUrl && preloadedNextUrl === incomingUrl);

    if (!isSameSong || forceRestart) {
      authorizedSongId = null;
      stream.setLastPlayhead(0);
      autoCrossfadedSongId = null;
      preloadedNextKey = null;
      preloadedNextUrl = null;
      playCountedSongId = null;
      userSeekedWhilePaused = false;
      pendingUpgradeOffset = null;
    }

    let nextUserQueue = st.userQueue;
    let nextContextQueue = st.contextQueue;
    const nextPlaylistId = playlistId !== undefined ? playlistId : st.activePlaylistId;
    const nextContextId = contextId !== undefined ? contextId : st.activeContextId;
    let nextPlaybackContext = st.playbackContext;

    if (song) {
      nextUserQueue = nextUserQueue.filter((s) => s.id !== song.id);
      if (Array.isArray(contextSongs) && contextSongs.length > 0) {
        const cleanContext = contextSongs.filter(
          (s): s is Song => Boolean(s && s.id && isSongAllowedForAccount(s)),
        );
        contextOriginSongs = cleanContext.slice(0, 200);
        const startIdx = cleanContext.findIndex((s) => s.id === song.id);
        nextContextQueue =
          startIdx >= 0
            ? cleanContext.slice(startIdx + 1)
            : cleanContext.filter((s) => s.id !== song.id);
        nextPlaybackContext = derivePlaybackContext(
          nextContextId,
          nextPlaylistId,
          cleanContext,
          contextMeta,
        );
      } else {
        const ctxIdx = nextContextQueue.findIndex((s) => s.id === song.id);
        if (ctxIdx >= 0) {
          if (direction !== 'prev') {
            for (let i = 0; i < ctxIdx; i++) {
              pushPlayedHistory(nextContextQueue[i]);
            }
          }
          nextContextQueue = nextContextQueue.slice(ctxIdx + 1);
        } else {
          nextContextQueue = nextContextQueue.filter((s) => s.id !== song.id);
        }
        if (contextMeta || contextId !== undefined || playlistId !== undefined || !nextPlaybackContext) {
          nextPlaybackContext = derivePlaybackContext(
            nextContextId,
            nextPlaylistId,
            [song, ...nextContextQueue],
            contextMeta,
          );
        }
      }
    } else {
      contextOriginSongs = [];
      nextPlaybackContext = null;
    }

    const combined = combinedQueue(song, nextUserQueue, nextContextQueue);
    const dur = typeof song?.duration === 'number' && song.duration > 0 ? song.duration : 0;
    const preserveSameState = isSameSong && !forceRestart;
    const nextDuration = preserveSameState ? st.duration || dur : dur;
    const nextPlayhead = preserveSameState ? st.playhead : 0;
    const nextIsPlaying = preserveSameState ? st.isPlaying : false;

    set({
      activeSong: song,
      duration: nextDuration,
      playhead: nextPlayhead,
      isPlaying: nextIsPlaying,
      ...(!preserveSameState || !song
        ? { isPreview: false, previewWindow: null, previewPrompt: null }
        : {}),
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
      activePlaylistId: nextPlaylistId,
      activeContextId: nextContextId,
      playbackContext: nextPlaybackContext,
      transitionDirection: direction,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: song,
      playbackContext: nextPlaybackContext,
    });
    bus.broadcastPlayback(accountSuffix(), song, nextPlayhead, nextDuration, nextIsPlaying);
    if (incomingIsStandby) {
      prefetchUpcomingMetadata();
    } else {
      preloadUpcomingTrack();
    }
  };

  const setPlaying = async (isPlaying: boolean, initialOffsetSec?: number): Promise<boolean> => {
    const st = get();
    if (!isPlaying) {
      stream.samplePlayback();
      playRequestId++;
      bus.release('player');
      set({ isPlaying: false });
      audio.pause();
      bus.broadcastPlayback(accountSuffix(), st.activeSong, st.playhead, st.duration, false);
      void stream.reportStreamCheckpoint(false);
      return false;
    }

    const explicitOffset =
      typeof initialOffsetSec === 'number' && Number.isFinite(initialOffsetSec)
        ? Math.max(0, initialOffsetSec)
        : null;

    const song = st.activeSong;
    if (!song) {
      console.warn('Playback prevented: No active song');
      return false;
    }

    if (!st.sleepTimer && !st.sleepTimerPrompt) {
      const prompt = readSleepPromptFallback();
      if (prompt) set({ sleepTimerPrompt: prompt });
    }

    const allowOverlap = pendingAutoAdvanceOverlap;
    pendingAutoAdvanceOverlap = false;

    const isCreator = isCreatorOfSong(song);
    const isFreePublic = isFreePublicSong(song);
    const token = compose.keys.currentToken();
    const canPlayFull = isCreator || isFreePublic || Boolean(token) || hasStreamBudget();

    if (!canPlayFull) {
      if (authorizedSongId === song.id && st.isPreview && audio.hasSource()) {
        const resumePos =
          explicitOffset !== null
            ? Math.min(st.duration || explicitOffset, explicitOffset)
            : st.duration > 0 && st.playhead >= st.duration - 0.1
              ? 0
              : Math.max(0, st.playhead);
        bus.request('player');
        stream.setLastPlayhead(resumePos);
        audio.play(resumePos, st.duration);
        set({ isPlaying: true, playhead: resumePos, previewPrompt: null });
        bus.broadcastPlayback(accountSuffix(), song, resumePos, st.duration, true);
        preloadUpcomingTrack();
        return true;
      }

      let preview = extractPreview(song);
      if (!preview && song.public) {
        const requestId = ++playRequestId;
        preview = await fetchSongPreview(song);
        if (requestId !== playRequestId || get().activeSong?.id !== song.id) {
          return false;
        }
      }

      if (!preview) {
        stream.finishPlayback();
        playRequestId++;
        authorizedSongId = null;
        audio.pause();
        bus.release('player');
        set({ isPlaying: false, isPreview: false, previewWindow: null, previewPrompt: null });
        resumeAfterGate({
          steps: ['login', 'funding'],
          action: 'stream',
          reason: hasPromoCreditsOnly()
            ? 'Welcome Credits are for Studio only. Buy Credits or start a Crypto Session to stream.'
            : undefined,
        });
        return false;
      }

      stream.finishPlayback();
      const startOffset =
        explicitOffset !== null
          ? Math.max(0, Math.min(preview.duration, explicitOffset))
          : userSeekedWhilePaused
            ? Math.max(0, Math.min(preview.duration, get().playhead))
            : 0;
      userSeekedWhilePaused = false;
      authorizedSongId = song.id;
      stream.setLastPlayhead(startOffset);

      audio.load(preview.url, allowOverlap);
      bus.request('player');
      audio.play(startOffset, preview.duration);
      set({
        isPreview: true,
        previewWindow: preview,
        previewPrompt: null,
        duration: preview.duration,
        playhead: startOffset,
        isPlaying: true,
      });
      bus.broadcastPlayback(accountSuffix(), song, startOffset, preview.duration, true);
      preloadUpcomingTrack();
      return true;
    }

    const upgradingFromPreview = st.isPreview;
    let upgradeStartOffset: number | null = null;
    if (upgradingFromPreview) {
      const fullDur =
        typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0
          ? song.duration
          : 0;
      const fallbackSec =
        st.previewWindow &&
        st.playhead > 0.25 &&
        st.playhead < Math.max(0.5, st.previewWindow.duration - 0.5)
          ? st.previewWindow.start + st.playhead
          : 0;
      const rawTarget =
        pendingUpgradeOffset !== null
          ? pendingUpgradeOffset
          : explicitOffset !== null
            ? explicitOffset
            : fallbackSec;
      upgradeStartOffset =
        fullDur > 0 ? Math.max(0, Math.min(fullDur - 0.5, rawTarget)) : Math.max(0, rawTarget);
      pendingUpgradeOffset = null;
      authorizedSongId = null;
      audio.stopImmediate();
      set({
        isPreview: false,
        previewWindow: null,
        previewPrompt: null,
        duration: fullDur,
      });
    } else if (pendingUpgradeOffset !== null) {
      const fullDur =
        typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration > 0
          ? song.duration
          : 0;
      upgradeStartOffset =
        fullDur > 0
          ? Math.max(0, Math.min(fullDur - 0.5, pendingUpgradeOffset))
          : Math.max(0, pendingUpgradeOffset);
      pendingUpgradeOffset = null;
    }

    stream.clearCurrentIfRejected();

    if (
      !upgradingFromPreview &&
      upgradeStartOffset === null &&
      authorizedSongId === song.id &&
      audio.hasSource() &&
      !stream.getCurrentPlayback()?.terminal
    ) {
      const resumePos = explicitOffset !== null ? explicitOffset : st.playhead || 0;
      bus.request('player');
      stream.setLastPlayhead(resumePos);
      audio.play(resumePos, st.duration);
      set({ isPlaying: true, playhead: resumePos, previewPrompt: null });
      bus.broadcastPlayback(accountSuffix(), song, resumePos, st.duration, true);
      preloadUpcomingTrack();
      return true;
    }

    const startOffset =
      upgradeStartOffset !== null
        ? upgradeStartOffset
        : explicitOffset !== null
          ? explicitOffset
          : userSeekedWhilePaused
            ? get().playhead
            : 0;
    userSeekedWhilePaused = false;

    const requestId = ++playRequestId;
    const exempt = isCreator || isFreePublic;
    const lane = stream.createPlayback(song, exempt);

    if (song.url && !song.url.endsWith('/stream')) {
      authorizedSongId = song.id;
      stream.setLastPlayhead(startOffset);

      const dur = get().duration;
      audio.load(song.url, allowOverlap);
      bus.request('player');
      audio.play(startOffset, dur);
      set({
        playhead: startOffset,
        isPlaying: true,
        isPreview: false,
        previewWindow: null,
        previewPrompt: null,
      });
      bus.broadcastPlayback(accountSuffix(), song, startOffset, dur, true);

      if (!exempt) {
        void stream.drainPlayback(lane);
      }
      preloadUpcomingTrack();
      return true;
    }

    const targetSongId = song.id;
    try {
      const data = await stream.admitPlayback(lane);
      if (requestId !== playRequestId || get().activeSong?.id !== targetSongId) {
        return false;
      }

      if (!data.url) {
        stream.finishPlayback();
        toast.error('Audio stream URL not returned by server');
        set({ isPlaying: false, playhead: 0 });
        return false;
      }

      authorizedSongId = song.id;
      stream.setLastPlayhead(startOffset);

      const dur = get().duration;
      audio.load(data.url, allowOverlap);
      bus.request('player');
      audio.play(startOffset, dur);
      set({
        playhead: startOffset,
        isPlaying: true,
        isPreview: false,
        previewWindow: null,
        previewPrompt: null,
      });
      bus.broadcastPlayback(accountSuffix(), song, startOffset, dur, true);
      preloadUpcomingTrack();
      return true;
    } catch (err: any) {
      stream.failPlayback(lane, err);
      if (requestId !== playRequestId) return false;
      toast.error(err?.message || 'Failed to authorize stream playback');
      set({ isPlaying: false, playhead: 0 });
      return false;
    }
  };

  const playCollection = async (
    songs: Song[],
    contextId: string,
    playlistId?: string | null,
    contextMeta?: Partial<PlaybackContext>,
  ): Promise<boolean> => {
    const validSongs = songs.filter(
      (s): s is Song => Boolean(s && s.id && isSongAllowedForAccount(s)),
    );
    if (validSongs.length === 0) return false;

    const st = get();
    const isSameContext = st.activeContextId === contextId;
    const activeInCollection = Boolean(
      st.activeSong && validSongs.some((s) => s.id === st.activeSong!.id),
    );

    if (
      isSameContext &&
      activeInCollection &&
      st.activeSong &&
      authorizedSongId === st.activeSong.id &&
      audio.hasSource()
    ) {
      return await setPlaying(!st.isPlaying);
    }

    setActiveSong(validSongs[0], validSongs, playlistId ?? null, contextId, true, contextMeta, 'direct');
    return await setPlaying(true);
  };

  const playSong = async (
    song: Song,
    contextSongs?: Song[],
    playlistId?: string | null,
    contextId?: string | null,
    restart = false,
    contextMeta?: Partial<PlaybackContext>,
    initialOffsetSec?: number,
  ): Promise<boolean> => {
    const st = get();
    const resolvedPlaylistId = playlistId ?? null;
    const resolvedContextId =
      contextId !== undefined
        ? contextId
        : resolvedPlaylistId
          ? `playlist:${resolvedPlaylistId}`
          : st.activeContextId || 'market:feed';
    const sameSong = st.activeSong?.id === song.id;
    const samePlaylist = st.activePlaylistId === resolvedPlaylistId;
    const sameContext = st.activeContextId === resolvedContextId;
    const hasInitialOffset =
      typeof initialOffsetSec === 'number' &&
      Number.isFinite(initialOffsetSec) &&
      initialOffsetSec >= 0;

    if (hasInitialOffset && sameSong && authorizedSongId === song.id && audio.hasSource()) {
      setPlayhead(initialOffsetSec);
      if (!st.isPlaying) {
        return await setPlaying(true, initialOffsetSec);
      }
      return true;
    }

    if (
      !restart &&
      !hasInitialOffset &&
      sameSong &&
      samePlaylist &&
      sameContext &&
      authorizedSongId === song.id &&
      audio.hasSource()
    ) {
      return await setPlaying(!st.isPlaying);
    }
    setActiveSong(song, contextSongs, resolvedPlaylistId, resolvedContextId, true, contextMeta, 'direct');
    return await setPlaying(true, hasInitialOffset ? initialOffsetSec : undefined);
  };

  const playQueueIndex = async (index: number): Promise<boolean> => {
    const st = get();
    if (index < 0 || index >= st.queue.length) return false;
    const targetSong = st.queue[index];
    if (!targetSong) return false;

    const isCurrentActive =
      (index === st.queueIndex || index === 0) && st.activeSong?.id === targetSong.id;

    if (isCurrentActive) {
      if (authorizedSongId === targetSong.id && audio.hasSource()) {
        return await setPlaying(!st.isPlaying);
      }
      return await setPlaying(true);
    }

    for (let i = 0; i < index; i++) {
      pushPlayedHistory(st.queue[i]);
    }

    const skippedIds = new Set(st.queue.slice(0, index + 1).map((s) => s.id));
    set({
      userQueue: st.userQueue.filter((s) => !skippedIds.has(s.id)),
      contextQueue: st.contextQueue.filter((s) => !skippedIds.has(s.id)),
    });
    setActiveSong(targetSong, undefined, undefined, undefined, true, undefined, 'next');
    return await setPlaying(true);
  };

  const playNext = (song: Song) => {
    if (!isSongAllowedForAccount(song)) return;
    const st = get();
    if (!st.activeSong) {
      setActiveSong(song, [song], null, `song:${song.id}`, false, {
        domain: 'song',
        id: `song:${song.id}`,
        label: song.public ? 'Single' : 'Private Draft',
        isPrivate: !song.public,
      });
      toast.success(`Loaded "${song.title}"`);
      return;
    }
    if (st.activeSong.id === song.id) {
      toast.success(`"${song.title}" is already playing`);
      return;
    }
    const nextUserQueue = [song, ...st.userQueue.filter((s) => s.id !== song.id)];
    const nextContextQueue = st.contextQueue.filter((s) => s.id !== song.id);
    const combined = combinedQueue(st.activeSong, nextUserQueue, nextContextQueue);
    set({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: st.activeSong,
    });
    preloadUpcomingTrack();
    toast.success(`Playing "${song.title}" next`);
  };

  const addToQueue = (song: Song) => {
    if (!isSongAllowedForAccount(song)) return;
    const st = get();
    const alreadyInUserQueue = st.userQueue.some((s) => s.id === song.id);
    const isActive = st.activeSong?.id === song.id;
    const nextUserQueue = alreadyInUserQueue || isActive ? [...st.userQueue] : [...st.userQueue, song];
    const nextContextQueue = st.contextQueue.filter((s) => s.id !== song.id);
    const active = st.activeSong ?? song;
    const effectiveUserQueue = st.activeSong
      ? nextUserQueue
      : nextUserQueue.filter((s) => s.id !== song.id);
    const nextContext =
      st.playbackContext ??
      derivePlaybackContext(`song:${active.id}`, null, [active], {
        domain: 'song',
        id: `song:${active.id}`,
        label: active.public ? 'Queue' : 'Private Draft',
        isPrivate: !active.public,
      });
    const combined = combinedQueue(active, effectiveUserQueue, nextContextQueue);
    set({
      activeSong: active,
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
      playbackContext: nextContext,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: active,
      playbackContext: nextContext,
    });
    preloadUpcomingTrack();
    toast.success(
      alreadyInUserQueue ? `"${song.title}" is already in queue` : `Added "${song.title}" to queue`,
    );
  };

  const removeFromQueue = (index: number) => {
    const st = get();
    if (index < 0 || index >= st.queue.length) return;
    const removed = st.queue[index];
    if (!removed) return;

    if (index === 0 && st.activeSong?.id === removed.id) {
      const nextUser = [...st.userQueue];
      const nextContext = [...st.contextQueue];
      const replacement = nextUser.shift() ?? nextContext.shift() ?? null;
      const wasPlaying = st.isPlaying;
      const combined = combinedQueue(replacement, nextUser, nextContext);
      set({
        queue: combined.queue,
        userQueue: combined.userQueue,
        contextQueue: combined.contextQueue,
        queueIndex: combined.queueIndex,
      });
      setActiveSong(replacement, undefined, undefined, undefined, true, undefined, 'next');
      if (wasPlaying && replacement) {
        void setPlaying(true);
      }
      return;
    }

    const nextUserQueue = st.userQueue.filter((s) => s.id !== removed.id);
    const nextContextQueue = st.contextQueue.filter((s) => s.id !== removed.id);
    const combined = combinedQueue(st.activeSong, nextUserQueue, nextContextQueue);
    set({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: st.activeSong,
    });
    preloadUpcomingTrack();
  };

  const moveQueueItem = (fromIndex: number, toIndex: number) => {
    const st = get();
    const q = [...st.queue];
    if (
      fromIndex < 0 ||
      fromIndex >= q.length ||
      toIndex < 0 ||
      toIndex >= q.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const activeAtTop = Boolean(st.activeSong && q[0]?.id === st.activeSong.id);
    if (activeAtTop && fromIndex === 0) return;
    const targetToIndex = activeAtTop && toIndex === 0 ? 1 : toIndex;
    if (fromIndex === targetToIndex) return;
    const [moved] = q.splice(fromIndex, 1);
    q.splice(targetToIndex, 0, moved);

    const upcoming = activeAtTop ? q.slice(1) : q;
    const userCount = st.userQueue.length;
    const nextUserQueue = upcoming.slice(0, userCount);
    const nextContextQueue = upcoming.slice(userCount);
    const combined = combinedQueue(st.activeSong, nextUserQueue, nextContextQueue);
    set({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      activeSong: st.activeSong,
    });
    preloadUpcomingTrack();
  };

  const clearUserQueue = () => {
    const st = get();
    const combined = combinedQueue(st.activeSong, [], st.contextQueue);
    set({
      queue: combined.queue,
      userQueue: [],
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
    });
    persistCurrentQueue({
      queue: combined.queue,
      userQueue: [],
      contextQueue: combined.contextQueue,
      activeSong: st.activeSong,
    });
    preloadUpcomingTrack();
  };

  const clearQueue = () => {
    const active = get().activeSong;
    const nextQueue = active ? [active] : [];
    const nextIndex = active ? 0 : -1;
    contextOriginSongs = active ? [active] : [];
    const nextContext: PlaybackContext | null = active
      ? {
          domain: 'song',
          id: `song:${active.id}`,
          label: active.public ? 'Single' : 'Private Draft',
          isPrivate: !active.public,
        }
      : null;
    set({
      queue: nextQueue,
      userQueue: [],
      contextQueue: [],
      queueIndex: nextIndex,
      activePlaylistId: null,
      activeContextId: active ? `song:${active.id}` : null,
      playbackContext: nextContext,
    });
    persistCurrentQueue({
      queue: nextQueue,
      userQueue: [],
      contextQueue: [],
      activeSong: active,
      playbackContext: nextContext,
    });
  };

  const playNextTrack = async (fromAutoAdvance = false): Promise<boolean> => {
    const { userQueue, contextQueue, repeatMode, shuffle, autoplay, activeSong } = get();
    if (userQueue.length === 0 && contextQueue.length === 0 && !activeSong) return false;

    if (fromAutoAdvance && repeatMode === 'one' && activeSong) {
      setActiveSong(activeSong, undefined, undefined, undefined, true, undefined, 'direct');
      return await setPlaying(true);
    }

    if (userQueue.length > 0) {
      const [nextFromUser, ...restUser] = userQueue;
      set({ userQueue: restUser });
      setActiveSong(nextFromUser, undefined, undefined, undefined, true, undefined, 'next');
      return await setPlaying(true);
    }

    let remainingContext = [...contextQueue].filter((s) => isSongAllowedForAccount(s));
    let nextContextMeta: Partial<PlaybackContext> | undefined;

    if (remainingContext.length === 0) {
      const isPrivate = isCurrentContextPrivate();

      if (repeatMode === 'all') {
        const origin = contextOriginSongs.filter((s) => s && isSongAllowedForAccount(s));
        const loopList = origin.filter((s) => s.id !== activeSong?.id);
        if (loopList.length > 0) {
          remainingContext = loopList;
        } else if (origin.length > 0) {
          remainingContext = origin;
        } else {
          const refill = [...playedHistory]
            .reverse()
            .filter(
              (s) =>
                s && s.id !== activeSong?.id && isSongAllowedForAccount(s) && (!isPrivate || !s.public),
            );
          if (refill.length > 0) {
            remainingContext = refill;
            playedHistory = [];
          } else if (activeSong && isSongAllowedForAccount(activeSong)) {
            remainingContext = [activeSong];
          }
        }
      } else if (!isPrivate && autoplay) {
        const publicCatalog = getPublicCatalog();
        const playedIds = new Set([activeSong?.id, ...playedHistory.map((s) => s.id)]);
        const unplayedCatalog = publicCatalog.filter((s) => !playedIds.has(s.id));
        if (unplayedCatalog.length > 0) {
          remainingContext = unplayedCatalog;
          nextContextMeta = {
            domain: 'market',
            id: 'market:radio',
            label: 'Market · Radio',
            isPrivate: false,
          };
        }
      } else if (!fromAutoAdvance && contextOriginSongs.length > 1) {
        const origin = contextOriginSongs.filter(
          (s) => s && s.id !== activeSong?.id && isSongAllowedForAccount(s),
        );
        if (origin.length > 0) {
          remainingContext = origin;
        }
      }

      if (remainingContext.length === 0) {
        stream.finishPlayback();
        audio.pause();
        audio.seek(0);
        bus.release('player');
        set({ isPlaying: false, playhead: 0 });
        const latest = get();
        bus.broadcastPlayback(accountSuffix(), latest.activeSong, 0, latest.duration, false);
        return false;
      }
    }

    if (shuffle && remainingContext.length > 1) {
      const randIdx = Math.floor(Math.random() * remainingContext.length);
      const [picked] = remainingContext.splice(randIdx, 1);
      remainingContext = [picked, ...remainingContext];
    }

    const [nextSong, ...restContext] = remainingContext;
    if (!nextSong) return false;

    set({ contextQueue: restContext });
    setActiveSong(
      nextSong,
      undefined,
      nextContextMeta ? null : undefined,
      nextContextMeta?.id,
      true,
      nextContextMeta,
      'next',
    );
    return await setPlaying(true);
  };

  const setPlayhead = (time: number) => {
    stream.samplePlayback();
    stream.setLastPlayhead(time);
    userSeekedWhilePaused = !get().isPlaying && time > 0;
    audio.seek(time);
    set({ playhead: time });
    stream.setLastPlayhead(time);
  };

  const playPreviousTrack = async (): Promise<boolean> => {
    const { queue, playhead, activeSong, isPlaying, isPreview } = get();
    const hasHistoryPrev = playedHistory.some(
      (s) => s.id !== activeSong?.id && isSongAllowedForAccount(s),
    );
    const originIdx = activeSong
      ? contextOriginSongs.findIndex((s) => s.id === activeSong.id)
      : -1;
    const hasOriginPrev =
      originIdx > 0 &&
      Boolean(contextOriginSongs[originIdx - 1]) &&
      isSongAllowedForAccount(contextOriginSongs[originIdx - 1]);
    const hasPrevSong = hasHistoryPrev || hasOriginPrev;

    if (playhead > 3.5 && (!isPreview || !hasPrevSong)) {
      setPlayhead(0);
      if (!isPlaying) return await setPlaying(true);
      return true;
    }

    while (playedHistory.length > 0) {
      const prevSong = playedHistory.shift()!;
      if (prevSong.id === activeSong?.id || !isSongAllowedForAccount(prevSong)) continue;
      const currentContext = get().contextQueue;
      const nextContext = activeSong
        ? [activeSong, ...currentContext.filter((s) => s.id !== activeSong.id && s.id !== prevSong.id)]
        : currentContext.filter((s) => s.id !== prevSong.id);
      set({ contextQueue: nextContext });
      setActiveSong(prevSong, undefined, undefined, undefined, true, undefined, 'prev');
      return await setPlaying(true);
    }

    if (activeSong && contextOriginSongs.length > 1) {
      const idx = contextOriginSongs.findIndex((s) => s.id === activeSong.id);
      if (idx > 0) {
        const prevSong = contextOriginSongs[idx - 1];
        if (prevSong && prevSong.id !== activeSong.id && isSongAllowedForAccount(prevSong)) {
          const currentContext = get().contextQueue;
          const nextContext = [
            activeSong,
            ...currentContext.filter((s) => s.id !== activeSong.id && s.id !== prevSong.id),
          ];
          set({ contextQueue: nextContext });
          setActiveSong(prevSong, undefined, undefined, undefined, true, undefined, 'prev');
          return await setPlaying(true);
        }
      }
    }

    setPlayhead(0);
    if (queue.length > 0 && !get().isPlaying) {
      return await setPlaying(true);
    }
    return false;
  };

  const setRepeatMode = (mode: RepeatMode) => {
    set({ repeatMode: mode });
    preloadUpcomingTrack();
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(QUEUE_STORAGE_KEYS.repeat, mode);
      } catch (err) {
        console.warn('[player] Failed to persist repeat mode:', err);
      }
    }
  };

  const setShuffle = (shuffle: boolean) => {
    set({ shuffle });
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(QUEUE_STORAGE_KEYS.shuffle, String(shuffle));
      } catch (err) {
        console.warn('[player] Failed to persist shuffle:', err);
      }
    }
  };

  const toggleAutoplay = () => {
    const autoplay = !get().autoplay;
    set({ autoplay });
    preloadUpcomingTrack();
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(QUEUE_STORAGE_KEYS.autoplay, String(autoplay));
      } catch (err) {
        console.warn('[player] Failed to persist autoplay:', err);
      }
    }
  };

  const setVolume = (volume: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.85));
    const nextMuted = clamped === 0;
    set({ volume: clamped, muted: nextMuted });
    audio.setVolume?.(nextMuted ? 0 : clamped);
    try {
      localStorage.setItem(QUEUE_STORAGE_KEYS.volume, String(clamped));
      localStorage.setItem(QUEUE_STORAGE_KEYS.muted, String(nextMuted));
    } catch { /* Ignore */ }
  };

  const toggleMuted = () => {
    const st = get();
    const nextMuted = !st.muted;
    set({ muted: nextMuted });
    audio.setVolume?.(nextMuted ? 0 : st.volume);
    try {
      localStorage.setItem(QUEUE_STORAGE_KEYS.muted, String(nextMuted));
    } catch { /* Ignore */ }
  };

  const openPreviewPrompt = (ended = false, targetSongSec?: number) => {
    const st = get();
    if (!st.activeSong) return;
    set({
      previewPrompt: {
        song: st.activeSong,
        ended,
        ...(typeof targetSongSec === 'number' && Number.isFinite(targetSongSec)
          ? { targetSec: Math.max(0, targetSongSec) }
          : {}),
      },
    });
  };

  const dismissPreviewPrompt = () => {
    if (get().previewPrompt) {
      set({ previewPrompt: null });
    }
  };

  const replayPreview = async (): Promise<boolean> => {
    const st = get();
    if (!st.activeSong) return false;
    userSeekedWhilePaused = false;
    audio.seek(0);
    set({ previewPrompt: null, playhead: 0 });
    return await setPlaying(true);
  };

  const unlockFullTrack = async (targetSongSec?: number): Promise<boolean> => {
    const st = get();
    const song = st.activeSong;
    if (!song) return false;

    const desiredSec =
      typeof targetSongSec === 'number' && Number.isFinite(targetSongSec)
        ? Math.max(0, targetSongSec)
        : st.previewPrompt?.targetSec !== undefined
          ? st.previewPrompt.targetSec
          : st.isPreview && st.previewWindow
            ? st.playhead > 0.25 && st.playhead < Math.max(0.5, st.previewWindow.duration - 0.5)
              ? st.previewWindow.start + st.playhead
              : 0
            : 0;

    set({ previewPrompt: null });
    pendingUpgradeOffset = desiredSec;

    if (canPlayFullSong(song)) {
      return await setPlaying(true);
    }

    const ready = await openGate({
      steps: ['login', 'funding'],
      action: 'stream',
      reason: hasPromoCreditsOnly()
        ? 'Welcome Credits are for Studio only. Buy Credits or start a Crypto Session to stream.'
        : undefined,
    });
    if (!ready || get().activeSong?.id !== song.id) {
      pendingUpgradeOffset = null;
      return false;
    }
    return await setPlaying(true);
  };

  const clearUserWorkspace = (broadcast = false) => {
    stream.finishPlayback();
    playRequestId++;
    audio.reset();
    bus.release('player');
    clearSongPrefetchCache();
    authorizedSongId = null;
    preloadedNextKey = null;
    preloadedNextUrl = null;
    playedHistory = [];
    contextOriginSongs = [];
    pendingUpgradeOffset = null;
    stream.setLastPlayhead(0);
    loadedAccountKey = 'guest';
    sleep.clearTimer();

    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(QUEUE_STORAGE_KEYS.queue);
        localStorage.removeItem(QUEUE_STORAGE_KEYS.playback);
        localStorage.removeItem(`${QUEUE_STORAGE_KEYS.queue}:guest`);
        localStorage.removeItem(`${QUEUE_STORAGE_KEYS.playback}:guest`);
        localStorage.removeItem(SLEEP_TIMER_EXPIRED_KEY);
      } catch { /* Ignore */ }
    }

    set({
      tracks: [],
      activeSong: null,
      isPlaying: false,
      playhead: 0,
      duration: 0,
      isPreview: false,
      previewWindow: null,
      previewPrompt: null,
      isGenerating: false,
      pendingVoiceId: null,
      userAddress: '',
      evmAddress: null,
      svmAddress: null,
      queue: [],
      userQueue: [],
      contextQueue: [],
      queueIndex: -1,
      activePlaylistId: null,
      activeContextId: null,
      playbackContext: null,
      transitionDirection: 'direct',
    });
    if (broadcast) {
      bus.broadcastLogout();
    }
  };

  const setUserAddress = (
    userAddress: string,
    evmAddress?: string | null,
    svmAddress?: string | null,
  ) => {
    const st = get();
    const prevSuffix = loadedAccountKey;
    const nextSuffix = (userAddress || evmAddress || svmAddress || '').trim().toLowerCase() || 'guest';
    const accountChanged = nextSuffix !== prevSuffix;
    const switchingFromSignedIn = Boolean(accountChanged && prevSuffix !== 'guest');

    if (switchingFromSignedIn) {
      stream.finishPlayback();
      playRequestId++;
      audio.reset();
      bus.release('player');
      clearSongPrefetchCache();
      authorizedSongId = null;
      preloadedNextKey = null;
      preloadedNextUrl = null;
      playedHistory = [];
      contextOriginSongs = [];
      stream.setLastPlayhead(0);
    }

    if (accountChanged) {
      loadedAccountKey = nextSuffix;
    }

    const candidateAddresses = [userAddress, evmAddress, svmAddress];
    const prevActiveSong = st.activeSong;
    const preserveGuestPublic =
      accountChanged && prevSuffix === 'guest' && Boolean(prevActiveSong?.public);

    let nextActiveSong: Song | null = switchingFromSignedIn
      ? null
      : preserveGuestPublic
        ? prevActiveSong
        : accountChanged
          ? null
          : prevActiveSong;
    let nextUserQueue: Song[] = switchingFromSignedIn
      ? []
      : preserveGuestPublic
        ? st.userQueue.filter((s) => s.public)
        : accountChanged
          ? []
          : st.userQueue;
    let nextContextQueue: Song[] = switchingFromSignedIn
      ? []
      : preserveGuestPublic
        ? st.contextQueue.filter((s) => s.public)
        : accountChanged
          ? []
          : st.contextQueue;
    let nextPlaylistId: string | null = switchingFromSignedIn ? null : st.activePlaylistId;
    let nextContextId: string | null = switchingFromSignedIn ? null : st.activeContextId;
    let nextPlaybackContext: PlaybackContext | null = switchingFromSignedIn
      ? null
      : st.playbackContext;

    if (
      switchingFromSignedIn ||
      (!preserveGuestPublic &&
        (accountChanged ||
          (nextUserQueue.length === 0 && nextContextQueue.length === 0 && !nextActiveSong)))
    ) {
      const scoped = readAccountScopedQueue(nextSuffix);
      if (scoped.userQueue) nextUserQueue = scoped.userQueue;
      if (scoped.contextQueue) nextContextQueue = scoped.contextQueue;
      if (scoped.activePlaylistId !== undefined) nextPlaylistId = scoped.activePlaylistId;
      if (scoped.activeContextId !== undefined) nextContextId = scoped.activeContextId;
      if (scoped.playbackContext !== undefined) nextPlaybackContext = scoped.playbackContext;
      if (scoped.activeSong && !nextActiveSong) nextActiveSong = scoped.activeSong;
    }

    if (switchingFromSignedIn && !nextActiveSong && prevActiveSong?.public) {
      nextActiveSong = prevActiveSong;
    }

    set({
      userAddress: userAddress || '',
      evmAddress: evmAddress ?? null,
      svmAddress: svmAddress ?? null,
    });

    const combined = combinedQueue(
      nextActiveSong,
      nextUserQueue,
      nextContextQueue,
      candidateAddresses,
      true,
    );
    const allowedActive =
      nextActiveSong && isSongAllowedForAccount(nextActiveSong, candidateAddresses, true)
        ? nextActiveSong
        : combined.queue[0] ?? null;
    const finalCombined = combinedQueue(
      allowedActive,
      combined.userQueue,
      combined.contextQueue,
      candidateAddresses,
      true,
    );
    if (allowedActive) {
      contextOriginSongs = [allowedActive, ...finalCombined.contextQueue];
      if (!nextPlaybackContext) {
        nextPlaybackContext = derivePlaybackContext(
          nextContextId,
          nextPlaylistId,
          contextOriginSongs,
        );
      }
    } else {
      contextOriginSongs = [];
      nextPlaybackContext = null;
      nextPlaylistId = null;
      nextContextId = null;
    }

    const latest = get();
    const keepPreview =
      !switchingFromSignedIn &&
      latest.isPreview &&
      Boolean(allowedActive && latest.activeSong?.id === allowedActive.id);
    set({
      activeSong: allowedActive,
      duration: allowedActive
        ? keepPreview
          ? latest.duration
          : allowedActive.duration || 0
        : 0,
      playhead: switchingFromSignedIn ? 0 : latest.playhead,
      isPlaying: switchingFromSignedIn ? false : latest.isPlaying,
      isPreview: keepPreview ? latest.isPreview : false,
      previewWindow: keepPreview ? latest.previewWindow : null,
      previewPrompt: keepPreview ? latest.previewPrompt : null,
      queue: finalCombined.queue,
      userQueue: finalCombined.userQueue,
      contextQueue: finalCombined.contextQueue,
      queueIndex: finalCombined.queueIndex,
      activePlaylistId: nextPlaylistId,
      activeContextId: nextContextId,
      playbackContext: nextPlaybackContext,
    });
  };

  // Wire audio deck, AudioBus, and window lifecycle once
  audio.setVolume?.(boot.muted ? 0 : boot.volume);

  bus.registerPlayer(() => {
    if (get().isPlaying) {
      stream.samplePlayback();
      playRequestId++;
      set({ isPlaying: false });
      audio.pause();
      void stream.reportStreamCheckpoint(false);
    }
  });

  bus.registerPlaybackSync(({ accountId, song, playhead, duration }) => {
    const currentAccount = accountSuffix();
    if ((accountId || 'guest') !== currentAccount) return;
    if (song && !isSongAllowedForAccount(song)) return;
    stream.finishPlayback();
    const st = get();
    if (st.isPlaying) {
      playRequestId++;
      audio.pause();
    }
    const songChanged = st.activeSong?.id !== song?.id;
    if (songChanged) {
      authorizedSongId = null;
      userSeekedWhilePaused = false;
      audio.reset();
    }
    const combined = combinedQueue(song, st.userQueue, st.contextQueue);
    set({
      activeSong: song,
      playhead: typeof playhead === 'number' ? playhead : 0,
      duration: typeof duration === 'number' && duration > 0 ? duration : song?.duration || 0,
      isPlaying: false,
      ...(songChanged ? { isPreview: false, previewWindow: null, previewPrompt: null } : {}),
      queue: combined.queue,
      userQueue: combined.userQueue,
      contextQueue: combined.contextQueue,
      queueIndex: combined.queueIndex,
    });
  });

  bus.onRemoteLogout(() => {
    clearUserWorkspace(false);
  });

  bus.onRemoteAccountSwitch(() => {
    clearUserWorkspace(false);
  });

  audio.setOnTimeUpdate((time) => {
    const st = get();
    if (!st.isPlaying) return;
    stream.observePlayback(time);
    set({ playhead: time });
    const now = Date.now();
    if (st.activeSong && now - lastBroadcastAt >= 1000) {
      lastBroadcastAt = now;
      bus.broadcastPlayback(accountSuffix(), st.activeSong, time, st.duration, true);
    }

    if (st.activeSong) {
      if (!st.isPreview && time >= 10 && playCountedSongId !== st.activeSong.id) {
        playCountedSongId = st.activeSong.id;
        void stream.recordSongPlay(st.activeSong.id);
      }

      const dur = st.duration || st.activeSong.duration || 0;
      if (dur >= 4 && time > 0) {
        const remaining = dur - time;
        const sleepMode = st.sleepTimer?.mode;
        const isStoppingAtTrackEnd =
          sleepMode === 'track' ||
          (sleepMode === 'queue' &&
            (st.queueIndex >= 0 ? st.queueIndex : 0) + 1 >= st.queue.length);
        if (!isStoppingAtTrackEnd) {
          if (remaining <= 4.5 && remaining > 0.2) {
            preloadUpcomingTrack();
          }
          if (
            remaining <= 0.38 &&
            remaining > 0.02 &&
            autoCrossfadedSongId !== st.activeSong.id &&
            (!st.isPreview || shouldAutoAdvancePreview(st))
          ) {
            const nextCandidate = peekNextSong();
            if (nextCandidate) {
              autoCrossfadedSongId = st.activeSong.id;
              pendingAutoAdvanceOverlap = true;
              void playNextTrack(true);
            }
          }
        }
      }
    }
  });

  audio.setOnDuration((duration) => {
    if (duration > 0 && isFinite(duration)) {
      const st = get();
      if (st.isPreview) {
        const previewDur = Number(duration.toFixed(3));
        set({
          duration: previewDur,
          previewWindow: st.previewWindow
            ? { ...st.previewWindow, duration: previewDur }
            : null,
        });
        return;
      }
      const dur = duration;
      let updatedTracks = st.tracks;
      let updatedActive = st.activeSong;
      if (updatedActive && updatedActive.duration !== dur) {
        updatedActive = { ...updatedActive, duration: dur };
        updatedTracks = updatedTracks.map((t) =>
          t.song.id === updatedActive!.id ? { ...t, song: updatedActive! } : t,
        );
      }
      set({
        duration: dur,
        activeSong: updatedActive,
        tracks: updatedTracks,
      });
    }
  });

  audio.setOnError?.(() => {
    const st = get();
    if (!st.isPlaying) return;
    stream.finishPlayback();
    playRequestId++;
    authorizedSongId = null;
    bus.release('player');
    set({ isPlaying: false });
    bus.broadcastPlayback(accountSuffix(), st.activeSong, st.playhead, st.duration, false);
  });

  audio.setOnExternalPause?.(() => {
    const st = get();
    if (!st.isPlaying) return;
    stream.samplePlayback();
    playRequestId++;
    bus.release('player');
    set({ isPlaying: false });
    bus.broadcastPlayback(accountSuffix(), st.activeSong, st.playhead, st.duration, false);
    void stream.reportStreamCheckpoint(false);
  });

  audio.setOnEnd(() => {
    const st = get();
    const wasPreview = st.isPreview;
    const finishedSong = st.activeSong;
    stream.finishPlayback();
    authorizedSongId = null;
    stream.setLastPlayhead(0);

    if (st.sleepTimer?.mode === 'track') {
      sleep.expireSleepTimer(false);
      set({ isPlaying: false, playhead: 0 });
      return;
    }

    if (st.sleepTimer?.mode === 'queue') {
      const currentIdx = st.queueIndex >= 0 ? st.queueIndex : 0;
      if (currentIdx + 1 >= st.queue.length) {
        sleep.expireSleepTimer(false);
        set({ isPlaying: false, playhead: 0 });
        return;
      }
    }

    if (wasPreview && !shouldAutoAdvancePreview(st)) {
      audio.pause();
      audio.seek(0);
      bus.release('player');
      set({
        isPlaying: false,
        playhead: 0,
        previewPrompt: finishedSong ? { song: finishedSong, ended: true } : null,
      });
      bus.broadcastPlayback(accountSuffix(), finishedSong, 0, st.duration, false);
      return;
    }

    void playNextTrack(true).then((advanced) => {
      if (!advanced) {
        set({
          isPlaying: false,
          playhead: 0,
          ...(wasPreview && finishedSong
            ? { previewPrompt: { song: finishedSong, ended: true } }
            : {}),
        });
      }
    });
  });

  stream.bindWindowLifecycle();

  return {
    updateSong,
    deleteSong,
    setActiveSong,
    playCollection,
    playSong,
    playQueueIndex,
    playNext,
    addToQueue,
    removeFromQueue,
    moveQueueItem,
    clearUserQueue,
    clearQueue,
    peekNextSong,
    playNextTrack,
    playPreviousTrack,
    setRepeatMode,
    setShuffle,
    toggleAutoplay,
    setSleepTimer: sleep.setSleepTimer,
    reactivateSleepTimer: sleep.reactivateSleepTimer,
    dismissSleepTimerPrompt: sleep.dismissSleepTimerPrompt,
    clearUserWorkspace,
    isCreatorOfSong,
    setPlaying,
    setPlayhead,
    setVolume,
    toggleMuted,
    unlockFullTrack,
    openPreviewPrompt,
    dismissPreviewPrompt,
    replayPreview,
    setUserAddress,
    closeSessionPlayback: stream.closeSessionPlayback,
  };
}
