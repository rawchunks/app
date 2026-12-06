import type { Song } from '../schema';
import { readSongs } from '../storage/catalog';
import {
  getAccountSuffix,
  isSongAllowedForAccount,
  readBootAccount,
  type IdentitySlice,
} from './identity';

export type RepeatMode = 'off' | 'all' | 'one';
export type ContextDomain = 'market' | 'playlist' | 'album' | 'creator' | 'workspace' | 'studio' | 'song';
export type TransitionDirection = 'next' | 'prev' | 'direct';

export interface PlaybackContext {
  domain: ContextDomain;
  id: string;
  label: string;
  isPrivate: boolean;
}

export interface StoredQueuePayload {
  userQueue?: Song[];
  contextQueue?: Song[];
  queue?: Song[];
  activePlaylistId?: string | null;
  activeContextId?: string | null;
  playbackContext?: PlaybackContext | null;
}

export interface QueueSlice {
  queue: Song[];
  userQueue: Song[];
  contextQueue: Song[];
  queueIndex: number;
  repeatMode: RepeatMode;
  shuffle: boolean;
  autoplay: boolean;
  activePlaylistId: string | null;
  activeContextId: string | null;
  playbackContext: PlaybackContext | null;
  transitionDirection: TransitionDirection;
}

export const QUEUE_STORAGE_KEYS = {
  playback: 'playback',
  repeat: 'repeatMode',
  shuffle: 'shuffle',
  autoplay: 'autoplay',
  queue: 'queue',
  volume: 'volume',
  muted: 'muted',
} as const;

export function derivePlaybackContext(
  contextId?: string | null,
  playlistId?: string | null,
  songs?: Song[],
  override?: Partial<PlaybackContext>,
): PlaybackContext {
  const rawId =
    (override?.id ?? contextId ?? (playlistId ? `playlist:${playlistId}` : 'market:feed')) ||
    'market:feed';
  const lower = rawId.toLowerCase();

  let domain: ContextDomain = override?.domain ?? 'market';
  let label = override?.label ?? '';
  let isPrivate = override?.isPrivate ?? false;

  if (!override?.domain) {
    if (lower.startsWith('studio')) domain = 'studio';
    else if (
      lower.startsWith('workspace') ||
      lower.startsWith('profile') ||
      lower.startsWith('dashboard') ||
      lower.startsWith('voice:')
    )
      domain = 'workspace';
    else if (lower.startsWith('playlist:') || playlistId) domain = 'playlist';
    else if (lower.startsWith('album:')) domain = 'album';
    else if (lower.startsWith('creator:')) domain = 'creator';
    else if (lower.startsWith('song:')) domain = 'song';
    else domain = 'market';
  }

  if (override?.isPrivate === undefined) {
    const allNonPublic = Boolean(songs && songs.length > 0 && songs.every((s) => !s.public));
    isPrivate =
      domain === 'studio' ||
      lower.startsWith('workspace:draft') ||
      lower.startsWith('voice:') ||
      allNonPublic;
  }

  if (!label) {
    if (lower === 'studio:feed') label = 'Studio · Variations';
    else if (lower === 'workspace:drafts') label = 'Workspace · Drafts';
    else if (lower === 'workspace:published' || lower === 'dashboard:published')
      label = 'Dashboard · Published';
    else if (lower === 'workspace:licenses') label = 'Workspace · Licenses';
    else if (lower.startsWith('voice:')) label = 'Workspace · Voice';
    else if (lower === 'liked-crate' || lower === 'market:liked') label = 'Liked Tracks';
    else if (lower === 'market:new' || lower === 'pulse-new' || lower === 'latest')
      label = 'Market · New';
    else if (lower === 'market:popular' || lower === 'pulse-popular' || lower === 'popular')
      label = 'Market · Popular';
    else if (lower === 'market:radio') label = 'Market · Radio';
    else if (lower.startsWith('playlist:')) label = 'Playlist';
    else if (lower.startsWith('album:')) label = 'Album';
    else if (lower.startsWith('creator:')) label = 'Creator Releases';
    else if (lower.startsWith('song:')) label = 'Track';
    else label = 'Market';
  }

  return { domain, id: rawId, label, isPrivate };
}

