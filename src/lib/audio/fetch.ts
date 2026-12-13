import { decodeAudioBuffer } from './decode';
import { api, API_URL } from '../api/client';
import { readCachedAudio, writeCachedAudio } from '../storage/media';

let cachedApiOrigin: string | null = null;

function isApiOriginUrl(url: string): boolean {
  try {
    if (!cachedApiOrigin) cachedApiOrigin = new URL(API_URL).origin;
    const base = typeof window !== 'undefined' ? window.location.href : API_URL;
    return new URL(url, base).origin === cachedApiOrigin;
  } catch (err) {
    console.warn('[audio] Failed to resolve audio origin:', err);
    return false;
  }
}

export type AudioLoadPriority = 'high' | 'normal' | 'low';

const MAX_BACKGROUND_CONCURRENCY = 6;
export const MAX_DECODED_BUFFER_CACHE_ENTRIES = 24;

let activeBackgroundFetches = 0;

interface QueuedFetch {
  url: string;
  priority: 'normal' | 'low';
  start: (asHigh: boolean) => void;
  abort: () => void;
}

interface InFlightFetch {
  promise: Promise<ArrayBuffer>;
  controller: AbortController;
  isHigh: boolean;
  subscribers: number;
  queued: QueuedFetch | null;
}

interface Decode {
  promise: Promise<AudioBuffer>;
  controller: AbortController;
  subscribers: number;
  settled: boolean;
}

const backgroundQueue: QueuedFetch[] = [];
const inFlightFetches = new Map<string, InFlightFetch>();
const decodedBufferCache = new Map<string, Decode>();
const resolvedDecodedBuffers = new Map<string, AudioBuffer>();

function createAbortError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === 'AbortError') return reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return new DOMException(reason.message || 'Aborted audio fetch', 'AbortError');
  }
  return new DOMException('Aborted audio fetch', 'AbortError');
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError');
}

