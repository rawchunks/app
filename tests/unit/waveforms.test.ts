// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { contributions, extractBipolarPeaksFromWav } from '../../src/lib/audio/peaks';

function wave(samples: number[][], bits = 16, format = 1, oddChunk = false, sampleRate = 8): ArrayBuffer {
  const bytes = bits / 8;
  const frames = samples[0].length;
  const channels = samples.length;
  const padding = oddChunk ? 10 : 0;
  const buffer = new ArrayBuffer(44 + padding + frames * channels * bytes);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) =>
    [...value].forEach((character, index) => view.setUint8(offset + index, character.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytes, true);
  view.setUint16(32, channels * bytes, true);
  view.setUint16(34, bits, true);
  if (oddChunk) {
    text(36, 'JUNK');
    view.setUint32(40, 1, true);
  }
  text(36 + padding, 'data');
  view.setUint32(40 + padding, frames * channels * bytes, true);
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const offset = 44 + padding + (frame * channels + channel) * bytes;
      const value = samples[channel][frame];
      if (format === 3) {
        bits === 32 ? view.setFloat32(offset, value, true) : view.setFloat64(offset, value, true);
      } else if (bits === 8) {
        view.setUint8(offset, 128 + value * 128);
      } else if (bits === 16) {
        view.setInt16(offset, value * 32768, true);
      } else if (bits === 24) {
        const integer = value * 8388608;
        view.setUint8(offset, integer);
        view.setUint8(offset + 1, integer >> 8);
        view.setUint8(offset + 2, integer >> 16);
      } else {
        view.setInt32(offset, value * 2147483648, true);
      }
    }
  }
  return buffer;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('audio waveform samples', () => {
  it.each([
    [8, 1],
    [16, 1],
    [24, 1],
    [32, 1],
    [32, 3],
    [64, 3],
  ])('retains stereo extrema in %i-bit format %i', (bits, format) => {
    const result = extractBipolarPeaksFromWav(wave([[0.5, -0.25], [-0.5, 0.25]], bits, format), 2)!;
    expect([...result.maxs]).toEqual([0.5, 0.25]);
    expect([...result.mins]).toEqual([-0.5, -0.25]);
    expect([...result.rms]).toEqual([0.5, 0.25]);
  });

  it('includes every frame when the frame count is not divisible by bins', () => {
    const result = extractBipolarPeaksFromWav(wave([[0, 0, 0, 0, 0.5]]), 2)!;
    expect([...result.maxs]).toEqual([0, 0.5]);
  });

  it('preserves amplitude and silence for comparison between versions', () => {
    expect([...extractBipolarPeaksFromWav(wave([[0, 0]]), 2)!.maxs]).toEqual([0, 0]);
    expect([...extractBipolarPeaksFromWav(wave([[0.125, 0.125]]), 2)!.maxs]).toEqual([0.125, 0.125]);
  });

  it('reads only the clip source offset and duration', () => {
    const result = extractBipolarPeaksFromWav(wave([[0.125, 0.25, 0.5, -0.5, 0.75, 0, 0, 0]]), 2, 0.25, 0.25)!;
    expect([...result.maxs]).toEqual([0.5, 0]);
    expect([...result.mins]).toEqual([0, -0.5]);
  });

  it('handles padded chunks before sample data', () => {
    expect([...extractBipolarPeaksFromWav(wave([[0.25]], 16, 1, true), 1)!.maxs]).toEqual([0.25]);
  });

  it('rejects truncated chunks and non-finite PCM', () => {
    expect(() => extractBipolarPeaksFromWav(wave([[0.5]]).slice(0, 45))).toThrow('Truncated');
    expect(() => extractBipolarPeaksFromWav(wave([[NaN]], 32, 3))).toThrow('non-finite');
  });

  it('restores computed peaks from async OPFS without requesting audio again and purges stale localStorage peak keys on boot', async () => {
    const storage = createMemoryStorage();
    storage.setItem('peak:legacy-song', '{"mins":[-0.1],"maxs":[0.1]}');
    storage.setItem('peak:lru', '["peak:legacy-song"]');
    storage.setItem('unrelated-pref', 'keep-me');
    vi.stubGlobal('localStorage', storage);

    const opfsMap = new Map<string, Uint8Array>();
    vi.doMock('../../src/lib/daw/worker/pool', () => ({
      opfsStore: {
        put: async (key: string, bytes: Uint8Array) => {
          opfsMap.set(key, new Uint8Array(bytes));
        },
        get: async (key: string) => ({ bytes: opfsMap.get(key) ?? null }),
      },
    }));

    const server = createServer((_request, response) => response.end(Buffer.from(wave([[0.25, -0.5]]))));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/audio.wav`;
    try {
      vi.resetModules();
      const first = await import('../../src/lib/audio/peaks');
      await first.extractBipolarPeaksFromUrl(url, 2);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await new Promise<void>((resolve) => server.close(() => resolve()));

      // Boot purge MUST remove stale peak:* / peak:lru entries while leaving unrelated keys intact
      expect(storage.getItem('peak:legacy-song')).toBeNull();
      expect(storage.getItem('peak:lru')).toBeNull();
      expect(storage.getItem('unrelated-pref')).toBe('keep-me');

      vi.resetModules();
      const reloaded = await import('../../src/lib/audio/peaks');
      const peaks = await reloaded.extractBipolarPeaksFromUrl(url, 2);
      const sliced = reloaded.readPeaks(url, 2, 0.125, 0.125)!;
      expect({ mins: [...peaks.mins], maxs: [...peaks.maxs] }).toEqual({ mins: [0, -0.5], maxs: [0.25, 0] });
      expect({ mins: [...sliced.mins], maxs: [...sliced.maxs] }).toEqual({ mins: [0, -0.5], maxs: [0, 0] });
      expect(reloaded.readPeaks('http://127.0.0.1:1/uncached.wav', 2)).toBeNull();
    } finally {
      vi.doUnmock('../../src/lib/daw/worker/pool');
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('maintains separate per-channel low/mid filter states across stereo L/R channels', () => {
    // Opposite-polarity 50 Hz low-frequency sine on L vs R at 8 kHz (step=1, 64 frames/bin):
    // a shared mono filter would alternate +A/-A across L/R and misclassify 50 Hz bass as high-frequency!
    const sr = 8000;
    const frames = 512;
    const left: number[] = new Array(frames);
    const right: number[] = new Array(frames);
    for (let i = 0; i < frames; i++) {
      const s = 0.7 * Math.sin((2 * Math.PI * 50 * i) / sr);
      left[i] = s;
      right[i] = -s;
    }
    const stereo = extractBipolarPeaksFromWav(wave([left, right], 16, 1, false, sr), 8)!;
    const mono = extractBipolarPeaksFromWav(wave([left], 16, 1, false, sr), 8)!;
    // Steady-state bins 4..7: stereo opposite-polarity 50 Hz MUST match mono low-band dominance (> 0.85)
    expect(stereo.low![5]).toBeGreaterThan(0.85);
    expect(stereo.high![5]).toBeLessThan(0.05);
    expect(Math.abs(stereo.low![5] - mono.low![5])).toBeLessThan(1e-4);
    expect(Math.abs(stereo.mid![5] - mono.mid![5])).toBeLessThan(1e-4);
    expect(Math.abs(stereo.high![5] - mono.high![5])).toBeLessThan(1e-4);
  });

  it('restores computed peaks via OPFS store when browser storage is absent', async () => {
    const store = new Map<string, Uint8Array>();
    vi.doMock('../../src/lib/daw/worker/pool', () => ({
      opfsStore: {
        put: async (key: string, bytes: Uint8Array) => {
          store.set(key, new Uint8Array(bytes));
        },
        get: async (key: string) => ({ bytes: store.get(key) ?? null }),
      },
    }));
    const server = createServer((_request, response) => response.end(Buffer.from(wave([[0.5, -0.25]]))));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/opfs-audio.wav`;
    try {
      const mod = await import('../../src/lib/audio/peaks');
      const computed = await mod.extractBipolarPeaksFromUrl(url, 2);
      expect([...computed.maxs]).toEqual([0.5, 0]);
      expect([...computed.mins]).toEqual([0, -0.25]);
      // Allow fire-and-forget OPFS persist promise to flush
      await new Promise((resolve) => setTimeout(resolve, 25));
      await new Promise<void>((resolve) => server.close(() => resolve()));

      mod.clearPeakMemoryCaches();
      const restored = await mod.extractBipolarPeaksFromUrl(url, 2);
      expect([...restored.maxs]).toEqual([0.5, 0]);
      expect([...restored.mins]).toEqual([0, -0.25]);
    } finally {
      vi.doUnmock('../../src/lib/daw/worker/pool');
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('collective waveform colors', () => {
  it('preserves the master outline at every bin', () => {
    const master = [0.25, 0.5, 1];
    const result = contributions(master, [
      [1, 2, 3],
      [3, 2, 1],
    ]);
    expect(result[0].map((bin) => bin.start)).toEqual([0, 0, 0]);
    expect(result[1].map((bin) => bin.end)).toEqual(master);
    expect(result[0].map((bin) => bin.end)).toEqual(result[1].map((bin) => bin.start));
  });

  it('sizes colors from separated audio energy, including silent instruments', () => {
    expect(contributions([0.8], [[1], [3], [0]])).toEqual([
      [{ start: 0, end: 0.2 }],
      [{ start: 0.2, end: 0.8 }],
      [{ start: 0.8, end: 0.8 }],
    ]);
  });

  it('keeps silent audio empty and handles clips outside their timeline interval', () => {
    expect(contributions([0, 0.5], [[0], [0]])).toEqual([
      [
        { start: 0, end: 0 },
        { start: 0, end: 0 },
      ],
      [
        { start: 0, end: 0 },
        { start: 0, end: 0 },
      ],
    ]);
  });
});
