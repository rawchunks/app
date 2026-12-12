import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { QueryClient } from '@tanstack/react-query';
import { canonical } from '../address';
import { registerAddressGetter } from '../api/client';
import { keys } from '../api/keys';
import type { Song } from '../schema';
import { writeSongs } from '../storage/catalog';
import {
  createPlayerController,
  type AppState,
  type PlayerActions,
  type Preview,
  type Prompt,
} from './player';
import {
  readBootQueueAndAudio,
  type ContextDomain,
  type PlaybackContext,
  type RepeatMode,
  type TransitionDirection,
} from './queue';
import {
  readInitialSleepPrompt,
  type SleepTimerMode,
  type SleepTimerPrompt,
  type SleepTimerState,
} from './sleep';
import { createStudioActions, initialStudioState, type StudioActions } from './studio';

export type {
  ContextDomain,
  PlaybackContext,
  Preview,
  Prompt,
  RepeatMode,
  SleepTimerMode,
  SleepTimerPrompt,
  SleepTimerState,
  TransitionDirection,
};

export type State = AppState;
export type AppStore = AppState & StudioActions & PlayerActions;

let registeredQueryClient: QueryClient | null = null;

export function registerQueryClient(client: QueryClient | null): void {
  registeredQueryClient = client;
}

function syncCreatorSongsCache(
  transform: (songs: Song[]) => Song[],
): void {
  if (!registeredQueryClient) return;
  const st = useStore.getState();
  const activeAddr = canonical(st.userAddress || st.evmAddress || st.svmAddress || '');
  if (activeAddr) {
    let persisted: Song[] | null = null;
    registeredQueryClient.setQueriesData<Song[]>(
      { queryKey: ['songs', 'creator', activeAddr] },
      (prev) => {
        if (!Array.isArray(prev)) return prev;
        const next = transform(prev);
        persisted = next;
        return next;
      },
    );
    if (persisted) {
      writeSongs(persisted, activeAddr);
    }
  }
  registeredQueryClient.setQueryData<Song[]>(keys.songs.public, (prev) =>
    Array.isArray(prev) ? transform(prev) : prev,
  );
}

const boot = readBootQueueAndAudio();
const initialSleepTimerPrompt = readInitialSleepPrompt();

export const useStore = create<AppStore>()(
  subscribeWithSelector((set, get) => {
    const studioActions = createStudioActions((partial) => set(partial));
    const playerActions = createPlayerController(
      boot,
      () => get(),
      (partial) => set(partial),
      {
        getQueryClient: () => registeredQueryClient,
        onSongUpdated: (id, updates) => {
          syncCreatorSongsCache((list) =>
            list.map((s) => (s.id === id ? { ...s, ...updates } : s)),
          );
        },
        onSongDeleted: (id) => {
          syncCreatorSongsCache((list) => list.filter((s) => s.id !== id));
        },
      },
    );

    return {
      // Identity
      userAddress: '',
      evmAddress: null,
      svmAddress: null,
      // Studio
      ...initialStudioState,
      // Sleep
      sleepTimer: null,
      sleepTimerPrompt: initialSleepTimerPrompt,
      // Queue
      queue: boot.queue,
      userQueue: boot.userQueue,
      contextQueue: boot.contextQueue,
      queueIndex: boot.queueIndex,
      repeatMode: boot.repeatMode,
      shuffle: boot.shuffle,
      autoplay: boot.autoplay,
      activePlaylistId: boot.activePlaylistId,
      activeContextId: boot.activeContextId,
      playbackContext: boot.playbackContext,
      transitionDirection: 'direct' as TransitionDirection,
      // Player
      activeSong: boot.activeSong,
      isPlaying: false,
      playhead: 0,
      duration: boot.duration,
      volume: boot.volume,
      muted: boot.muted,
      isPreview: false,
      previewWindow: null,
      previewPrompt: null,
      // Actions
      ...studioActions,
      ...playerActions,
    };
  }),
);

registerAddressGetter(() => useStore.getState().userAddress);