function attachFetchSubscriber(
  url: string,
  entry: InFlightFetch,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  entry.subscribers++;
  if (!signal) {
    return entry.promise;
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && inFlightFetches.get(url) === entry) {
        if (entry.queued) {
          const queued = entry.queued;
          entry.queued = null;
          const idx = backgroundQueue.indexOf(queued);
          if (idx !== -1) backgroundQueue.splice(idx, 1);
          queued.abort();
        } else {
          inFlightFetches.delete(url);
          entry.controller.abort(createAbortError(signal.reason));
        }
      }
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (buf) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(buf);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function attachDecodeSubscriber(
  url: string,
  entry: Decode,
  signal?: AbortSignal,
): Promise<AudioBuffer> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  entry.subscribers++;
  if (!signal) {
    return entry.promise;
  }
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (!entry.settled && entry.subscribers === 0 && decodedBufferCache.get(url) === entry) {
        decodedBufferCache.delete(url);
        entry.controller.abort(createAbortError(signal.reason));
      }
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (decoded) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(decoded);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const rawListeners = new Set<(url: string, raw: ArrayBuffer) => void>();
const decodedListeners = new Set<(url: string, decoded: AudioBuffer) => void>();

export function onAudioFetched(listener: (url: string, raw: ArrayBuffer) => void): () => void {
  rawListeners.add(listener);
  return () => {
    rawListeners.delete(listener);
  };
}

export function onAudioDecoded(listener: (url: string, decoded: AudioBuffer) => void): () => void {
  decodedListeners.add(listener);
  return () => {
    decodedListeners.delete(listener);
  };
}

export function getCachedDecodedAudioBuffer(url: string): AudioBuffer | null {
  if (!url) return null;
  const cached = resolvedDecodedBuffers.get(url);
  if (!cached) return null;
  // Refresh LRU order
  resolvedDecodedBuffers.delete(url);
  resolvedDecodedBuffers.set(url, cached);
  return cached;
}

export function setCachedDecodedAudioBuffer(url: string, buffer: AudioBuffer): void {
  if (!url || !buffer) return;
  resolvedDecodedBuffers.delete(url);
  while (resolvedDecodedBuffers.size >= MAX_DECODED_BUFFER_CACHE_ENTRIES) {
    const oldest = resolvedDecodedBuffers.keys().next().value;
    if (oldest !== undefined) resolvedDecodedBuffers.delete(oldest);
    else break;
  }
  resolvedDecodedBuffers.set(url, buffer);
}

export function clearMemoryAudioCaches(): void {
  decodedBufferCache.clear();
  resolvedDecodedBuffers.clear();
}

function pumpBackgroundQueue(): void {
  while (activeBackgroundFetches < MAX_BACKGROUND_CONCURRENCY && backgroundQueue.length > 0) {
    const next = backgroundQueue.shift()!;
    activeBackgroundFetches++;
    next.start(false);
  }
}

let pendingAbortTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPendingAudioFetchAbort(): void {
  if (pendingAbortTimer !== null) {
    clearTimeout(pendingAbortTimer);
    pendingAbortTimer = null;
  }
}

export function abortBackgroundAudioFetches(immediate = false): void {
  cancelPendingAudioFetchAbort();
  const executeAbort = () => {
    pendingAbortTimer = null;
    while (backgroundQueue.length > 0) {
      const queued = backgroundQueue.shift()!;
      queued.abort();
    }
    for (const [, entry] of inFlightFetches) {
      entry.queued = null;
      entry.controller.abort(new DOMException('Aborted background audio fetch', 'AbortError'));
    }
    inFlightFetches.clear();
    activeBackgroundFetches = 0;
  };
  if (immediate) {
    executeAbort();
  } else {
    pendingAbortTimer = setTimeout(executeAbort, 0);
  }
}

export interface AudioFetchOptions {
  songId?: string;
  signal?: AbortSignal;
}

export function fetchAudioArrayBuffer(
  url: string,
  priority: AudioLoadPriority = 'normal',
  opts?: AudioFetchOptions,
): Promise<ArrayBuffer> {
  if (!url) return Promise.reject(new Error('Audio source is required'));
  if (opts?.signal?.aborted) {
    return Promise.reject(createAbortError(opts.signal.reason));
  }
  cancelPendingAudioFetchAbort();

  if (priority === 'high') {
    const queuedIdx = backgroundQueue.findIndex((item) => item.url === url);
    if (queuedIdx !== -1) {
      const [promoted] = backgroundQueue.splice(queuedIdx, 1);
      promoted.start(true);
    }
    const existingInFlight = inFlightFetches.get(url);
    if (existingInFlight && !existingInFlight.isHigh) {
      existingInFlight.isHigh = true;
      activeBackgroundFetches = Math.max(0, activeBackgroundFetches - 1);
      pumpBackgroundQueue();
    }
  }

  const existing = inFlightFetches.get(url);
  if (existing) {
    return attachFetchSubscriber(url, existing, opts?.signal);
  }

  const controller = new AbortController();
  const entryState: InFlightFetch = {
    promise: Promise.resolve(new ArrayBuffer(0)),
    controller,
    isHigh: priority === 'high',
    subscribers: 0,
    queued: null,
  };

  const doFetch = async (): Promise<ArrayBuffer> => {
    if (controller.signal.aborted) {
      throw createAbortError(controller.signal.reason);
    }
    if (url.startsWith('opfs://')) {
      const opfsKey = url.slice('opfs://'.length);
      if (!opfsKey) {
        throw new Error('Saved local audio key is empty');
      }
      const { opfsStore } = await import('../daw/worker/pool');
      const stream = opfsStore.openVirtualSampleStream(opfsKey, 262_144);
      const first = await stream.readNext();
      if (first && first.byteLength > 0) {
        const total = stream.totalBytes ?? first.byteLength;
        if (first.byteLength >= total) {
          return first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength) as ArrayBuffer;
        }
        const merged = new Uint8Array(total);
        merged.set(first, 0);
        let offset = first.byteLength;
        while (offset < total) {
          const chunk = await stream.readNext();
          if (!chunk || chunk.byteLength === 0) break;
          const take = Math.min(chunk.byteLength, total - offset);
          merged.set(chunk.subarray(0, take), offset);
          offset += take;
        }
        return merged.buffer.slice(0, offset);
      }
      const res = await opfsStore.get(opfsKey);
      if (!res.bytes || res.bytes.byteLength === 0) {
        throw new Error('Saved local audio could not be loaded');
      }
      return res.bytes;
    }
    if (url.startsWith('cas://')) {
      const hash = url.slice('cas://'.length).trim();
      if (!hash) {
        throw new Error('Content-addressed audio hash is empty');
      }
      let resolvedSongId = opts?.songId?.trim() || undefined;
      if (!resolvedSongId) {
        try {
          const { useDawStore } = await import('../daw/store');
          const activeSongId = useDawStore.getState().songId;
          if (typeof activeSongId === 'string' && activeSongId.trim()) {
            resolvedSongId = activeSongId.trim();
          }
        } catch (err) {
          console.warn('[audio/fetch] Failed to read active songId for cas:// fetch:', err);
        }
      }
      const { fetchCasChunk } = await import('../daw/cas');
      return fetchCasChunk(hash, resolvedSongId, { signal: controller.signal });
    }
    const cachedBuf = await readCachedAudio(url);
    if (controller.signal.aborted) {
      throw createAbortError(controller.signal.reason);
    }
    if (cachedBuf && cachedBuf.byteLength > 0) {
      return cachedBuf;
    }
    const response = isApiOriginUrl(url)
      ? await api.fetch(url, { signal: controller.signal })
      : await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Failed to load waveform (${response.status})`);
    const buf = await response.arrayBuffer();
    if (controller.signal.aborted) {
      throw createAbortError(controller.signal.reason);
    }
    void writeCachedAudio(url, buf, response.headers?.get?.('content-type') || 'audio/wav');
    return buf;
  };

  let raw: Promise<ArrayBuffer>;
  if (priority === 'high' || activeBackgroundFetches < MAX_BACKGROUND_CONCURRENCY) {
    if (!entryState.isHigh) {
      activeBackgroundFetches++;
    }
    raw = doFetch().finally(() => {
      if (inFlightFetches.get(url) === entryState) {
        inFlightFetches.delete(url);
      }
      if (!entryState.isHigh) {
        activeBackgroundFetches = Math.max(0, activeBackgroundFetches - 1);
        pumpBackgroundQueue();
      }
    });
  } else {
    raw = new Promise<ArrayBuffer>((resolve, reject) => {
      const queuedPriority: 'normal' | 'low' = priority === 'low' ? 'low' : 'normal';
      const queuedEntry: QueuedFetch = {
        url,
        priority: queuedPriority,
        start: (asHigh: boolean) => {
          entryState.queued = null;
          if (asHigh) entryState.isHigh = true;
          doFetch()
            .then(resolve, reject)
            .finally(() => {
              if (inFlightFetches.get(url) === entryState) {
                inFlightFetches.delete(url);
              }
              if (!entryState.isHigh) {
                activeBackgroundFetches = Math.max(0, activeBackgroundFetches - 1);
                pumpBackgroundQueue();
              }
            });
        },
        abort: () => {
          entryState.queued = null;
          if (inFlightFetches.get(url) === entryState) {
            inFlightFetches.delete(url);
          }
          controller.abort(new DOMException('Aborted background audio fetch', 'AbortError'));
          reject(new DOMException('Aborted background audio fetch', 'AbortError'));
        },
      };
      entryState.queued = queuedEntry;
      if (queuedPriority === 'normal') {
        const firstLowIdx = backgroundQueue.findIndex((item) => item.priority === 'low');
        if (firstLowIdx === -1) backgroundQueue.push(queuedEntry);
        else backgroundQueue.splice(firstLowIdx, 0, queuedEntry);
      } else {
        backgroundQueue.push(queuedEntry);
      }
      pumpBackgroundQueue();
    });
  }

  raw.catch((err) => {
    if (isAbortError(err)) return;
    console.warn('[audio/fetch] audio buffer fetch rejected:', err);
  });
  entryState.promise = raw;
  inFlightFetches.set(url, entryState);
  return attachFetchSubscriber(url, entryState, opts?.signal);
}

export function getDecodedAudioBuffer(
  url: string,
  priority: AudioLoadPriority = 'normal',
  opts?: AudioFetchOptions,
): Promise<AudioBuffer> {
  if (!url) return Promise.reject(new Error('Audio source is required'));
  if (opts?.signal?.aborted) {
    return Promise.reject(createAbortError(opts.signal.reason));
  }
  cancelPendingAudioFetchAbort();
  const cached = decodedBufferCache.get(url);
  if (cached) {
    // Refresh LRU position on hit
    decodedBufferCache.delete(url);
    decodedBufferCache.set(url, cached);
    if (priority === 'high') {
      void fetchAudioArrayBuffer(url, 'high', opts?.songId ? { songId: opts.songId } : undefined).catch((err) => {
        if (!isAbortError(err)) {
          console.warn('[audio/fetch] high-priority audio prefetch warning:', err);
        }
      });
    }
    return attachDecodeSubscriber(url, cached, opts?.signal);
  }
  const syncBuffer = getCachedDecodedAudioBuffer(url);
  if (syncBuffer) {
    return Promise.resolve(syncBuffer);
  }
  const controller = new AbortController();
  const pending = fetchAudioArrayBuffer(url, priority, {
    ...(opts?.songId ? { songId: opts.songId } : {}),
    signal: controller.signal,
  }).then(async (raw) => {
    if (controller.signal.aborted) {
      throw createAbortError(controller.signal.reason);
    }
    for (const listener of rawListeners) {
      try {
        listener(url, raw);
      } catch (err) {
        console.warn('[audio/fetch] raw listener error:', err);
      }
    }
    const decoded = await decodeAudioBuffer(raw);
    if (controller.signal.aborted) {
      throw createAbortError(controller.signal.reason);
    }
    setCachedDecodedAudioBuffer(url, decoded);
    for (const listener of decodedListeners) {
      try {
        listener(url, decoded);
      } catch (err) {
        console.warn('[audio/fetch] decoded listener error:', err);
      }
    }
    return decoded;
  });
  const entry: Decode = {
    promise: pending,
    controller,
    subscribers: 0,
    settled: false,
  };
  decodedBufferCache.delete(url);
  while (decodedBufferCache.size >= MAX_DECODED_BUFFER_CACHE_ENTRIES) {
    const oldest = decodedBufferCache.keys().next().value;
    if (oldest !== undefined) decodedBufferCache.delete(oldest);
    else break;
  }
  decodedBufferCache.set(url, entry);
  pending.then(
    () => {
      entry.settled = true;
    },
    (err) => {
      entry.settled = true;
      if (!isAbortError(err)) {
        console.warn('[audio/fetch] decoded buffer promise failed:', err);
      }
      if (decodedBufferCache.get(url) === entry) {
        decodedBufferCache.delete(url);
      }
    },
  );
  return attachDecodeSubscriber(url, entry, opts?.signal);
}
