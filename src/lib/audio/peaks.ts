import { decodeAudioBuffer, parseWav } from './decode';
import {
  fetchAudioArrayBuffer,
  getDecodedAudioBuffer,
  onAudioDecoded,
  onAudioFetched,
  type AudioLoadPriority,
} from './fetch';
import { api, API_URL } from '../api/client';
import { compose } from '../api/compose';
import {
  readAllPeakRecords,
  readPeaksRecord,
  writePeaksRecord,
  type PeakRecord,
} from '../storage/media';

export interface BipolarPeaks {
  mins: Float32Array;
  maxs: Float32Array;
  rms: Float32Array;
  low?: Float32Array;
  mid?: Float32Array;
  high?: Float32Array;
  bins: number;
  duration: number;
}

const MAX_PEAK_CACHE_ENTRIES = 128;
export const REMOTE_PEAKS_MAX_CONCURRENCY = 4;
export const MAX_PEAK_WAV_FALLBACK_CONCURRENCY = 1;
const REMOTE_PEAKS_MAX_429_RETRIES = 3;
const RETRY_AFTER_MIN_MS = 500;
const RETRY_AFTER_MAX_MS = 5000;
const RETRY_AFTER_DEFAULT_MS = 1000;

interface Ticket {
  signal?: AbortSignal;
  grant: () => void;
  reject: (err: Error) => void;
}

interface Task {
  promise: Promise<BipolarPeaks>;
  controller: AbortController;
  subscribers: number;
  keys: string[];
  settled: boolean;
}

function createAbortError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === 'AbortError') return reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return new DOMException(reason.message || 'Aborted peak extraction', 'AbortError');
  }
  return new DOMException('Aborted peak extraction', 'AbortError');
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError');
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(raw: string | null): number {
  if (!raw) return RETRY_AFTER_DEFAULT_MS;
  const trimmed = raw.trim();
  if (!trimmed) return RETRY_AFTER_DEFAULT_MS;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(RETRY_AFTER_MIN_MS, Math.min(RETRY_AFTER_MAX_MS, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(RETRY_AFTER_MIN_MS, Math.min(RETRY_AFTER_MAX_MS, Math.round(dateMs - Date.now())));
  }
  return RETRY_AFTER_DEFAULT_MS;
}

class Gate {
  private active = 0;
  private readonly queue: Ticket[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  private pump(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal?.aborted) {
        next.reject(createAbortError(next.signal.reason));
        continue;
      }
      this.active++;
      next.grant();
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const ticket: Ticket = {
          signal,
          grant: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          },
        };
        const onAbort = () => {
          const idx = this.queue.indexOf(ticket);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(createAbortError(signal?.reason));
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(ticket);
      });
    }
    try {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      return await fn();
    } finally {
      this.active = Math.max(0, this.active - 1);
      this.pump();
    }
  }
}

const remotePeaksGate = new Gate(REMOTE_PEAKS_MAX_CONCURRENCY);
const wavFallbackGate = new Gate(MAX_PEAK_WAV_FALLBACK_CONCURRENCY);

export function clearPeakMemoryCaches(): void {
  canonicalPeakCache.clear();
  resolvedCanonicalPeaks.clear();
  opfsPendingHydrations.clear();
  idbHydrationStarted = false;
  dawOpfsActive = false;
}

const canonicalPeakCache = new Map<string, Task>();
const resolvedCanonicalPeaks = new Map<string, BipolarPeaks>();
const opfsPendingHydrations = new Set<string>();

let idbHydrationStarted = false;
let staleLocalStoragePurged = false;
let dawOpfsActive = false;

function isEditorRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location?.pathname;
  if (typeof pathname !== 'string') return false;
  return pathname === '/editor' || pathname.startsWith('/editor/');
}

function isAuthenticatedWorkstationRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location?.pathname;
  if (typeof pathname !== 'string') return false;
  return (
    pathname === '/video' ||
    pathname.startsWith('/video/') ||
    pathname === '/editor' ||
    pathname.startsWith('/editor/') ||
    pathname === '/studio' ||
    pathname.startsWith('/studio/')
  );
}

function canUseDawOpfs(priority: AudioLoadPriority = 'normal'): boolean {
  if (priority === 'high' || dawOpfsActive || isEditorRoute()) return true;
  return typeof indexedDB === 'undefined';
}

function songPeakKey(songId: string): string {
  return `song:${songId}`;
}