export function buildCombinedQueue(
  identity: IdentitySlice,
  loadedAccountKey: string,
  activeSong: Song | null,
  userQueue: Song[],
  contextQueue: Song[],
  additionalAddresses?: (string | null | undefined)[],
  strictExplicit = false,
): { queue: Song[]; userQueue: Song[]; contextQueue: Song[]; queueIndex: number } {
  const allowedActive =
    activeSong &&
    isSongAllowedForAccount(identity, loadedAccountKey, activeSong, additionalAddresses, strictExplicit)
      ? activeSong
      : null;

  const seenUser = new Set<string>();
  const cleanUser: Song[] = [];
  for (const s of userQueue) {
    if (!s || !isSongAllowedForAccount(identity, loadedAccountKey, s, additionalAddresses, strictExplicit))
      continue;
    if (allowedActive && s.id === allowedActive.id) continue;
    if (!seenUser.has(s.id)) {
      seenUser.add(s.id);
      cleanUser.push(s);
    }
  }

  const seenContext = new Set<string>();
  const cleanContext: Song[] = [];
  for (const s of contextQueue) {
    if (!s || !isSongAllowedForAccount(identity, loadedAccountKey, s, additionalAddresses, strictExplicit))
      continue;
    if (allowedActive && s.id === allowedActive.id) continue;
    if (seenUser.has(s.id) || seenContext.has(s.id)) continue;
    seenContext.add(s.id);
    cleanContext.push(s);
  }

  const queue = allowedActive
    ? [allowedActive, ...cleanUser, ...cleanContext]
    : [...cleanUser, ...cleanContext];
  const queueIndex = queue.length > 0 ? 0 : -1;
  return { queue, userQueue: cleanUser, contextQueue: cleanContext, queueIndex };
}

export function persistQueueState(
  identity: IdentitySlice,
  loadedAccountKey: string,
  params: {
    queue: Song[];
    userQueue: Song[];
    contextQueue: Song[];
    activeSong: Song | null;
    playhead: number;
    duration: number;
    activePlaylistId: string | null;
    activeContextId: string | null;
    playbackContext: PlaybackContext | null;
  },
): void {
  if (typeof window === 'undefined') return;
  try {
    const suffix = getAccountSuffix(identity, loadedAccountKey);
    const allowedUser = params.userQueue
      .filter((s) => isSongAllowedForAccount(identity, loadedAccountKey, s))
      .slice(0, 50);
    const allowedContext = params.contextQueue
      .filter((s) => isSongAllowedForAccount(identity, loadedAccountKey, s))
      .slice(0, 100);
    const allowedQueue = params.queue
      .filter((s) => isSongAllowedForAccount(identity, loadedAccountKey, s))
      .slice(0, 100);
    const payload: StoredQueuePayload = {
      userQueue: allowedUser,
      contextQueue: allowedContext,
      queue: allowedQueue,
      activePlaylistId: params.activePlaylistId,
      activeContextId: params.activeContextId,
      playbackContext: params.playbackContext,
    };
    localStorage.setItem(`${QUEUE_STORAGE_KEYS.queue}:${suffix}`, JSON.stringify(payload));
    if (params.activeSong && isSongAllowedForAccount(identity, loadedAccountKey, params.activeSong)) {
      localStorage.setItem(
        `${QUEUE_STORAGE_KEYS.playback}:${suffix}`,
        JSON.stringify({
          song: params.activeSong,
          playhead: params.playhead,
          duration: params.duration || params.activeSong.duration || 0,
        }),
      );
    } else {
      localStorage.removeItem(`${QUEUE_STORAGE_KEYS.playback}:${suffix}`);
    }
  } catch { /* Ignore storage quota errors */ }
}

