import { decodeAudioBuffer, parseWav } from './decode';
import {
  fetchAudioArrayBuffer,
  getDecodedAudioBuffer,
  onAudioDecoded,
  onAudioFetched,
  type AudioLoadPriority,
} from './fetch';
import { API_URL } from '../api/client';
import {
  readAllPeakRecords,
  readPeaksRecord,
  writePeaksRecord,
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
const MAX_LOCALSTORAGE_WAVEFORMS = 24;

export const MAX_DECODED_PEAK_BUFFERS = 6;
const decodedPeakBuffers = new Map<string, AudioBuffer>();

export function cacheDecodedPeakBuffer(url: string, buffer: AudioBuffer): void {
  if (!url || !buffer) return;
  decodedPeakBuffers.delete(url);
  while (decodedPeakBuffers.size >= MAX_DECODED_PEAK_BUFFERS) {
    const oldest = decodedPeakBuffers.keys().next().value;
    if (oldest !== undefined) decodedPeakBuffers.delete(oldest);
    else break;
  }
  decodedPeakBuffers.set(url, buffer);
}

export function getCachedDecodedPeakBuffer(url: string): AudioBuffer | null {
  if (!url) return null;
  const hit = decodedPeakBuffers.get(url);
  if (!hit) return null;
  decodedPeakBuffers.delete(url);
  decodedPeakBuffers.set(url, hit);
  return hit;
}

export function clearPeakMemoryCaches(): void {
  decodedPeakBuffers.clear();
  canonicalPeakCache.clear();
  resolvedCanonicalPeaks.clear();
}

const canonicalPeakCache = new Map<string, Promise<BipolarPeaks>>();
const resolvedCanonicalPeaks = new Map<string, BipolarPeaks>();

let idbHydrationStarted = false;

function ensureIdbHydrated(): void {
  if (idbHydrationStarted || typeof indexedDB === 'undefined') return;
  idbHydrationStarted = true;
  void readAllPeakRecords().then((records) => {
    for (const { key, record } of records) {
      if (!resolvedCanonicalPeaks.has(key)) {
        const hydrated = hydratePeakRecord(record);
        if (hydrated) {
          storeResolvedPeak(key, hydrated);
          canonicalPeakCache.set(key, Promise.resolve(hydrated));
        }
      }
    }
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
  let lpLow = 0;
  let lpMid = 0;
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
        lpLow += alphaLow * (value - lpLow);
        lpMid += alphaMid * (value - lpMid);
        const bLow = lpLow;
        const bMid = lpMid - lpLow;
        const bHigh = value - lpMid;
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
  return `waveform:${JSON.stringify([url, bins, offset, duration])}`;
}

function persistPeakToLocalStorage(
  url: string,
  bins: number,
  offset: number,
  duration: number | undefined,
  peaks: BipolarPeaks,
): void {
  if (typeof localStorage === 'undefined' || typeof localStorage.setItem !== 'function') return;
  const key = peakStorageKey(url, bins, offset, duration);
  let payload: string;
  try {
    payload = JSON.stringify({
      mins: Array.from(peaks.mins, roundPeakVal),
      maxs: Array.from(peaks.maxs, roundPeakVal),
      rms: Array.from(peaks.rms, roundPeakVal),
      bins: peaks.bins,
      duration: roundPeakVal(peaks.duration),
    });
  } catch {
    return;
  }
  try {
    const waveformKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('waveform:') && k !== key) waveformKeys.push(k);
    }
    if (waveformKeys.length >= MAX_LOCALSTORAGE_WAVEFORMS) {
      const excess = waveformKeys.length - MAX_LOCALSTORAGE_WAVEFORMS + 1;
      for (let i = 0; i < excess; i++) {
        localStorage.removeItem(waveformKeys[i]);
      }
    }
    localStorage.setItem(key, payload);
  } catch {
    try {
      const waveformKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('waveform:')) waveformKeys.push(k);
      }
      const evictCount = Math.max(1, Math.ceil(waveformKeys.length * 0.5));
      for (let i = 0; i < evictCount && i < waveformKeys.length; i++) {
        localStorage.removeItem(waveformKeys[i]);
      }
      localStorage.setItem(key, payload);
    } catch {
      // Ignore storage quota errors
    }
  }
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

function readPeakFromLocalStorage(
  url: string,
  bins: number,
  offset: number,
  duration: number | undefined,
): BipolarPeaks | null {
  if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return null;
  try {
    const rawStr = localStorage.getItem(peakStorageKey(url, bins, offset, duration));
    if (!rawStr) return null;
    return hydratePeakRecord(JSON.parse(rawStr));
  } catch {
    return null;
  }
}

function storeResolvedPeak(key: string, peaks: BipolarPeaks): void {
  if (resolvedCanonicalPeaks.size >= MAX_PEAK_CACHE_ENTRIES) {
    const oldest = resolvedCanonicalPeaks.keys().next().value;
    if (oldest !== undefined) resolvedCanonicalPeaks.delete(oldest);
  }
  resolvedCanonicalPeaks.set(key, peaks);
}

function cacheCanonicalPeaks(url: string, key: string, peaks: BipolarPeaks, rounded = false): void {
  storeResolvedPeak(key, peaks);
  canonicalPeakCache.set(key, Promise.resolve(peaks));
  persistPeakToLocalStorage(url, 512, 0, undefined, resampleBipolarPeaks(peaks, 512));
  void writePeaksRecord(key, {
    mins: rounded ? Array.from(peaks.mins, roundPeakVal) : Array.from(peaks.mins),
    maxs: rounded ? Array.from(peaks.maxs, roundPeakVal) : Array.from(peaks.maxs),
    duration: rounded ? roundPeakVal(peaks.duration) : peaks.duration,
    updatedAt: Date.now(),
  });
}

