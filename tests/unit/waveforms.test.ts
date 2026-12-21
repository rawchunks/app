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
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

function samplePeakPayload(value = 0.6, duration = 180) {
  return {
    mins: [-value, -value * 0.5, -value * 0.8, -value * 0.25],
    maxs: [value, value * 0.5, value * 0.8, value * 0.25],
    rms: [value * 0.7, value * 0.35, value * 0.55, value * 0.18],
    duration,
  };
}

describe('unified non-blocking waveform peaks', () => {
  it('marks GET /api/editing/peaks as a public read without userAddress or auth headers', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.resetModules();

    const { isPublicRead, api } = await import('../../src/lib/api/client');
    const peakUrl = new URL('https://api.rawchunks.space/api/editing/peaks?songId=sng-pub&bins=512');

    expect(isPublicRead(peakUrl)).toBe(true);
    expect(isPublicRead(peakUrl, { method: 'HEAD' })).toBe(true);
    expect(isPublicRead(peakUrl, { method: 'POST' })).toBe(false);
    expect(isPublicRead(peakUrl, { userAddress: '0x1111111111111111111111111111111111111111' })).toBe(false);
    expect(isPublicRead(peakUrl, { headers: { authorization: 'Bearer tok' } })).toBe(false);
    expect(isPublicRead(peakUrl, { headers: { 'x-session-user-address': '0x1111' } })).toBe(false);

    const fetchSpy = vi.fn(async () => Response.json(samplePeakPayload()));
    vi.stubGlobal('fetch', fetchSpy);

    const controller = new AbortController();
    const res = await api.fetch(peakUrl.href, { signal: controller.signal });
    expect(res.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(peakUrl.href, {
      method: 'GET',
      signal: controller.signal,
    });
  });

  it('fetches songId-only peaks via /api/editing/peaks?songId=...&bins=512 without calling fetchAudioArrayBuffer', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/creator/track', origin: 'http://localhost:3001', href: 'http://localhost:3001/creator/track' },
    });
    vi.stubGlobal('indexedDB', {});

    const idbStore = new Map<string, any>();
    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => Array.from(idbStore.entries()).map(([key, record]) => ({ key, record })),
      readPeaksRecord: async (key: string) => idbStore.get(key) ?? null,
      writePeaksRecord: async (key: string, record: any) => {
        idbStore.set(key, record);
      },
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      expect(target).toBe('https://api.rawchunks.space/api/editing/peaks?songId=sng-123&bins=512');
      return Response.json(samplePeakPayload(0.75, 145));
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');
      const fetchMod = await import('../../src/lib/audio/fetch');
      const audioFetchSpy = vi.spyOn(fetchMod, 'fetchAudioArrayBuffer');

      const mags = await peaksMod.extractPeaksFromUrl('', 256, 'normal', 'sng-123');
      expect(mags).toHaveLength(256);
      expect(Math.max(...mags)).toBeCloseTo(0.75, 2);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(audioFetchSpy).not.toHaveBeenCalled();

      // Cached synchronously under song:sng-123
      const cached = peaksMod.readPeaks('', 256, 0, undefined, 'sng-123');
      expect(cached).not.toBeNull();
      expect(cached!.bins).toBe(256);
      expect(idbStore.has('song:sng-123')).toBe(true);
    } finally {
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('cross-indexes url and song:${songId} in both memory and IndexedDB for 0 ms navigation hits', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/creator', origin: 'http://localhost:3001', href: 'http://localhost:3001/creator' },
    });
    vi.stubGlobal('indexedDB', {});

    const idbStore = new Map<string, any>();
    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => Array.from(idbStore.entries()).map(([key, record]) => ({ key, record })),
      readPeaksRecord: async (key: string) => idbStore.get(key) ?? null,
      writePeaksRecord: async (key: string, record: any) => {
        idbStore.set(key, record);
      },
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    const songUrl = 'https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/track-a.wav';
    const fetchSpy = vi.fn(async () => Response.json(samplePeakPayload(0.8, 210)));
    vi.stubGlobal('fetch', fetchSpy);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');
      await peaksMod.extractPeaksFromUrl(songUrl, 256, 'normal', 'sng-cross-1');
      await new Promise((r) => setTimeout(r, 10));

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(idbStore.has(songUrl)).toBe(true);
      expect(idbStore.has('song:sng-cross-1')).toBe(true);

      // Navigating to /creator/song where song.url is initially blank hits synchronously in 0 ms
      const bySongIdOnly = peaksMod.readPeaks('', 256, 0, undefined, 'sng-cross-1');
      expect(bySongIdOnly).not.toBeNull();
      expect(bySongIdOnly!.bins).toBe(256);
      expect(Math.max(...bySongIdOnly!.maxs)).toBeCloseTo(0.8, 2);

      // Reverse direction: only song:sng-cross-1 in IDB, then reading with (newUrl, songId) cross-indexes newUrl
      const newUrl = 'https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/track-a-alt.wav';
      peaksMod.clearPeakMemoryCaches();
      const fromIdb = await peaksMod.extractBipolarPeaksFromUrl(newUrl, 128, 0, undefined, 'normal', 'sng-cross-1');
      await new Promise((r) => setTimeout(r, 10));
      expect(fromIdb.bins).toBe(128);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(peaksMod.readPeaks(newUrl, 64)).not.toBeNull();
      expect(idbStore.has(newUrl)).toBe(true);
    } finally {
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('bounds remote /api/editing/peaks calls to a 4-slot FIFO queue and retries HTTP 429 using clamped Retry-After', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/creator', origin: 'http://localhost:3001', href: 'http://localhost:3001/creator' },
    });
    vi.stubGlobal('indexedDB', {});

    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => [],
      readPeaksRecord: async () => null,
      writePeaksRecord: async () => {},
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    let active = 0;
    let maxActive = 0;
    const dispatched: string[] = [];
    const resolvers: Array<() => void> = [];

    const queueFetch = vi.fn(async (input: RequestInfo | URL) => {
      const target = String(input);
      const id = new URL(target).searchParams.get('songId') || '';
      dispatched.push(id);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          active--;
          resolve();
        });
      });
      return Response.json(samplePeakPayload(0.5, 100));
    });
    vi.stubGlobal('fetch', queueFetch);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');
      expect(peaksMod.REMOTE_PEAKS_MAX_CONCURRENCY).toBe(4);

      const promises = Array.from({ length: 7 }, (_, i) =>
        peaksMod.extractPeaksFromUrl('', 64, 'normal', `sng-q-${i}`),
      );
      await new Promise((r) => setTimeout(r, 15));

      // Exactly 4 active, 3 waiting in FIFO queue
      expect(maxActive).toBe(4);
      expect(dispatched).toEqual(['sng-q-0', 'sng-q-1', 'sng-q-2', 'sng-q-3']);

      while (resolvers.length > 0 || dispatched.length < 7) {
        const next = resolvers.shift();
        if (next) next();
        await new Promise((r) => setTimeout(r, 5));
      }

      const results = await Promise.all(promises);
      expect(results).toHaveLength(7);
      expect(maxActive).toBe(4);
      expect(dispatched).toEqual(['sng-q-0', 'sng-q-1', 'sng-q-2', 'sng-q-3', 'sng-q-4', 'sng-q-5', 'sng-q-6']);

      // Now verify 429 Retry-After clamping (0.1s -> 500ms, 30s -> 5000ms) and recovery without WAV fallback
      vi.useFakeTimers();
      let attempts = 0;
      const retryFetch = vi.fn(async (input: RequestInfo | URL) => {
        const target = String(input);
        expect(target).toContain('/api/editing/peaks?');
        attempts++;
        if (attempts === 1) {
          return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '0.1' } });
        }
        if (attempts === 2) {
          return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '30' } });
        }
        return Response.json(samplePeakPayload(0.9, 120));
      });
      vi.stubGlobal('fetch', retryFetch);

      const pendingRetry = peaksMod.extractPeaksFromUrl(
        'https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/retry-429.wav',
        64,
        'normal',
        'sng-429',
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toBe(1);
      // Clamped min 500ms triggers attempt 2
      await vi.advanceTimersByTimeAsync(450);
      expect(attempts).toBe(2);
      // Must wait full clamped max 5000ms before attempt 3
      await vi.advanceTimersByTimeAsync(4500);
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(600);
      expect(attempts).toBe(3);

      const recovered = await pendingRetry;
      expect(recovered).toHaveLength(64);
      expect(Math.max(...recovered)).toBeCloseTo(0.9, 2);
      expect(retryFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('honors AbortSignal for queued and in-flight requests without corrupting other subscribers', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/creator', origin: 'http://localhost:3001', href: 'http://localhost:3001/creator' },
    });
    vi.stubGlobal('indexedDB', {});

    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => [],
      readPeaksRecord: async () => null,
      writePeaksRecord: async () => {},
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    const seenIds: string[] = [];
    const gates = new Map<string, () => void>();
    const abortedIds: string[] = [];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      const id = new URL(target).searchParams.get('songId') || target;
      seenIds.push(id);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          abortedIds.push(id);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        gates.set(id, () => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return Response.json(samplePeakPayload(0.65, 90));
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');

      // Fill all 4 remote queue slots first
      const c0 = new AbortController();
      const p0 = peaksMod.extractPeaksFromUrl(
        'https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/s0.wav',
        64,
        'normal',
        'sng-a0',
        c0.signal,
      );
      const p1 = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-a1');
      const p2 = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-a2');
      const p3 = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-a3');

      await new Promise((r) => setTimeout(r, 15));
      expect(gates.size).toBe(4);

      // 5th item sits in queue; abort before dispatch -> must NEVER hit fetch
      const cQueued = new AbortController();
      const pQueued = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-queued-abort', cQueued.signal);

      // Shared subscribers on sng-a1: aborting subA must NOT cancel subB
      const cSubA = new AbortController();
      const cSubB = new AbortController();
      const pSubA = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-a1', cSubA.signal);
      const pSubB = peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-a1', cSubB.signal);

      await new Promise((r) => setTimeout(r, 10));

      cQueued.abort();
      await expect(pQueued).rejects.toMatchObject({ name: 'AbortError' });

      // Abort single subscriber on in-flight sng-a0 -> cancels underlying HTTP fetch and never falls back to WAV
      c0.abort();
      await expect(p0).rejects.toMatchObject({ name: 'AbortError' });
      expect(abortedIds).toContain('sng-a0');

      // Abort only subA on sng-a1 -> subA rejects, but sng-a1 stays alive for p1 and subB
      cSubA.abort();
      await expect(pSubA).rejects.toMatchObject({ name: 'AbortError' });
      expect(abortedIds).not.toContain('sng-a1');

      gates.get('sng-a1')?.();
      gates.get('sng-a2')?.();
      gates.get('sng-a3')?.();

      const [r1, rSubB, r2, r3] = await Promise.all([p1, pSubB, p2, p3]);
      expect(r1).toHaveLength(64);
      expect(rSubB).toHaveLength(64);
      expect(r2).toHaveLength(64);
      expect(r3).toHaveLength(64);
      expect(seenIds).not.toContain('sng-queued-abort');
      expect(seenIds).not.toContain('https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/s0.wav');
    } finally {
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('caps full-WAV peak fallback to 1 concurrent download for non-DAW previews and bypasses for high priority', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/creator', origin: 'http://localhost:3001', href: 'http://localhost:3001/creator' },
    });
    vi.stubGlobal('indexedDB', {});

    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => [],
      readPeaksRecord: async () => null,
      writePeaksRecord: async () => {},
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    const wavBytes = wave([[0.5, -0.5, 0.25, -0.25]]);
    let activeNormalWav = 0;
    let activeTotalWav = 0;
    let maxNormalWav = 0;
    let maxWithHighWav = 0;
    const wavResolvers: Array<() => void> = [];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      if (target.includes('/api/editing/peaks')) {
        return new Response('Not Found', { status: 404 });
      }
      const isHigh = target.includes('high.wav');
      activeTotalWav++;
      if (!isHigh) {
        activeNormalWav++;
        maxNormalWav = Math.max(maxNormalWav, activeNormalWav);
      } else {
        maxWithHighWav = Math.max(maxWithHighWav, activeTotalWav);
      }
      await new Promise<void>((resolve, reject) => {
        const release = () => {
          activeTotalWav = Math.max(0, activeTotalWav - 1);
          if (!isHigh) activeNormalWav = Math.max(0, activeNormalWav - 1);
        };
        const onAbort = () => {
          release();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        wavResolvers.push(() => {
          init?.signal?.removeEventListener('abort', onAbort);
          release();
          resolve();
        });
      });
      return new Response(wavBytes.slice(0), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');
      expect(peaksMod.MAX_PEAK_WAV_FALLBACK_CONCURRENCY).toBe(1);

      const pA = peaksMod.extractPeaksFromUrl('https://cdn.example.com/a.wav', 4, 'normal');
      const pB = peaksMod.extractPeaksFromUrl('https://cdn.example.com/b.wav', 4, 'normal');
      const pC = peaksMod.extractPeaksFromUrl('https://cdn.example.com/c.wav', 4, 'normal');

      await new Promise((r) => setTimeout(r, 20));
      // Strictly 1 concurrent normal-priority WAV fallback download
      expect(maxNormalWav).toBe(1);
      expect(wavResolvers).toHaveLength(1);

      // High-priority DAW clip bypasses the 1-slot preview fallback queue
      const pHigh = peaksMod.extractPeaksFromUrl('https://cdn.example.com/high.wav', 4, 'high');
      await new Promise((r) => setTimeout(r, 20));
      expect(maxWithHighWav).toBe(2);

      while (wavResolvers.length > 0) {
        wavResolvers.shift()?.();
        await new Promise((r) => setTimeout(r, 10));
      }
      const [rA, rB, rC, rHigh] = await Promise.all([pA, pB, pC, pHigh]);
      expect(rA).toHaveLength(4);
      expect(rB).toHaveLength(4);
      expect(rC).toHaveLength(4);
      expect(rHigh).toHaveLength(4);
      expect(maxNormalWav).toBe(1);

      // Aborting an in-flight WAV fallback cancels the underlying HTTP fetch signal and frees the 1-slot gate
      const abortedWavUrls: string[] = [];
      const abortFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        if (target.includes('/api/editing/peaks')) {
          return new Response('Not Found', { status: 404 });
        }
        if (target.includes('cancel-me.wav')) {
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              abortedWavUrls.push(target);
              reject(new DOMException('Aborted', 'AbortError'));
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return new Response(wavBytes.slice(0), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      });
      vi.stubGlobal('fetch', abortFetch);

      const cWav = new AbortController();
      const pCancelled = peaksMod.extractPeaksFromUrl(
        'https://cdn.example.com/cancel-me.wav',
        4,
        'normal',
        undefined,
        cWav.signal,
      );
      const pAfter = peaksMod.extractPeaksFromUrl('https://cdn.example.com/after-cancel.wav', 4, 'normal');

      await new Promise((r) => setTimeout(r, 15));
      cWav.abort();
      await expect(pCancelled).rejects.toMatchObject({ name: 'AbortError' });
      const rAfter = await pAfter;
      expect(rAfter).toHaveLength(4);
      expect(abortedWavUrls).toEqual(['https://cdn.example.com/cancel-me.wav']);
    } finally {
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('never imports DAW worker pool on public song/creator/video pages when IndexedDB is present', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: {
        pathname: '/creator-name/song-title',
        origin: 'http://localhost:3001',
        href: 'http://localhost:3001/creator-name/song-title',
      },
    });
    vi.stubGlobal('indexedDB', {});

    let workerPoolImports = 0;
    const opfsMap = new Map<string, Uint8Array>();
    vi.doMock('../../src/lib/daw/worker/pool', () => {
      workerPoolImports++;
      return {
        opfsStore: {
          put: async (key: string, bytes: Uint8Array) => {
            opfsMap.set(key, new Uint8Array(bytes));
          },
          get: async (key: string) => ({ bytes: opfsMap.get(key) ?? null }),
        },
      };
    });

    const idbStore = new Map<string, any>();
    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => Array.from(idbStore.entries()).map(([key, record]) => ({ key, record })),
      readPeaksRecord: async (key: string) => idbStore.get(key) ?? null,
      writePeaksRecord: async (key: string, record: any) => {
        idbStore.set(key, record);
      },
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    const fetchSpy = vi.fn(async () => Response.json(samplePeakPayload(0.7, 160)));
    vi.stubGlobal('fetch', fetchSpy);

    try {
      vi.resetModules();
      const peaksMod = await import('../../src/lib/audio/peaks');
      const url = 'https://pub-fe479ba223594154bafa46e42d2fc7c6.r2.dev/songs/public-page.wav';

      expect(peaksMod.readPeaks(url, 64, 0, undefined, 'sng-public')).toBeNull();
      const loaded = await peaksMod.extractPeaksFromUrl(url, 64, 'normal', 'sng-public');
      await new Promise((r) => setTimeout(r, 20));

      expect(loaded).toHaveLength(64);
      expect(workerPoolImports).toBe(0);
      expect(idbStore.has(url)).toBe(true);
      expect(idbStore.has('song:sng-public')).toBe(true);

      // Reload from IndexedDB after clearing RAM: still zero DAW worker pool imports!
      peaksMod.clearPeakMemoryCaches();
      const restored = await peaksMod.extractPeaksFromUrl(url, 64, 'normal', 'sng-public');
      await new Promise((r) => setTimeout(r, 20));
      expect(restored).toHaveLength(64);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(workerPoolImports).toBe(0);

      // Inside /editor, OPFS IS enabled cleanly
      vi.stubGlobal('window', {
        location: {
          pathname: '/editor/sng-public',
          origin: 'http://localhost:3001',
          href: 'http://localhost:3001/editor/sng-public',
        },
      });
      peaksMod.clearPeakMemoryCaches();
      await peaksMod.extractPeaksFromUrl(url, 64, 'normal', 'sng-public');
      await new Promise((r) => setTimeout(r, 20));
      expect(workerPoolImports).toBe(1);
    } finally {
      vi.doUnmock('../../src/lib/daw/worker/pool');
      vi.doUnmock('../../src/lib/storage/media');
    }
  });

  it('retries 401 once on public routes and attaches userAddress upfront on /video workstation routes', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
    vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
    vi.stubGlobal('window', {
      location: { pathname: '/song/sng-private-1', origin: 'http://localhost:3001', href: 'http://localhost:3001/song/sng-private-1' },
    });
    vi.stubGlobal('indexedDB', {});

    vi.doMock('../../src/lib/storage/media', () => ({
      readAllPeakRecords: async () => [],
      readPeaksRecord: async () => null,
      writePeaksRecord: async () => {},
      readCachedAudio: async () => null,
      writeCachedAudio: async () => {},
    }));

    try {
      vi.resetModules();
      const { api } = await import('../../src/lib/api/client');
      const owner = '0x2222222222222222222222222222222222222222';
      vi.spyOn(api, 'getSignedSessionPayload').mockReturnValue({ sub: owner });
      const apiFetchSpy = vi.spyOn(api, 'fetch').mockImplementation(async (_input, init) => {
        if (init?.userAddress === owner) {
          return Response.json(samplePeakPayload(0.55, 130));
        }
        return new Response('Unauthorized', { status: 401 });
      });

      const peaksMod = await import('../../src/lib/audio/peaks');
      const peaks = await peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-private-1');
      expect(peaks).toHaveLength(64);
      expect(Math.max(...peaks)).toBeCloseTo(0.55, 2);
      expect(apiFetchSpy).toHaveBeenCalledTimes(2);
      expect(apiFetchSpy.mock.calls[0][1]).not.toHaveProperty('userAddress');
      expect(apiFetchSpy.mock.calls[1][1]).toMatchObject({ userAddress: owner });

      // On /video, /editor, /studio workstation routes, attach userAddress on attempt 0 (zero 401 round-trip!)
      apiFetchSpy.mockClear();
      vi.stubGlobal('window', {
        location: { pathname: '/video/sng-private-2', origin: 'http://localhost:3001', href: 'http://localhost:3001/video/sng-private-2' },
      });
      const videoPeaks = await peaksMod.extractPeaksFromUrl('', 64, 'normal', 'sng-private-2');
      expect(videoPeaks).toHaveLength(64);
      expect(Math.max(...videoPeaks)).toBeCloseTo(0.55, 2);
      expect(apiFetchSpy).toHaveBeenCalledTimes(1);
      expect(apiFetchSpy.mock.calls[0][1]).toMatchObject({ userAddress: owner });
    } finally {
      vi.doUnmock('../../src/lib/storage/media');
    }
  });
});