function collectTargets(cleanUrl: string, cleanSongId: string): string[] {
  const targets: string[] = [];
  if (cleanUrl) targets.push(cleanUrl);
  if (cleanSongId) {
    const key = songPeakKey(cleanSongId);
    if (!targets.includes(key)) targets.push(key);
  }
  return targets;
}

function isHttpAudioUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://');
}

function buildRemotePeaksEndpoint(url: string, songId: string, bins: number): string | null {
  const hasHttpUrl = isHttpAudioUrl(url);
  if (!hasHttpUrl && !songId) return null;
  const params = new URLSearchParams();
  if (hasHttpUrl) params.set('url', url);
  if (songId) params.set('songId', songId);
  params.set('bins', String(bins));
  return `${API_URL}/api/editing/peaks?${params.toString()}`;
}

function getAuthenticatedAddress(): string | undefined {
  try {
    const sub = api.getSignedSessionPayload?.()?.sub;
    if (typeof sub === 'string' && sub.trim()) return sub.trim();
  } catch (err) {
    console.warn('[peaks] Failed to read signed session payload:', err);
  }
  try {
    const addr = compose.wallets?.current?.()?.address;
    if (typeof addr === 'string' && addr.trim()) return addr.trim();
  } catch (err) {
    console.warn('[peaks] Failed to read active wallet address:', err);
  }
  return undefined;
}

async function fetchRemotePeaks(endpoint: string, signal: AbortSignal): Promise<BipolarPeaks | null> {
  return remotePeaksGate.run(async () => {
    const initialAuth = isAuthenticatedWorkstationRoute() ? getAuthenticatedAddress() : undefined;
    let authRetryUsed = Boolean(initialAuth);
    let userAddress: string | undefined = initialAuth;

    for (let attempt = 0; attempt <= REMOTE_PEAKS_MAX_429_RETRIES; attempt++) {
      if (signal.aborted) {
        throw createAbortError(signal.reason);
      }
      const resp = await api.fetch(
        endpoint,
        userAddress ? { signal, userAddress } : { signal },
      );

      if (resp.ok) {
        const data = await resp.json();
        return hydratePeakRecord(data);
      }

      if (resp.status === 401 && !authRetryUsed) {
        const authAddr = getAuthenticatedAddress();
        if (authAddr) {
          authRetryUsed = true;
          userAddress = authAddr;
          attempt--;
          continue;
        }
        return null;
      }

      if (resp.status === 429 && attempt < REMOTE_PEAKS_MAX_429_RETRIES) {
        const retryAfterHeader = resp.headers?.get?.('retry-after') ?? null;
        const delayMs = parseRetryAfterMs(retryAfterHeader);
        await waitWithSignal(delayMs, signal);
        continue;
      }

      return null;
    }
    return null;
  }, signal);
}

/**
 * One-time migration cleanup on boot: deletes stale `peak:*` / `peak:lru` entries from
 * `localStorage` without reading or writing peak payloads in `localStorage`.
 */
export function purgeStaleLocalStoragePeaks(force = false): number {
  if ((staleLocalStoragePurged && !force) || typeof localStorage === 'undefined') return 0;
  staleLocalStoragePurged = true;
  try {
    const len = typeof localStorage.length === 'number' ? localStorage.length : 0;
    if (len <= 0 || typeof localStorage.key !== 'function' || typeof localStorage.removeItem !== 'function') {
      return 0;
    }
    const staleKeys: string[] = [];
    for (let i = 0; i < len; i++) {
      const k = localStorage.key(i);
      if (k && (k === 'peak:lru' || k.startsWith('peak:'))) {
        staleKeys.push(k);
      }
    }
    for (const k of staleKeys) {
      localStorage.removeItem(k);
    }
    return staleKeys.length;
  } catch (err) {
    console.warn('[peaks] Could not purge stale localStorage peak entries:', err);
    return 0;
  }
}

purgeStaleLocalStoragePeaks();

function ensureIdbHydrated(): void {
  if (idbHydrationStarted || typeof indexedDB === 'undefined') return;
  idbHydrationStarted = true;
  void readAllPeakRecords()
    .then((records) => {
      for (const { key, record } of records) {
        if (!resolvedCanonicalPeaks.has(key)) {
          const hydrated = hydratePeakRecord(record);
          if (hydrated) {
            storeResolvedPeak(key, hydrated);
          }
        }
      }
    })
    .catch((err) => {
      console.warn('[peaks] Failed to hydrate waveform peaks from IndexedDB:', err);
    });
}

