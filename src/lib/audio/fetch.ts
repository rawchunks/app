import { decodeAudioBuffer } from './decode';
import { readCachedAudio, writeCachedAudio } from '../storage/media';

export type AudioLoadPriority = 'high' | 'normal';

const MAX_BACKGROUND_CONCURRENCY = 3;
export const MAX_DECODED_BUFFER_CACHE_ENTRIES = 6;

let activeBackgroundFetches = 0;

interface QueuedFetch {
  url: string;
  start: (asHigh: boolean) => void;
  abort: () => void;
}

interface InFlightFetch {
  promise: Promise<ArrayBuffer>;
  controller: AbortController;
  isHigh: boolean;
}

const backgroundQueue: QueuedFetch[] = [];
const inFlightFetches = new Map<string, InFlightFetch>();
const decodedBufferCache = new Map<string, Promise<AudioBuffer>>();
const resolvedDecodedBuffers = new Map<string, AudioBuffer>();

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

export function fetchAudioArrayBuffer(
  url: string,
  priority: AudioLoadPriority = 'normal',
): Promise<ArrayBuffer> {
  if (!url) return Promise.reject(new Error('Audio source is required'));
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
    return existing.promise;
  }

  const controller = new AbortController();
  const entryState: InFlightFetch = {
    promise: Promise.resolve(new ArrayBuffer(0)),
    controller,
    isHigh: priority === 'high',
  };

  const doFetch = async (): Promise<ArrayBuffer> => {
    const cachedBuf = await readCachedAudio(url);
    if (cachedBuf && cachedBuf.byteLength > 0) {
      return cachedBuf;
    }
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Failed to load waveform (${response.status})`);
    const buf = await response.arrayBuffer();
    void writeCachedAudio(url, buf, response.headers?.get?.('content-type') || 'audio/wav');
    return buf;
  };

  let raw: Promise<ArrayBuffer>;
  if (priority === 'high' || activeBackgroundFetches < MAX_BACKGROUND_CONCURRENCY) {
    if (!entryState.isHigh) {
      activeBackgroundFetches++;
    }
    raw = doFetch().finally(() => {
      inFlightFetches.delete(url);
      if (!entryState.isHigh) {
        activeBackgroundFetches = Math.max(0, activeBackgroundFetches - 1);
        pumpBackgroundQueue();
      }
    });
  } else {
    raw = new Promise<ArrayBuffer>((resolve, reject) => {
      const queuedEntry: QueuedFetch = {
        url,
        start: (asHigh: boolean) => {
          if (asHigh) entryState.isHigh = true;
          doFetch()
            .then(resolve, reject)
            .finally(() => {
              inFlightFetches.delete(url);
              if (!entryState.isHigh) {
                activeBackgroundFetches = Math.max(0, activeBackgroundFetches - 1);
                pumpBackgroundQueue();
              }
            });
        },
        abort: () => {
          inFlightFetches.delete(url);
          controller.abort(new DOMException('Aborted background audio fetch', 'AbortError'));
          reject(new DOMException('Aborted background audio fetch', 'AbortError'));
        },
      };
      backgroundQueue.push(queuedEntry);
      pumpBackgroundQueue();
    });
  }

  raw.catch(() => {});
  entryState.promise = raw;
  inFlightFetches.set(url, entryState);
  return raw;
}

export function getDecodedAudioBuffer(
  url: string,
  priority: AudioLoadPriority = 'normal',
): Promise<AudioBuffer> {
  if (!url) return Promise.reject(new Error('Audio source is required'));
  cancelPendingAudioFetchAbort();
  const cached = decodedBufferCache.get(url);
  if (cached) {
    if (priority === 'high') {
      void fetchAudioArrayBuffer(url, 'high').catch(() => {});
    }
    return cached;
  }
  const syncBuffer = getCachedDecodedAudioBuffer(url);
  if (syncBuffer) {
    return Promise.resolve(syncBuffer);
  }
  const pending = fetchAudioArrayBuffer(url, priority).then(async (raw) => {
    for (const listener of rawListeners) {
      try {
        listener(url, raw);
      } catch { /* non-fatal peak warmup */ }
    }
    const decoded = await decodeAudioBuffer(raw);
    setCachedDecodedAudioBuffer(url, decoded);
    for (const listener of decodedListeners) {
      try {
        listener(url, decoded);
      } catch { /* non-fatal peak warmup */ }
    }
    return decoded;
  });
  if (decodedBufferCache.size >= MAX_DECODED_BUFFER_CACHE_ENTRIES) {
    const oldest = decodedBufferCache.keys().next().value;
    if (oldest !== undefined) decodedBufferCache.delete(oldest);
  }
  decodedBufferCache.set(url, pending);
  pending.catch(() => decodedBufferCache.delete(url));
  return pending;
}