export function readAccountScopedQueue(suffix: string): {
  userQueue?: Song[];
  contextQueue?: Song[];
  activePlaylistId?: string | null;
  activeContextId?: string | null;
  playbackContext?: PlaybackContext | null;
  activeSong?: Song | null;
} {
  const result: {
    userQueue?: Song[];
    contextQueue?: Song[];
    activePlaylistId?: string | null;
    activeContextId?: string | null;
    playbackContext?: PlaybackContext | null;
    activeSong?: Song | null;
  } = {};
  if (typeof window === 'undefined') return result;
  try {
    const rawQueue = localStorage.getItem(`${QUEUE_STORAGE_KEYS.queue}:${suffix}`);
    if (rawQueue) {
      const parsed = JSON.parse(rawQueue) as StoredQueuePayload | Song[];
      if (Array.isArray(parsed)) {
        result.contextQueue = parsed;
      } else if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.userQueue)) result.userQueue = parsed.userQueue;
        if (Array.isArray(parsed.contextQueue)) result.contextQueue = parsed.contextQueue;
        else if (Array.isArray(parsed.queue)) result.contextQueue = parsed.queue;
        if (typeof parsed.activePlaylistId === 'string') result.activePlaylistId = parsed.activePlaylistId;
        if (typeof parsed.activeContextId === 'string') result.activeContextId = parsed.activeContextId;
        if (parsed.playbackContext && typeof parsed.playbackContext.id === 'string') {
          result.playbackContext = parsed.playbackContext;
        }
      }
    }
    const rawPlayback = localStorage.getItem(`${QUEUE_STORAGE_KEYS.playback}:${suffix}`);
    if (rawPlayback) {
      const parsedPlayback = JSON.parse(rawPlayback);
      if (parsedPlayback?.song && typeof parsedPlayback.song.id === 'string') {
        result.activeSong = parsedPlayback.song as Song;
      }
    }
  } catch { /* Ignore malformed storage */ }
  return result;
}

export function getPublicCatalog(): Song[] {
  const cachedPublic = readSongs('public') || [];
  const map = new Map<string, Song>();
  for (const s of cachedPublic) {
    if (s && s.id && s.public && !map.has(s.id)) map.set(s.id, s);
  }
  return Array.from(map.values());
}

export interface BootQueueAndAudio {
  loadedAccountKey: string;
  activeSong: Song | null;
  duration: number;
  volume: number;
  muted: boolean;
  queue: Song[];
  userQueue: Song[];
  contextQueue: Song[];
  queueIndex: number;
  repeatMode: RepeatMode;
  shuffle: boolean;
  autoplay: boolean;
  activePlaylistId: string | null;
  activeContextId: string | null;
  playbackContext: PlaybackContext | null;
  contextOriginSongs: Song[];
}