function envelope(
  length: number,
  channels: number,
  rate: number,
  read: (frame: number, channel: number) => number,
  bins: number,
  offset = 0,
  duration?: number,
): BipolarPeaks {
  if (
    !Number.isFinite(bins) ||
    bins < 1 ||
    !Number.isFinite(offset) ||
    offset < 0 ||
    (duration !== undefined && (!Number.isFinite(duration) || duration < 0))
  ) {
    throw new Error('Invalid waveform range');
  }
  const count = Math.min(2048, Math.floor(bins));
  const bufferDuration = rate > 0 ? length / rate : 0;
  const effectiveOffset =
    offset > 0 && bufferDuration > 0 && offset >= bufferDuration - 0.05 ? 0 : offset;
  const first = Math.min(length, Math.floor(effectiveOffset * rate));
  const last =
    duration === undefined ? length : Math.min(length, Math.ceil((effectiveOffset + duration) * rate));
  const frames = Math.max(0, last - first);
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const low = new Float32Array(count);
  const mid = new Float32Array(count);
  const high = new Float32Array(count);
  const alphaLow = 1 - Math.exp((-2 * Math.PI * 250) / Math.max(8000, rate));
  const alphaMid = 1 - Math.exp((-2 * Math.PI * 4000) / Math.max(8000, rate));
  const lpLow = new Float64Array(Math.max(1, channels));
  const lpMid = new Float64Array(Math.max(1, channels));
  for (let bin = 0; bin < count; bin++) {
    const start = first + Math.floor((bin * frames) / count);
    const end = first + Math.floor(((bin + 1) * frames) / count);
    const span = end - start;
    const step = Math.max(1, Math.floor(span / 64));
    let energy = 0;
    let eLow = 0;
    let eMid = 0;
    let eHigh = 0;
    let sampled = 0;
    for (let frame = start; frame < end; frame += step) {
      sampled++;
      for (let channel = 0; channel < channels; channel++) {
        const value = read(frame, channel);
        if (!Number.isFinite(value)) throw new Error('Audio contains non-finite samples');
        mins[bin] = Math.min(mins[bin], value);
        maxs[bin] = Math.max(maxs[bin], value);
        energy += value * value;
        const nextLow = lpLow[channel] + alphaLow * (value - lpLow[channel]);
        const nextMid = lpMid[channel] + alphaMid * (value - lpMid[channel]);
        lpLow[channel] = nextLow;
        lpMid[channel] = nextMid;
        const bLow = nextLow;
        const bMid = nextMid - nextLow;
        const bHigh = value - nextMid;
        eLow += bLow * bLow;
        eMid += bMid * bMid;
        eHigh += bHigh * bHigh;
      }
    }
    if (sampled > 0) {
      rms[bin] = Math.sqrt(energy / (sampled * channels));
      const bandSum = eLow + eMid + eHigh;
      if (bandSum > 1e-12) {
        low[bin] = eLow / bandSum;
        mid[bin] = eMid / bandSum;
        high[bin] = eHigh / bandSum;
      } else {
        low[bin] = 0.34;
        mid[bin] = 0.33;
        high[bin] = 0.33;
      }
    }
  }
  return { mins, maxs, rms, low, mid, high, bins: count, duration: length / rate };
}

export function extractBipolarPeaksFromBuffer(
  buffer: AudioBuffer,
  bins = 512,
  offset = 0,
  duration?: number,
): BipolarPeaks {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
    buffer.getChannelData(channel),
  );
  return envelope(
    buffer.length,
    channels.length,
    buffer.sampleRate,
    (frame, channel) => channels[channel][frame],
    bins,
    offset,
    duration,
  );
}

export function magnitudes(peaks: BipolarPeaks): number[] {
  return Array.from(peaks.maxs, (value, index) => Math.max(value, -peaks.mins[index]));
}

export function extractPeaksFromBuffer(buffer: AudioBuffer, bins = 256): number[] {
  return magnitudes(extractBipolarPeaksFromBuffer(buffer, bins));
}

export function extractBipolarPeaksFromWav(
  buffer: ArrayBuffer,
  bins = 512,
  offset = 0,
  duration?: number,
): BipolarPeaks | null {
  const wav = parseWav(buffer, { strict: true });
  if (!wav) return null;
  return envelope(wav.totalFrames, wav.channels, wav.sampleRate, wav.readSample, bins, offset, duration);
}