export const store = {
  getState: (): State => useStore.getState(),
  subscribe: (listener: (state: State) => void): (() => void) => {
    listener(useStore.getState());
    return useStore.subscribe((state) => listener(state));
  },
  updateSong: (id: string, updates: Partial<Song>) => useStore.getState().updateSong(id, updates),
  deleteSong: (id: string) => useStore.getState().deleteSong(id),
  setActiveSong: (...args: Parameters<PlayerActions['setActiveSong']>) =>
    useStore.getState().setActiveSong(...args),
  playCollection: (...args: Parameters<PlayerActions['playCollection']>) =>
    useStore.getState().playCollection(...args),
  playSong: (...args: Parameters<PlayerActions['playSong']>) =>
    useStore.getState().playSong(...args),
  playQueueIndex: (index: number) => useStore.getState().playQueueIndex(index),
  playNext: (song: Song) => useStore.getState().playNext(song),
  addToQueue: (song: Song) => useStore.getState().addToQueue(song),
  removeFromQueue: (index: number) => useStore.getState().removeFromQueue(index),
  moveQueueItem: (fromIndex: number, toIndex: number) =>
    useStore.getState().moveQueueItem(fromIndex, toIndex),
  clearUserQueue: () => useStore.getState().clearUserQueue(),
  clearQueue: () => useStore.getState().clearQueue(),
  peekNextSong: () => useStore.getState().peekNextSong(),
  playNextTrack: (fromAutoAdvance?: boolean) =>
    useStore.getState().playNextTrack(fromAutoAdvance),
  playPreviousTrack: () => useStore.getState().playPreviousTrack(),
  setRepeatMode: (mode: RepeatMode) => useStore.getState().setRepeatMode(mode),
  setShuffle: (shuffle: boolean) => useStore.getState().setShuffle(shuffle),
  toggleAutoplay: () => useStore.getState().toggleAutoplay(),
  setSleepTimer: (mode: SleepTimerMode | null) => useStore.getState().setSleepTimer(mode),
  reactivateSleepTimer: () => useStore.getState().reactivateSleepTimer(),
  dismissSleepTimerPrompt: () => useStore.getState().dismissSleepTimerPrompt(),
  clearUserWorkspace: (broadcast?: boolean) => useStore.getState().clearUserWorkspace(broadcast),
  isCreatorOfSong: (
    song: Song | null | undefined,
    additionalAddresses?: (string | null | undefined)[],
  ) => useStore.getState().isCreatorOfSong(song, additionalAddresses),
  setPlaying: (isPlaying: boolean) => useStore.getState().setPlaying(isPlaying),
  setPlayhead: (time: number) => useStore.getState().setPlayhead(time),
  setVolume: (volume: number) => useStore.getState().setVolume(volume),
  toggleMuted: () => useStore.getState().toggleMuted(),
  unlockFullTrack: (targetSongSec?: number) => useStore.getState().unlockFullTrack(targetSongSec),
  openPreviewPrompt: (ended?: boolean, targetSongSec?: number) =>
    useStore.getState().openPreviewPrompt(ended, targetSongSec),
  dismissPreviewPrompt: () => useStore.getState().dismissPreviewPrompt(),
  replayPreview: () => useStore.getState().replayPreview(),
  setGenerating: (isGenerating: boolean) => useStore.getState().setGenerating(isGenerating),
  addTracks: (tracks: Parameters<StudioActions['addTracks']>[0]) =>
    useStore.getState().addTracks(tracks),
  updateTrack: (id: string, updates: Parameters<StudioActions['updateTrack']>[1]) =>
    useStore.getState().updateTrack(id, updates),
  setPendingVoiceId: (...args: Parameters<StudioActions['setPendingVoiceId']>) =>
    useStore.getState().setPendingVoiceId(...args),
  setUserAddress: (
    userAddress: string,
    evmAddress?: string | null,
    svmAddress?: string | null,
  ) => useStore.getState().setUserAddress(userAddress, evmAddress, svmAddress),
  closeSessionPlayback: (token: string | null) =>
    useStore.getState().closeSessionPlayback(token),
};
