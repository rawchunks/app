import { toast } from 'sonner';
import {
  api,
  captureStreamBilling,
  streamOptions,
  type StreamBilling,
} from '../api/client';
import { audio } from '../audio/deck';
import { bus } from '../bus';
import type { GateOptions } from '../gate';
import type { Song } from '../schema';

export interface Playback {
  id: string;
  songId: string;
  billing: StreamBilling;
  alternatives: StreamBilling[];
  intent: string | null;
  observedMs: number;
  durationMs: number;
  acceptedMs: number;
  terminal: boolean;
  exempt: boolean;
  flush: boolean;
  pending?: { paymentIntentId: string; listenedSeconds: number; terminal: boolean };
  running?: Promise<void>;
  admitting?: Promise<any>;
  retry?: ReturnType<typeof setTimeout>;
  failures?: number;
  rejected?: boolean;
}

export const STREAM_STORAGE = 'stream:';

const VALID_STREAM_SOURCES = new Set<string>(['credits', 'session']);

export interface StreamHost {
  getState: () => {
    isPlaying: boolean;
    activeSong: Song | null;
    playhead: number;
    duration: number;
    userAddress: string;
    evmAddress?: string | null;
    svmAddress?: string | null;
    activeContextId: string | null;
  };
  setPaused: () => void;
  incrementPlayRequestId: () => void;
  clearAuthorizedSongId: (songId?: string) => void;
  getAccountSuffix: () => string;
  getViewerAddresses: () => string[];
  isCreatorOfSong: (song: Song | null | undefined) => boolean;
  resumeAfterGate: (options: GateOptions) => void;
  updateSong: (id: string, updates: Partial<Song>) => void;
}