export function readBootQueueAndAudio(): BootQueueAndAudio {
  let initialSong: Song | null = null;
  let initialDuration = 0;
  let initialRepeat: RepeatMode = 'off';
  let initialShuffle = false;
  let initialAutoplay = false;
  let initialUserQueue: Song[] = [];
  let initialContextQueue: Song[] = [];
  let initialQueue: Song[] = [];
  let initialQueueIndex = -1;
  let initialActivePlaylistId: string | null = null;
  let initialActiveContextId: string | null = null;
  let initialPlaybackContext: PlaybackContext | null = null;
  let initialVolume = 0.85;
  let initialMuted = false;

  const { key: initialAccountKey, addresses: bootAddresses } = readBootAccount();

  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(QUEUE_STORAGE_KEYS.queue);
      localStorage.removeItem(QUEUE_STORAGE_KEYS.playback);

      const isAllowedForBoot = (item: any): item is Song => {
        if (!item || typeof item.id !== 'string') return false;
        if (item.public === true) return true;
        if (initialAccountKey === 'guest') return false;
        const creator = typeof item.creator === 'string' ? item.creator.trim().toLowerCase() : '';
        return Boolean(creator && bootAddresses.has(creator));
      };

      const rawPlayback = localStorage.getItem(`${QUEUE_STORAGE_KEYS.playback}:${initialAccountKey}`);
      if (rawPlayback) {
        const parsed = JSON.parse(rawPlayback);
        if (isAllowedForBoot(parsed?.song)) {
          const bootSong: Song = parsed.song;
          initialSong = bootSong;
          initialDuration =
            typeof parsed.duration === 'number' && parsed.duration > 0
              ? parsed.duration
              : bootSong.duration || 0;
        }
      }
      const savedRepeat = localStorage.getItem(QUEUE_STORAGE_KEYS.repeat);
      if (savedRepeat === 'off' || savedRepeat === 'all' || savedRepeat === 'one') {
        initialRepeat = savedRepeat;
      }
      const savedShuffle = localStorage.getItem(QUEUE_STORAGE_KEYS.shuffle);
      if (savedShuffle !== null) initialShuffle = savedShuffle === 'true';
      const savedAutoplay = localStorage.getItem(QUEUE_STORAGE_KEYS.autoplay);
      if (savedAutoplay !== null) initialAutoplay = savedAutoplay === 'true';
      const savedVolume = localStorage.getItem(QUEUE_STORAGE_KEYS.volume);
      if (savedVolume !== null) {
        const parsedVol = Number(savedVolume);
        if (Number.isFinite(parsedVol)) initialVolume = Math.max(0, Math.min(1, parsedVol));
      }
      const savedMuted = localStorage.getItem(QUEUE_STORAGE_KEYS.muted);
      if (savedMuted !== null) initialMuted = savedMuted === 'true';

      const savedQueue = localStorage.getItem(`${QUEUE_STORAGE_KEYS.queue}:${initialAccountKey}`);
      if (savedQueue) {
        const parsedQueue = JSON.parse(savedQueue) as StoredQueuePayload | Song[];
        if (Array.isArray(parsedQueue)) {
          initialContextQueue = parsedQueue.filter(isAllowedForBoot);
        } else if (parsedQueue && typeof parsedQueue === 'object') {
          if (Array.isArray(parsedQueue.userQueue)) {
            initialUserQueue = parsedQueue.userQueue.filter(isAllowedForBoot);
          }
          if (Array.isArray(parsedQueue.contextQueue)) {
            initialContextQueue = parsedQueue.contextQueue.filter(isAllowedForBoot);
          } else if (Array.isArray(parsedQueue.queue)) {
            initialContextQueue = parsedQueue.queue.filter(isAllowedForBoot);
          }
          if (typeof parsedQueue.activePlaylistId === 'string') {
            initialActivePlaylistId = parsedQueue.activePlaylistId;
          }
          if (typeof parsedQueue.activeContextId === 'string') {
            initialActiveContextId = parsedQueue.activeContextId;
          }
          if (parsedQueue.playbackContext && typeof parsedQueue.playbackContext.id === 'string') {
            initialPlaybackContext = parsedQueue.playbackContext;
          }
        }
      }
    } catch { /* Ignore storage errors */ }
  }

  let contextOriginSongs: Song[] = [];
  if (initialSong) {
    initialUserQueue = initialUserQueue.filter((s) => s.id !== initialSong!.id);
    const userIds = new Set(initialUserQueue.map((s) => s.id));
    initialContextQueue = initialContextQueue.filter(
      (s) => s.id !== initialSong!.id && !userIds.has(s.id),
    );
    initialQueue = [initialSong, ...initialUserQueue, ...initialContextQueue];
    initialQueueIndex = 0;
    contextOriginSongs = [initialSong, ...initialContextQueue];
  } else {
    const userIds = new Set(initialUserQueue.map((s) => s.id));
    initialContextQueue = initialContextQueue.filter((s) => !userIds.has(s.id));
    initialQueue = [...initialUserQueue, ...initialContextQueue];
    initialQueueIndex = initialQueue.length > 0 ? 0 : -1;
    if (initialQueue.length > 0) {
      initialSong = initialQueue[0];
      initialDuration = initialSong.duration || 0;
      initialUserQueue = initialUserQueue.filter((s) => s.id !== initialSong!.id);
      initialContextQueue = initialContextQueue.filter((s) => s.id !== initialSong!.id);
      contextOriginSongs = [initialSong, ...initialContextQueue];
    }
  }

  if (initialSong && !initialPlaybackContext) {
    initialPlaybackContext = derivePlaybackContext(
      initialActiveContextId,
      initialActivePlaylistId,
      contextOriginSongs,
    );
  }

  return {
    loadedAccountKey: initialAccountKey,
    activeSong: initialSong,
    duration: initialDuration,
    volume: initialVolume,
    muted: initialMuted,
    queue: initialQueue,
    userQueue: initialUserQueue,
    contextQueue: initialContextQueue,
    queueIndex: initialQueueIndex,
    repeatMode: initialRepeat,
    shuffle: initialShuffle,
    autoplay: initialAutoplay,
    activePlaylistId: initialActivePlaylistId,
    activeContextId: initialActiveContextId,
    playbackContext: initialPlaybackContext,
    contextOriginSongs,
  };
}