function roundPeakVal(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function canonicalCacheKey(url: string, offset = 0, duration?: number): string {
  if (offset === 0 && duration === undefined) return url;
  return `${url}|${offset}|${duration ?? ''}`;
}

function peakStorageKey(url: string, bins = 512, offset = 0, duration?: number): string {
  return `peaks:${JSON.stringify([url, bins, offset, duration])}`;
}

function persistPeakToOpfs(
  url: string,
  bins: number,
  offset: number,
  duration: number | undefined,
  peaks: BipolarPeaks,
): void {
  const key = peakStorageKey(url, bins, offset, duration);
  let payload: string;
  try {
    payload = JSON.stringify({
      mins: Array.from(peaks.mins, roundPeakVal),
      maxs: Array.from(peaks.maxs, roundPeakVal),
      rms: Array.from(peaks.rms, roundPeakVal),
      ...(peaks.low ? { low: Array.from(peaks.low, roundPeakVal) } : {}),
      ...(peaks.mid ? { mid: Array.from(peaks.mid, roundPeakVal) } : {}),
      ...(peaks.high ? { high: Array.from(peaks.high, roundPeakVal) } : {}),
      bins: peaks.bins,
      duration: roundPeakVal(peaks.duration),
    });
  } catch (err) {
    console.warn('[peaks] Failed to serialize waveform peaks:', err);
    return;
  }
  const encoded = new TextEncoder().encode(payload);
  void import('../daw/worker/pool')
    .then(({ opfsStore }) => {
      dawOpfsActive = true;
      return opfsStore.put(key, encoded, 'application/json');
    })
    .catch((err) => {
      console.warn('[peaks] Failed to cache waveform peaks in OPFS:', err);
    });
}

async function readPeakFromOpfs(
  url: string,
  bins: number,
  offset: number,
  duration: number | undefined,
): Promise<BipolarPeaks | null> {
  try {
    const { opfsStore } = await import('../daw/worker/pool');
    dawOpfsActive = true;
    const res = await opfsStore.get(peakStorageKey(url, bins, offset, duration));
    if (!res.bytes || res.bytes.byteLength === 0) return null;
    const rawStr = new TextDecoder().decode(res.bytes);
    return hydratePeakRecord(JSON.parse(rawStr));
  } catch (err) {
    console.warn('[peaks] Failed to read cached waveform peaks from OPFS:', err);
    return null;
  }
}

function scheduleOpfsPeakWarmup(url: string, fullKey: string, aliasTargets: string[]): void {
  if (opfsPendingHydrations.has(fullKey) || resolvedCanonicalPeaks.has(fullKey)) return;
  opfsPendingHydrations.add(fullKey);
  void readPeakFromOpfs(url, 512, 0, undefined)
    .then((opfsCached) => {
      if (opfsCached) {
        for (const target of aliasTargets) {
          const targetKey = canonicalCacheKey(target, 0, undefined);
          if (!resolvedCanonicalPeaks.has(targetKey)) {
            storeResolvedPeak(targetKey, opfsCached);
          }
        }
      }
    })
    .finally(() => {
      opfsPendingHydrations.delete(fullKey);
    });
}

function hydratePeakRecord(raw: {
  mins: number[];
  maxs: number[];
  rms?: number[];
  low?: number[];
  mid?: number[];
  high?: number[];
  bins?: number;
  duration?: number;
}): BipolarPeaks | null {
  if (!raw || !Array.isArray(raw.mins) || !Array.isArray(raw.maxs) || raw.mins.length === 0) {
    return null;
  }
  const count = raw.mins.length;
  const mins = Float32Array.from(raw.mins);
  const maxs = Float32Array.from(raw.maxs);
  const rms =
    Array.isArray(raw.rms) && raw.rms.length === count
      ? Float32Array.from(raw.rms)
      : Float32Array.from(
          { length: count },
          (_, i) => Math.max(Math.abs(mins[i]), Math.abs(maxs[i])) * 0.7071,
        );
  return {
    mins,
    maxs,
    rms,
    low: Array.isArray(raw.low) ? Float32Array.from(raw.low) : undefined,
    mid: Array.isArray(raw.mid) ? Float32Array.from(raw.mid) : undefined,
    high: Array.isArray(raw.high) ? Float32Array.from(raw.high) : undefined,
    bins: count,
    duration: typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : 0,
  };
}

function storeResolvedPeak(key: string, peaks: BipolarPeaks): void {
  if (resolvedCanonicalPeaks.size >= MAX_PEAK_CACHE_ENTRIES) {
    const oldest = resolvedCanonicalPeaks.keys().next().value;
    if (oldest !== undefined) resolvedCanonicalPeaks.delete(oldest);
  }
  resolvedCanonicalPeaks.set(key, peaks);
}

function serializePeakRecord(peaks: BipolarPeaks, rounded: boolean): PeakRecord {
  const mapVal = (arr: Float32Array) => (rounded ? Array.from(arr, roundPeakVal) : Array.from(arr));
  return {
    mins: mapVal(peaks.mins),
    maxs: mapVal(peaks.maxs),
    rms: mapVal(peaks.rms),
    ...(peaks.low ? { low: mapVal(peaks.low) } : {}),
    ...(peaks.mid ? { mid: mapVal(peaks.mid) } : {}),
    ...(peaks.high ? { high: mapVal(peaks.high) } : {}),
    duration: rounded ? roundPeakVal(peaks.duration) : peaks.duration,
    updatedAt: Date.now(),
  };
}

function cacheCanonicalPeaks(
  targets: string[],
  peaks: BipolarPeaks,
  rounded = false,
  allowOpfs = canUseDawOpfs('normal'),
): void {
  if (targets.length === 0) return;
  const record = serializePeakRecord(peaks, rounded);
  const opfsPeaks = allowOpfs ? resampleBipolarPeaks(peaks, 512) : null;
  for (const target of targets) {
    const key = canonicalCacheKey(target, 0, undefined);
    storeResolvedPeak(key, peaks);
    if (opfsPeaks) {
      persistPeakToOpfs(target, 512, 0, undefined, opfsPeaks);
    }
    void writePeaksRecord(key, record).catch((err) => {
      console.warn('[peaks] Failed to persist waveform peaks in IndexedDB:', err);
    });
  }
}

function aliasTargetsIfMissing(targets: string[], peaks: BipolarPeaks, allowOpfs = false): void {
  if (targets.length <= 1) return;
  let record: PeakRecord | null = null;
  let opfsPeaks: BipolarPeaks | null = null;
  for (const target of targets) {
    const key = canonicalCacheKey(target, 0, undefined);
    if (resolvedCanonicalPeaks.has(key)) continue;
    storeResolvedPeak(key, peaks);
    if (!record) record = serializePeakRecord(peaks, true);
    void writePeaksRecord(key, record).catch((err) => {
      console.warn('[peaks] Failed to cross-index waveform peaks in IndexedDB:', err);
    });
    if (allowOpfs) {
      if (!opfsPeaks) opfsPeaks = resampleBipolarPeaks(peaks, 512);
      persistPeakToOpfs(target, 512, 0, undefined, opfsPeaks);
    }
  }
}

onAudioFetched((url, raw) => {
  const key = canonicalCacheKey(url, 0, undefined);
  if (resolvedCanonicalPeaks.has(key)) return;
  const wavPeaks = extractBipolarPeaksFromWav(raw, 512, 0, undefined);
  if (wavPeaks) {
    cacheCanonicalPeaks([url], wavPeaks, false, canUseDawOpfs('normal'));
  }
});

onAudioDecoded((url, decoded) => {
  const key = canonicalCacheKey(url, 0, undefined);
  if (resolvedCanonicalPeaks.has(key)) return;
  const bufPeaks = extractBipolarPeaksFromBuffer(decoded, 512, 0, undefined);
  cacheCanonicalPeaks([url], bufPeaks, false, canUseDawOpfs('normal'));
});

function resampleBipolarPeaks(source: BipolarPeaks, targetBins: number): BipolarPeaks {
  const count = Math.max(1, Math.min(2048, Math.floor(targetBins)));
  if (source.bins === count) return source;
  const mins = new Float32Array(count);
  const maxs = new Float32Array(count);
  const rms = new Float32Array(count);
  const hasBands = Boolean(source.low && source.mid && source.high);
  const low = hasBands ? new Float32Array(count) : undefined;
  const mid = hasBands ? new Float32Array(count) : undefined;
  const high = hasBands ? new Float32Array(count) : undefined;

  for (let bin = 0; bin < count; bin++) {
    const pos = count > 1 ? (bin / (count - 1)) * (source.bins - 1) : 0;
    const start = Math.floor((bin * source.bins) / count);
    const end = Math.max(start + 1, Math.min(source.bins, Math.floor(((bin + 1) * source.bins) / count)));
    if (count <= source.bins) {
      let minVal = Infinity;
      let maxVal = -Infinity;
      let energy = 0;
      let lowSum = 0;
      let midSum = 0;
      let highSum = 0;
      const span = end - start;
      for (let i = start; i < end; i++) {
        if (source.mins[i] < minVal) minVal = source.mins[i];
        if (source.maxs[i] > maxVal) maxVal = source.maxs[i];
        energy += source.rms[i] * source.rms[i];
        if (hasBands) {
          lowSum += source.low![i];
          midSum += source.mid![i];
          highSum += source.high![i];
        }
      }
      mins[bin] = Number.isFinite(minVal) ? minVal : 0;
      maxs[bin] = Number.isFinite(maxVal) ? maxVal : 0;
      rms[bin] = Math.sqrt(energy / span);
      if (hasBands) {
        low![bin] = lowSum / span;
        mid![bin] = midSum / span;
        high![bin] = highSum / span;
      }
    } else {
      const idx0 = Math.min(source.bins - 1, Math.floor(pos));
      const idx1 = Math.min(source.bins - 1, idx0 + 1);
      const frac = pos - idx0;
      mins[bin] = source.mins[idx0] * (1 - frac) + source.mins[idx1] * frac;
      maxs[bin] = source.maxs[idx0] * (1 - frac) + source.maxs[idx1] * frac;
      rms[bin] = source.rms[idx0] * (1 - frac) + source.rms[idx1] * frac;
      if (hasBands) {
        low![bin] = source.low![idx0] * (1 - frac) + source.low![idx1] * frac;
        mid![bin] = source.mid![idx0] * (1 - frac) + source.mid![idx1] * frac;
        high![bin] = source.high![idx0] * (1 - frac) + source.high![idx1] * frac;
      }
    }
  }
  return { mins, maxs, rms, low, mid, high, bins: count, duration: source.duration };
}

export function seedResolvedPeaks(url: string, raw: any, songId?: string): void {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  const cleanSongId = typeof songId === 'string' ? songId.trim() : '';
  const targets = collectTargets(cleanUrl, cleanSongId);
  if (targets.length === 0 || !raw) return;
  const hydrated = hydratePeakRecord(raw);
  if (!hydrated) return;
  cacheCanonicalPeaks(targets, hydrated, false, canUseDawOpfs('normal'));
}

function sliceBipolarPeaks(
  source: BipolarPeaks,
  offset: number,
  duration: number | undefined,
  targetBins: number,
): BipolarPeaks | null {
  if (!(source.duration > 0) || source.bins <= 0) return null;
  const safeOffset = Math.max(0, offset || 0);
  const startSec = safeOffset >= source.duration - 0.05 ? 0 : safeOffset;
  const endSec =
    duration !== undefined && duration > 0
      ? Math.min(source.duration, startSec + duration)
      : source.duration;
  const startRatio = Math.max(0, Math.min(1, startSec / source.duration));
  const endRatio = Math.max(startRatio, Math.min(1, endSec / source.duration));
  const startIdx = Math.max(0, Math.min(source.bins - 1, Math.floor(startRatio * source.bins)));
  const endIdx = Math.max(startIdx + 1, Math.min(source.bins, Math.ceil(endRatio * source.bins)));
  const sliced: BipolarPeaks = {
    mins: source.mins.subarray(startIdx, endIdx),
    maxs: source.maxs.subarray(startIdx, endIdx),
    rms: source.rms.subarray(startIdx, endIdx),
    low: source.low ? source.low.subarray(startIdx, endIdx) : undefined,
    mid: source.mid ? source.mid.subarray(startIdx, endIdx) : undefined,
    high: source.high ? source.high.subarray(startIdx, endIdx) : undefined,
    bins: endIdx - startIdx,
    duration: Math.max(0.01, endSec - startSec),
  };
  return resampleBipolarPeaks(sliced, targetBins);
}

export function readPeaks(
  url: string,
  bins = 512,
  offset = 0,
  duration?: number,
  songId?: string,
): BipolarPeaks | null {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  const cleanSongId = typeof songId === 'string' ? songId.trim() : '';
  const targets = collectTargets(cleanUrl, cleanSongId);
  if (targets.length === 0) return null;
  ensureIdbHydrated();

  for (const target of targets) {
    const key = canonicalCacheKey(target, offset, duration);
    const direct = resolvedCanonicalPeaks.get(key);
    if (direct) {
      if (offset === 0 && duration === undefined && targets.length > 1) {
        aliasTargetsIfMissing(targets, direct, false);
      }
      return resampleBipolarPeaks(direct, bins);
    }

    const fullKey = canonicalCacheKey(target, 0, undefined);
    const full = resolvedCanonicalPeaks.get(fullKey) ?? null;
    if (full) {
      if (targets.length > 1) {
        aliasTargetsIfMissing(targets, full, false);
      }
      if (offset === 0 && (duration === undefined || (full.duration > 0 && duration >= full.duration - 1.5))) {
        return resampleBipolarPeaks(full, bins);
      }
      const sliced = sliceBipolarPeaks(full, offset, duration, bins);
      if (sliced) return sliced;
    }
  }

  if (canUseDawOpfs('normal')) {
    const primary = targets[0];
    scheduleOpfsPeakWarmup(primary, canonicalCacheKey(primary, 0, undefined), targets);
  }
  return null;
}

function subscribeToTask(task: Task, signal?: AbortSignal): Promise<BipolarPeaks> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  task.subscribers++;
  if (!signal) {
    return task.promise;
  }
  return new Promise<BipolarPeaks>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      task.subscribers = Math.max(0, task.subscribers - 1);
      if (!task.settled && task.subscribers === 0) {
        for (const key of task.keys) {
          if (canonicalPeakCache.get(key) === task) {
            canonicalPeakCache.delete(key);
          }
        }
        task.controller.abort(createAbortError(signal.reason));
      }
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    task.promise.then(
      (peaks) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve(peaks);
      },
      (err) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function extractBipolarPeaksFromUrl(
  url: string,
  bins = 512,
  offset = 0,
  duration?: number,
  priority: AudioLoadPriority = 'normal',
  songId?: string,
  signal?: AbortSignal,
): Promise<BipolarPeaks> {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  const cleanSongId = typeof songId === 'string' ? songId.trim() : '';
  const targets = collectTargets(cleanUrl, cleanSongId);
  if (targets.length === 0) throw new Error('Audio source is required');
  if (
    !Number.isFinite(bins) ||
    bins < 1 ||
    !Number.isFinite(offset) ||
    offset < 0 ||
    (duration !== undefined && (!Number.isFinite(duration) || duration < 0))
  ) {
    throw new Error('Invalid waveform range');
  }
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  ensureIdbHydrated();
  const syncCached = readPeaks(cleanUrl, bins, offset, duration, cleanSongId || undefined);
  if (syncCached) return syncCached;

  const allowOpfs = canUseDawOpfs(priority);
  const keys = targets.map((t) => canonicalCacheKey(t, 0, undefined));

  let task: Task | undefined;
  for (const key of keys) {
    const existing = canonicalPeakCache.get(key);
    if (existing) {
      task = existing;
      break;
    }
  }

  if (task) {
    for (const key of keys) {
      if (!task.keys.includes(key)) {
        task.keys.push(key);
        if (!canonicalPeakCache.has(key)) {
          canonicalPeakCache.set(key, task);
        }
      }
    }
  } else {
    const canonicalBins = 512;
    const controller = new AbortController();
    const taskSignal = controller.signal;
    const taskKeys = [...keys];
    const taskState: Task = {
      promise: Promise.resolve({
        mins: new Float32Array(0),
        maxs: new Float32Array(0),
        rms: new Float32Array(0),
        bins: 0,
        duration: 0,
      }),
      controller,
      subscribers: 0,
      keys: taskKeys,
      settled: false,
    };

    const pending = (async (): Promise<BipolarPeaks> => {
      if (taskSignal.aborted) throw createAbortError(taskSignal.reason);

      if (allowOpfs) {
        const opfsResults = await Promise.all(
          targets.map(async (target) => ({
            target,
            cached: await readPeakFromOpfs(target, canonicalBins, 0, undefined),
          })),
        );
        if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
        const opfsHit = opfsResults.find((item) => item.cached !== null);
        if (opfsHit?.cached) {
          const opfsCached = opfsHit.cached;
          const record = serializePeakRecord(opfsCached, true);
          const resampled = resampleBipolarPeaks(opfsCached, canonicalBins);
          for (const key of taskState.keys) {
            storeResolvedPeak(key, opfsCached);
            if (key !== opfsHit.target) {
              persistPeakToOpfs(key, canonicalBins, 0, undefined, resampled);
              void writePeaksRecord(key, record).catch((err) => {
                console.warn('[peaks] Failed to cross-index OPFS peaks in IndexedDB:', err);
              });
            }
          }
          return opfsCached;
        }
      }

      const idbResults = await Promise.all(
        keys.map(async (hitKey) => ({
          hitKey,
          persisted: await readPeaksRecord(hitKey),
        })),
      );
      if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
      for (const { hitKey, persisted } of idbResults) {
        if (!persisted) continue;
        const hydrated = hydratePeakRecord(persisted);
        if (hydrated) {
          const record = serializePeakRecord(hydrated, true);
          const resampled = allowOpfs ? resampleBipolarPeaks(hydrated, canonicalBins) : null;
          for (const key of taskState.keys) {
            storeResolvedPeak(key, hydrated);
            if (key !== hitKey) {
              void writePeaksRecord(key, record).catch((err) => {
                console.warn('[peaks] Failed to cross-index waveform peaks in IndexedDB:', err);
              });
            }
            if (resampled) {
              persistPeakToOpfs(key, canonicalBins, 0, undefined, resampled);
            }
          }
          return hydrated;
        }
      }

      const endpoint = buildRemotePeaksEndpoint(cleanUrl, cleanSongId, canonicalBins);
      if (endpoint && (typeof window !== 'undefined' || Boolean(cleanSongId))) {
        try {
          const remotePeaks = await fetchRemotePeaks(endpoint, taskSignal);
          if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
          if (remotePeaks) {
            cacheCanonicalPeaks(taskState.keys, remotePeaks, true, allowOpfs);
            return remotePeaks;
          }
        } catch (err) {
          if (isAbortError(err) || taskSignal.aborted) {
            throw createAbortError(taskSignal.aborted ? taskSignal.reason : err);
          }
          console.warn('[peaks] Remote peak lookup unavailable, decoding audio directly:', err);
        }
      }

      if (!cleanUrl) {
        throw new Error('Waveform peaks unavailable');
      }

      const runFallback = async (): Promise<BipolarPeaks> => {
        if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
        const fetchPriority: AudioLoadPriority = priority === 'high' ? 'high' : 'low';
        const raw = await fetchAudioArrayBuffer(cleanUrl, fetchPriority, {
          ...(cleanSongId ? { songId: cleanSongId } : {}),
          signal: taskSignal,
        });
        if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
        const wav = extractBipolarPeaksFromWav(raw, canonicalBins, 0, undefined);
        if (wav) {
          cacheCanonicalPeaks(taskState.keys, wav, false, allowOpfs);
          return wav;
        }
        const decoded = await getDecodedAudioBuffer(cleanUrl, fetchPriority, {
          ...(cleanSongId ? { songId: cleanSongId } : {}),
          signal: taskSignal,
        });
        if (taskSignal.aborted) throw createAbortError(taskSignal.reason);
        const buf = extractBipolarPeaksFromBuffer(decoded, canonicalBins, 0, undefined);
        cacheCanonicalPeaks(taskState.keys, buf, false, allowOpfs);
        return buf;
      };

      return priority === 'high'
        ? await runFallback()
        : await wavFallbackGate.run(runFallback, taskSignal);
    })().finally(() => {
      taskState.settled = true;
      for (const key of taskState.keys) {
        if (canonicalPeakCache.get(key) === taskState) {
          canonicalPeakCache.delete(key);
        }
      }
    });

    pending.catch((err) => {
      if (!isAbortError(err)) {
        console.warn('[peaks] Peak extraction failed:', err);
      }
    });

    taskState.promise = pending;
    for (const key of taskKeys) {
      canonicalPeakCache.set(key, taskState);
    }
    task = taskState;
  }

  const fullPeaks = await subscribeToTask(task, signal);
  if (targets.length > 1) {
    aliasTargetsIfMissing(targets, fullPeaks, allowOpfs);
  }
  const isFullTrack = offset === 0 && duration === undefined;
  if (
    isFullTrack ||
    (offset === 0 && fullPeaks.duration > 0 && duration !== undefined && duration >= fullPeaks.duration - 1.5)
  ) {
    return resampleBipolarPeaks(fullPeaks, bins);
  }
  const sliced = sliceBipolarPeaks(fullPeaks, offset, duration, bins);
  return sliced ?? resampleBipolarPeaks(fullPeaks, bins);
}

export async function extractPeaksFromUrl(
  url: string,
  bins = 256,
  priority: AudioLoadPriority = 'normal',
  songId?: string,
  signal?: AbortSignal,
): Promise<number[]> {
  return magnitudes(await extractBipolarPeaksFromUrl(url, bins, 0, undefined, priority, songId, signal));
}

export function contributions(master: number[], lanes: number[][]) {
  return lanes.map((lane, index) =>
    master.map((peak, bin) => {
      const total = lanes.reduce((sum, values) => sum + Math.max(0, values[bin] ?? 0), 0);
      const before = lanes.slice(0, index).reduce((sum, values) => sum + Math.max(0, values[bin] ?? 0), 0);
      return {
        start: total ? (peak * before) / total : 0,
        end: total ? (peak * (before + Math.max(0, lane[bin] ?? 0))) / total : 0,
      };
    }),
  );
}

export async function decodeAudioFile(file: File | Blob): Promise<AudioBuffer> {
  const arrayBuffer = await file.arrayBuffer();
  return decodeAudioBuffer(arrayBuffer);
}