export function createStreamController(host: StreamHost) {
  let playback: Playback | null = null;
  const playbacks = new Map<string, Playback>();
  let lastPlayhead = 0;

  const persistPlayback = (lane: Playback) => {
    if (lane.exempt || lane.rejected || !lane.intent) {
      try {
        localStorage.removeItem(`${STREAM_STORAGE}${lane.id}`);
      } catch { /* Ignore */ }
      return;
    }
    const { running, admitting, retry, ...stored } = lane;
    try {
      localStorage.setItem(
        `${STREAM_STORAGE}${lane.id}`,
        JSON.stringify({ ...stored, observedMs: Math.round(lane.observedMs) }),
      );
    } catch {
      /* Keep the in-memory obligation and attempt page-exit delivery. */
    }
  };

  const removePlayback = (lane: Playback) => {
    playbacks.delete(lane.id);
    if (lane.retry) clearTimeout(lane.retry);
    try {
      localStorage.removeItem(`${STREAM_STORAGE}${lane.id}`);
    } catch { /* Ignore */ }
  };

  const observePlayback = (time: number) => {
    const lane = playback;
    if (lane && !lane.exempt && host.getState().isPlaying) {
      lane.observedMs = Math.min(
        lane.durationMs,
        lane.observedMs + Math.max(0, time - lastPlayhead) * 1000,
      );
      persistPlayback(lane);
      if (Math.round(lane.observedMs) - lane.acceptedMs >= 20000) {
        void drainPlayback(lane);
      }
    }
    lastPlayhead = time;
  };

  const samplePlayback = () => {
    const position = audio.position();
    if (host.getState().isPlaying && position !== null) {
      observePlayback(position);
    }
  };

  const finishPlayback = () => {
    samplePlayback();
    const lane = playback;
    if (lane) {
      lane.terminal = true;
      persistPlayback(lane);
      void drainPlayback(lane);
    }
    playback = null;
  };

  const reportStreamCheckpoint = (terminal = false) => {
    const lane = playback;
    if (!lane) return Promise.resolve();
    lane.terminal ||= terminal;
    lane.flush = true;
    persistPlayback(lane);
    return drainPlayback(lane);
  };

  const failPlayback = (lane: Playback, error: any) => {
    lane.failures = (lane.failures || 0) + 1;
    const status = error?.status;
    const isClientRejection = status >= 400 && status < 500 && status !== 429;
    const isUnadmittedPaid = !lane.intent && !lane.exempt;
    if (isClientRejection || isUnadmittedPaid) {
      lane.rejected = true;
      if (playback === lane) {
        samplePlayback();
        playback = null;
        host.clearAuthorizedSongId(lane.songId);
        audio.pause();
        host.setPaused();
        if (status === 402) {
          host.resumeAfterGate({
            steps: ['funding'],
            action: 'stream',
            reason: 'Out of credits. Add credits to continue.',
            force: true,
          });
        } else {
          toast.error(error?.message || 'Playback payment rejected');
        }
      }
      removePlayback(lane);
      return;
    } else if (!lane.retry) {
      lane.retry = setTimeout(
        () => {
          lane.retry = undefined;
          void drainPlayback(lane);
        },
        Math.min(30000, 1000 * 2 ** Math.min(lane.failures - 1, 5)),
      );
    }
    persistPlayback(lane);
  };

  const admitPlayback = (lane: Playback): Promise<any> => {
    if (lane.admitting) return lane.admitting;
    lane.admitting = (async () => {
      for (;;) {
        const options = streamOptions(lane.billing)!;
        const response = await api.fetch(`/api/songs/${lane.songId}/stream`, {
          ...options,
          headers: { ...options.headers, Accept: 'application/json', 'x-idempotency-key': lane.id },
        });
        const data = await response.json().catch(() => null);
        if ((response.status === 402 || response.status === 401) && lane.alternatives.length) {
          playbacks.delete(lane.id);
          lane.billing = lane.alternatives.shift()!;
          lane.id = crypto.randomUUID();
          if (!lane.exempt) playbacks.set(lane.id, lane);
          persistPlayback(lane);
          continue;
        }
        if (!response.ok) {
          throw Object.assign(new Error(data?.error || 'Stream authorization failed'), {
            status: response.status,
          });
        }
        if (
          !data ||
          (!data.isCreator && (typeof data.paymentIntentId !== 'string' || !data.paymentIntentId))
        ) {
          throw new Error('Missing playback admission');
        }
        lane.exempt = Boolean(data.isCreator);
        lane.intent = data.paymentIntentId || null;
        if (Number.isFinite(data.duration) && data.duration > 0) {
          lane.durationMs = Math.ceil(data.duration * 1000);
          lane.observedMs = Math.min(lane.durationMs, lane.observedMs);
        }
        persistPlayback(lane);
        return data;
      }
    })().finally(() => {
      lane.admitting = undefined;
    });
    return lane.admitting;
  };

  const drainPlayback = (lane: Playback): Promise<void> => {
    if (lane.running) return lane.running;
    if (lane.rejected || lane.exempt || (!lane.intent && lane.terminal && !lane.admitting)) {
      removePlayback(lane);
      return Promise.resolve();
    }
    if (
      !lane.pending &&
      lane.intent &&
      !lane.exempt &&
      (lane.terminal || lane.flush || Math.round(lane.observedMs) - lane.acceptedMs >= 20000)
    ) {
      lane.pending = {
        paymentIntentId: lane.intent,
        listenedSeconds: Math.round(lane.observedMs) / 1000,
        terminal: lane.terminal,
      };
      lane.flush = false;
      persistPlayback(lane);
    }
    lane.running = Promise.resolve().then(async () => {
      try {
        if (!lane.intent && !lane.exempt) await admitPlayback(lane);
        while (
          !lane.exempt &&
          (lane.pending ||
            lane.terminal ||
            lane.flush ||
            Math.round(lane.observedMs) - lane.acceptedMs >= 20000)
        ) {
          if (!lane.pending) {
            lane.pending = {
              paymentIntentId: lane.intent!,
              listenedSeconds: Math.round(lane.observedMs) / 1000,
              terminal: lane.terminal,
            };
            lane.flush = false;
            persistPlayback(lane);
          }
          const pending = lane.pending;
          const options = streamOptions(lane.billing)!;
          const st = host.getState();
          const activeContext = (st.activeContextId || '').toLowerCase();
          const pathname = typeof window !== 'undefined' ? window.location?.pathname || '' : '';
          const isProfileRoute = pathname.startsWith('/workspace') || pathname.startsWith('/profile');
          const isDashboardRoute = pathname.startsWith('/dashboard');
          const playbackContext =
            activeContext || (isDashboardRoute ? 'dashboard' : isProfileRoute ? 'profile' : '');
          const response = await api.fetch(`/api/songs/${lane.songId}/stream/checkpoint`, {
            ...options,
            method: 'POST',
            headers: {
              ...options.headers,
              'Content-Type': 'application/json',
              ...(st.svmAddress ? { 'x-paired-svm-address': st.svmAddress } : {}),
              ...(playbackContext ? { 'x-playback-context': playbackContext } : {}),
            },
            body: JSON.stringify(pending),
          });
          const data = await response.json().catch(() => null);
          const receipt = data?.result;
          if (!response.ok) {
            throw Object.assign(new Error(data?.error || 'Playback payment rejected'), {
              status: response.status,
            });
          }
          if (
            data?.success !== true ||
            !['confirmed', 'queued', 'submitted', 'credited', 'skipped'].includes(receipt?.status) ||
            !Number.isFinite(receipt?.acceptedListenedSeconds) ||
            receipt.acceptedListenedSeconds < pending.listenedSeconds ||
            !/^\d+$/.test(receipt?.billedWei) ||
            !/^\d+$/.test(receipt?.deltaWei)
          ) {
            throw new Error('Checkpoint was not accepted');
          }
          lane.acceptedMs = Math.round(receipt.acceptedListenedSeconds * 1000);
          delete lane.pending;
          lane.failures = 0;
          persistPlayback(lane);
          if (pending.terminal) {
            removePlayback(lane);
            return;
          }
        }
        if (lane.exempt) removePlayback(lane);
      } catch (error) {
        failPlayback(lane, error);
      } finally {
        lane.running = undefined;
      }
    });
    return lane.running;
  };

  const restorePlaybacks = () => {
    try {
      const storedKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(STREAM_STORAGE)) storedKeys.push(key);
      }
      const restored: Playback[] = [];
      for (const key of storedKeys) {
        let lane: any = null;
        try {
          lane = JSON.parse(localStorage.getItem(key)!);
        } catch { /* Ignore */ }
        if (
          !lane?.id ||
          !lane.songId ||
          !lane.billing ||
          !VALID_STREAM_SOURCES.has(String(lane.billing.source)) ||
          !lane.intent ||
          lane.exempt ||
          lane.rejected ||
          !Number.isFinite(lane.observedMs) ||
          !Number.isFinite(lane.acceptedMs)
        ) {
          try {
            localStorage.removeItem(key);
          } catch { /* Ignore */ }
          continue;
        }
        if (playbacks.has(lane.id)) continue;
        lane.terminal = true;
        lane.rejected = false;
        playbacks.set(lane.id, lane);
        restored.push(lane);
      }
      for (const lane of restored) void drainPlayback(lane);
    } catch { /* Ignore */ }
  };

  const createPlayback = (song: Song, exempt: boolean): Playback => {
    const st = host.getState();
    const [billing, ...alternatives] = captureStreamBilling(
      st.userAddress || st.evmAddress || st.svmAddress || '',
    );
    const durationMs =
      song.duration && Number.isFinite(song.duration) && song.duration > 0
        ? Math.ceil(song.duration * 1000)
        : Number.MAX_SAFE_INTEGER;
    const lane: Playback = {
      id: crypto.randomUUID(),
      songId: song.id,
      billing,
      alternatives,
      intent: null,
      observedMs: 0,
      durationMs,
      acceptedMs: 0,
      terminal: false,
      exempt,
      flush: false,
    };
    playback = lane;
    if (!exempt) playbacks.set(lane.id, lane);
    return lane;
  };

  const closeSessionPlayback = async (token: string | null): Promise<boolean> => {
    if (!token) return true;
    const matches = (lane: Playback) =>
      !lane.exempt && lane.billing.source === 'session' && lane.billing.token === token;
    if (playback && matches(playback)) {
      finishPlayback();
      host.incrementPlayRequestId();
      host.clearAuthorizedSongId();
      audio.pause();
      bus.release('player');
      host.setPaused();
      const st = host.getState();
      bus.broadcastPlayback(host.getAccountSuffix(), st.activeSong, st.playhead, st.duration, false);
    }
    const lanes = [...playbacks.values()].filter(matches);
    for (const lane of lanes) {
      lane.terminal = true;
      persistPlayback(lane);
    }
    await Promise.all(lanes.map((lane) => drainPlayback(lane)));
    return lanes.every((lane) => !playbacks.has(lane.id));
  };

  const recordSongPlay = async (songId: string) => {
    const st = host.getState();
    const activeContext = (st.activeContextId || '').toLowerCase();
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '';
    const isCreatorRoute =
      pathname.startsWith('/workspace') ||
      pathname.startsWith('/profile') ||
      pathname.startsWith('/dashboard');
    if (
      activeContext.startsWith('profile') ||
      activeContext.startsWith('dashboard') ||
      isCreatorRoute
    ) {
      return;
    }

    const song = st.activeSong?.id === songId ? st.activeSong : null;
    if (!songId || !song?.public || host.isCreatorOfSong(song)) return;
    try {
      const viewerAddresses = host.getViewerAddresses();
      const effectiveUserAddress =
        st.userAddress || st.evmAddress || st.svmAddress || viewerAddresses[0] || '';
      const pairedSvm = st.svmAddress || viewerAddresses.find((a) => !a.startsWith('0x')) || '';
      const res = await api.fetch(`/api/songs/${songId}/play`, {
        method: 'POST',
        headers: {
          ...(effectiveUserAddress ? { 'x-user-address': effectiveUserAddress } : {}),
          ...(pairedSvm ? { 'x-paired-svm-address': pairedSvm } : {}),
          ...(activeContext ? { 'x-playback-context': activeContext } : {}),
        },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data.plays === 'number' && !data.skipped) {
          host.updateSong(songId, { plays: data.plays, last_played_at: data.last_played_at });
        }
      }
    } catch { /* Ignore play count failures */ }
  };

  const bindWindowLifecycle = () => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('pagehide', () => {
      samplePlayback();
      audio.pause();
      playback = null;
      host.clearAuthorizedSongId();
      host.setPaused();
      host.incrementPlayRequestId();
      for (const lane of playbacks.values()) {
        lane.terminal = true;
        persistPlayback(lane);
        if (lane.intent) {
          const options = streamOptions(lane.billing)!;
          void api
            .fetch(`/api/songs/${lane.songId}/stream/checkpoint`, {
              ...options,
              method: 'POST',
              keepalive: true,
              headers: { ...options.headers, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                paymentIntentId: lane.intent,
                listenedSeconds: Math.round(lane.observedMs) / 1000,
                terminal: true,
              }),
            })
            .catch(() => {});
        }
      }
    });
    window.addEventListener('online', () => {
      for (const lane of playbacks.values()) void drainPlayback(lane);
    });
    queueMicrotask(() => restorePlaybacks());
  };

  return {
    getCurrentPlayback: () => playback,
    clearCurrentIfRejected: () => {
      if (playback?.rejected) {
        host.clearAuthorizedSongId(playback.songId);
        removePlayback(playback);
        playback = null;
      }
    },
    setLastPlayhead: (time: number) => {
      lastPlayhead = time;
    },
    observePlayback,
    samplePlayback,
    finishPlayback,
    reportStreamCheckpoint,
    admitPlayback,
    drainPlayback,
    failPlayback,
    createPlayback,
    closeSessionPlayback,
    recordSongPlay,
    bindWindowLifecycle,
  };
}