onAudioFetched((url, raw) => {
  const key = canonicalCacheKey(url, 0, undefined);
  if (resolvedCanonicalPeaks.has(key)) return;
  const wavPeaks = extractBipolarPeaksFromWav(raw, 512, 0, undefined);
  if (wavPeaks) {
    cacheCanonicalPeaks(url, key, wavPeaks);
  }
});

onAudioDecoded((url, decoded) => {
  cacheDecodedPeakBuffer(url, decoded);
  const key = canonicalCacheKey(url, 0, undefined);
  if (resolvedCanonicalPeaks.has(key)) return;
  const bufPeaks = extractBipolarPeaksFromBuffer(decoded, 512, 0, undefined);
  cacheCanonicalPeaks(url, key, bufPeaks);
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

export function seedResolvedPeaks(url: string, raw: any): void {
  if (!url || !raw) return;
  const hydrated = hydratePeakRecord(raw);
  if (!hydrated) return;
  const key = canonicalCacheKey(url, 0, undefined);
  cacheCanonicalPeaks(url, key, hydrated);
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

export function readPeaks(url: string, bins = 512, offset = 0, duration?: number): BipolarPeaks | null {
  if (!url) return null;
  ensureIdbHydrated();
  const key = canonicalCacheKey(url, offset, duration);
  const direct = resolvedCanonicalPeaks.get(key);
  if (direct) return resampleBipolarPeaks(direct, bins);

  const fullKey = canonicalCacheKey(url, 0, undefined);
  let full = resolvedCanonicalPeaks.get(fullKey) ?? null;
  if (!full) {
    full = readPeakFromLocalStorage(url, 512, 0, undefined);
    if (full) storeResolvedPeak(fullKey, full);
  }
  if (full) {
    if (offset === 0 && (duration === undefined || (full.duration > 0 && duration >= full.duration - 1.5))) {
      return resampleBipolarPeaks(full, bins);
    }
    const sliced = sliceBipolarPeaks(full, offset, duration, bins);
    if (sliced) return sliced;
  }

  const exactLs = readPeakFromLocalStorage(url, bins, offset, duration);
  if (exactLs) {
    storeResolvedPeak(key, exactLs);
    return resampleBipolarPeaks(exactLs, bins);
  }
  return null;
}

export async function extractBipolarPeaksFromUrl(
  url: string,
  bins = 512,
  offset = 0,
  duration?: number,
  priority: AudioLoadPriority = 'normal',
): Promise<BipolarPeaks> {
  if (!url) throw new Error('Audio source is required');
  if (
    !Number.isFinite(bins) ||
    bins < 1 ||
    !Number.isFinite(offset) ||
    offset < 0 ||
    (duration !== undefined && (!Number.isFinite(duration) || duration < 0))
  ) {
    throw new Error('Invalid waveform range');
  }
  ensureIdbHydrated();
  const syncCached = readPeaks(url, bins, offset, duration);
  if (syncCached) return syncCached;

  const fullKey = canonicalCacheKey(url, 0, undefined);
  if (canonicalPeakCache.has(fullKey)) {
    const fullPeaks = await canonicalPeakCache.get(fullKey)!;
    if (offset === 0 && (duration === undefined || (fullPeaks.duration > 0 && duration >= fullPeaks.duration - 1.5))) {
      return resampleBipolarPeaks(fullPeaks, bins);
    }
    const sliced = sliceBipolarPeaks(fullPeaks, offset, duration, bins);
    if (sliced) return sliced;
  }

  const isFullTrack = offset === 0 && duration === undefined;
  const key = fullKey;

  if (!canonicalPeakCache.has(key)) {
    const canonicalBins = 512;
    const pending = (async () => {
      const persisted = await readPeaksRecord(key);
      if (persisted) {
        const hydrated = hydratePeakRecord(persisted);
        if (hydrated) {
          storeResolvedPeak(key, hydrated);
          persistPeakToLocalStorage(url, 512, 0, undefined, resampleBipolarPeaks(hydrated, 512));
          return hydrated;
        }
      }
      if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
        try {
          const resp = await fetch(
            `${API_URL}/api/editing/peaks?url=${encodeURIComponent(url)}&bins=${canonicalBins}`,
          );
          if (resp.ok) {
            const data = await resp.json();
            const remotePeaks = hydratePeakRecord(data);
            if (remotePeaks) {
              cacheCanonicalPeaks(url, key, remotePeaks, true);
              return remotePeaks;
            }
          }
        } catch {
          // Fall back to direct audio fetch if peak endpoint is unreachable
        }
      }

      const raw = await fetchAudioArrayBuffer(url, priority);
      const wav = extractBipolarPeaksFromWav(raw, canonicalBins, 0, undefined);
      if (wav) {
        cacheCanonicalPeaks(url, key, wav);
        return wav;
      }
      const decoded = await getDecodedAudioBuffer(url, priority);
      const buf = extractBipolarPeaksFromBuffer(decoded, canonicalBins, 0, undefined);
      cacheCanonicalPeaks(url, key, buf);
      return buf;
    })();
    canonicalPeakCache.set(key, pending);
    pending.catch(() => canonicalPeakCache.delete(key));
  }

  const fullPeaks = await canonicalPeakCache.get(key)!;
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
): Promise<number[]> {
  return magnitudes(await extractBipolarPeaksFromUrl(url, bins, 0, undefined, priority));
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
