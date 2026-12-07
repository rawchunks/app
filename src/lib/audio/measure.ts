import { parseWav } from './decode';

export function resolveOffset(bufferDuration: number, offset = 0): number {
  const rawOffset = Math.max(0, offset || 0);
  if (!(bufferDuration > 0) || rawOffset === 0) return rawOffset;
  if (rawOffset >= bufferDuration - 0.05) return 0;
  return rawOffset;
}

export function measureGatedRmsAndPeak(
  buffer: AudioBuffer,
  startSec: number,
  durationSec: number,
): { rms: number; peak: number } {
  const sr = buffer.sampleRate || 44100;
  const totalLen = buffer.length;
  if (totalLen === 0 || buffer.numberOfChannels === 0) return { rms: 0, peak: 0 };
  const s0 = Math.max(0, Math.min(totalLen, Math.floor(Math.max(0, startSec) * sr)));
  const s1 = Math.max(
    s0,
    Math.min(totalLen, Math.floor(Math.max(0, startSec + durationSec) * sr)),
  );
  const span = s1 - s0;
  if (span <= 0) return { rms: 0, peak: 0 };
  const stride = Math.max(1, Math.floor(span / 48000));
  const gate = 0.00316; // -50 dBFS noise floor gate
  let sumSq = 0;
  let activeCount = 0;
  let peak = 0;
  const channels = Math.min(2, buffer.numberOfChannels);
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = s0; i < s1; i += stride) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
      if (a >= gate) {
        sumSq += a * a;
        activeCount++;
      }
    }
  }
  return {
    rms: activeCount > 0 ? Math.sqrt(sumSq / activeCount) : 0,
    peak,
  };
}

/**
 * Computes peak-safe loudness makeup gain for a take relative to a reference buffer
 * over the active clip window.
 */
export function computeMakeupGain(
  takeBuf: AudioBuffer | undefined,
  masterBuf: AudioBuffer | undefined,
  clipStart: number,
  clipOffset: number,
  clipDuration?: number,
): number {
  if (!takeBuf || !masterBuf) return 1.0;
  const effOffset = resolveOffset(takeBuf.duration, clipOffset);
  const span = Math.max(
    0.1,
    Math.min(
      clipDuration ?? Math.max(0.1, takeBuf.duration - effOffset),
      Math.max(0.1, takeBuf.duration - effOffset),
    ),
  );
  const takeStats = measureGatedRmsAndPeak(takeBuf, effOffset, span);
  if (takeStats.rms <= 0.005) return 1.0;

  let refStats = measureGatedRmsAndPeak(masterBuf, clipStart, span);
  if (refStats.rms <= 0.005) {
    refStats = measureGatedRmsAndPeak(masterBuf, 0, masterBuf.duration);
  }
  if (refStats.rms <= 0.005) return 1.0;

  const ratio = refStats.rms / takeStats.rms;
  if (ratio <= 1.12) return 1.0;
  const maxPeakSafe = takeStats.peak > 0.001 ? 0.96 / takeStats.peak : 2.5;
  return Math.max(1.0, Math.min(2.5, ratio, maxPeakSafe));
}

const onsetCache = new Map<string, number>();

export async function detectWavOnsetSec(url: string): Promise<number> {
  const cached = onsetCache.get(url);
  if (cached !== undefined) return cached;
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-655359' } });
    if (!res.ok) {
      onsetCache.set(url, 0);
      return 0;
    }
    const buf = await res.arrayBuffer();
    const wav = parseWav(buf, { strict: false });
    if (!wav || wav.totalFrames <= 0) {
      onsetCache.set(url, 0);
      return 0;
    }

    const windowFrames = Math.max(1, Math.floor(wav.sampleRate * 0.05));
    const threshold = 0.014;

    for (let f = 0; f + windowFrames <= wav.totalFrames; f += windowFrames) {
      let sumSq = 0;
      const step = Math.max(1, Math.floor(windowFrames / 120));
      let count = 0;
      for (let i = 0; i < windowFrames; i += step) {
        const sample = wav.readSample(f + i, 0);
        sumSq += sample * sample;
        count++;
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      if (rms >= threshold) {
        const onset = Math.max(0, f / wav.sampleRate - 0.12);
        onsetCache.set(url, onset);
        return onset;
      }
    }

    onsetCache.set(url, 0);
    return 0;
  } catch {
    return 0;
  }
}
