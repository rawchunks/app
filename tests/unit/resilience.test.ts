import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, Wallet } from 'thirdweb/wallets';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function makeSignedToken(payload: { sub: string; evm?: string; svm?: string; exp?: number }): string {
  const body = {
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...payload,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  return `${encoded}.sig`;
}

beforeEach(() => {
  vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
  vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
  vi.stubGlobal('localStorage', createMemoryStorage());
  vi.stubGlobal('sessionStorage', createMemoryStorage());
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost:3001', href: 'http://localhost:3001/' },
    dispatchEvent: () => true,
    addEventListener: () => {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('getSmartAccountAdminWallet memoization', () => {
  it('returns the exact same wrapper reference across repeated renders for the same wallet', async () => {
    const { getSmartAccountAdminWallet } = await import('../../src/lib/evm/wallet');
    const adminAccount = { address: `0x${'1'.repeat(40)}` } as unknown as Account;
    const smartAccount = { address: `0x${'2'.repeat(40)}` } as unknown as Account;
    const activeWallet = {
      getAdminAccount: () => adminAccount,
    } as unknown as Wallet;

    const first = getSmartAccountAdminWallet(activeWallet, smartAccount);
    const second = getSmartAccountAdminWallet(activeWallet, smartAccount);
    expect(first).toBeDefined();
    expect(first).toBe(second);
    expect(first?.getAccount?.()).toBe(adminAccount);

    const otherWallet = {
      getAdminAccount: () => adminAccount,
    } as unknown as Wallet;
    const third = getSmartAccountAdminWallet(otherWallet, smartAccount);
    expect(third).toBeDefined();
    expect(third).not.toBe(first);
  });
});

describe('api client auth resilience', () => {
  it('never wipes rc_session_token or retries auth on 403 responses', async () => {
    const addr = `0x${'a'.repeat(40)}`;
    const token = makeSignedToken({ sub: addr, evm: addr });
    const calls: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      calls.push(init);
      return Response.json({ error: 'Counterpart proof required' }, { status: 403 });
    });

    const { api } = await import('../../src/lib/api/client');
    const ensurer = vi.fn(async () => makeSignedToken({ sub: addr, evm: addr }));
    api.setSignedSessionToken(token);
    api.registerSessionEnsurer(ensurer);

    const res = await api.fetch('/api/user', {
      method: 'PUT',
      userAddress: addr,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ evmAddress: addr }),
    });

    expect(res.status).toBe(403);
    expect(calls).toHaveLength(1);
    expect(ensurer).not.toHaveBeenCalled();
    expect(api.getSignedSessionToken(addr)).toBe(token);
  });

  it('retries 401 once and enforces bounded failure cooldown when session refresh fails', async () => {
    const addr = `0x${'b'.repeat(40)}`;
    const expiredOrRejected = makeSignedToken({ sub: addr, evm: addr });
    const calls: Headers[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      calls.push(new Headers(init.headers));
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    });

    const { api } = await import('../../src/lib/api/client');
    const ensurer = vi.fn(async () => null);
    api.setSignedSessionToken(expiredOrRejected);
    api.registerSessionEnsurer(ensurer);

    const res1 = await api.fetch('/api/voices?creator=' + addr, { userAddress: addr });
    expect(res1.status).toBe(401);
    expect(ensurer).toHaveBeenCalledTimes(1);

    // Second request within cooldown must NOT spam sessionEnsurer again
    const res2 = await api.fetch('/api/voices?creator=' + addr, { userAddress: addr });
    expect(res2.status).toBe(401);
    expect(ensurer).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it('sends credentials: include on playback stream endpoints', async () => {
    const addr = `0x${'c'.repeat(40)}`;
    const capturedInits: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      capturedInits.push(init);
      return Response.json({ ok: true });
    });

    const apiMod = await import('../../src/lib/api/client');
    await apiMod.api.fetch(
      '/api/songs/song-1/stream',
      apiMod.streamOptions({
        source: 'usdc',
        token: 'stream-key',
        account: addr,
        network: 'eip155:84532',
        walletToken: null,
      }),
    );

    expect(capturedInits).toHaveLength(1);
    expect(capturedInits[0].credentials).toBe('include');
  });
});

describe('OPFS PackfileEngine ensureInit concurrency', () => {
  it('awaits a single shared initPromise so concurrent puts/gets never race into memory backend', async () => {
    const { PackfileEngine } = await import('../../src/lib/daw/worker/opfs');

    const files = new Map<string, Uint8Array>();
    const makeHandle = (name: string) => ({
      createSyncAccessHandle: async () => ({
        getSize: () => files.get(name)?.byteLength ?? 0,
        read: (buf: ArrayBuffer | ArrayBufferView, opts?: { at?: number }) => {
          const src = files.get(name) ?? new Uint8Array(0);
          const at = opts?.at ?? 0;
          const dst =
            buf instanceof ArrayBuffer
              ? new Uint8Array(buf)
              : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          const slice = src.subarray(at, at + dst.byteLength);
          dst.set(slice);
          return slice.byteLength;
        },
        write: (buf: ArrayBuffer | ArrayBufferView, opts?: { at?: number }) => {
          const src =
            buf instanceof ArrayBuffer
              ? new Uint8Array(buf)
              : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          const at = opts?.at ?? 0;
          const prev = files.get(name) ?? new Uint8Array(0);
          const next = new Uint8Array(Math.max(prev.byteLength, at + src.byteLength));
          next.set(prev);
          next.set(src, at);
          files.set(name, next);
          return src.byteLength;
        },
        truncate: (size: number) => {
          const prev = files.get(name) ?? new Uint8Array(0);
          const next = new Uint8Array(size);
          next.set(prev.subarray(0, size));
          files.set(name, next);
        },
        flush: () => {},
        close: () => {},
      }),
    });

    const dirHandle = {
      getDirectoryHandle: async () => dirHandle,
      getFileHandle: async (name: string) => makeHandle(name),
      removeEntry: async (name: string) => {
        files.delete(name);
      },
    };

    let rootCalls = 0;
    const engine = new PackfileEngine({
      getRootDirectory: async () => {
        rootCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return dirHandle;
      },
    });

    const payloadA = new TextEncoder().encode('alpha-audio').buffer;
    const payloadB = new TextEncoder().encode('beta-audio').buffer;

    // Launch concurrent puts + stat BEFORE initialization completes
    const [entryA, entryB, statBefore] = await Promise.all([
      engine.put('clip:a', payloadA, 'audio/wav'),
      engine.put('clip:b', payloadB, 'audio/wav'),
      engine.stat(),
    ]);

    expect(rootCalls).toBe(1);
    expect(statBefore.backend).toBe('opfs');
    expect(entryA.key).toBe('clip:a');
    expect(entryB.key).toBe('clip:b');

    const readA = await engine.get('clip:a');
    const readB = await engine.get('clip:b');
    expect(new TextDecoder().decode(readA.bytes!)).toBe('alpha-audio');
    expect(new TextDecoder().decode(readB.bytes!)).toBe('beta-audio');
  });
});

describe('generation stream resilience and pending-job preservation', () => {
  it('recovers finalized songs via HTTP status poll when NDJSON stream drops at 88%', async () => {
    const { api } = await import('../../src/lib/api/client');
    const { watch } = await import('../../src/lib/api/stream');

    const fetchSpy = vi.spyOn(api, 'fetch').mockImplementation(async (input) => {
      const path = String(input);
      if (path.startsWith('/api/generation/events/')) {
        return new Response('{"status":"processing","progress":88}\n', { status: 200 });
      }
      if (path.startsWith('/api/generation/status/')) {
        return Response.json({
          status: 'ready',
          progress: 100,
          songs: [{ id: 'sng-1', variation: 1, title: 'Recovered', url: 'https://cdn.example/1.wav' }],
        });
      }
      return new Response('{}', { status: 503 });
    });

    const updates: any[] = [];
    await watch(
      '/api/generation/events/task-88?songId=sng-1',
      new AbortController().signal,
      (ev) => {
        updates.push(ev);
        return ev.status === 'ready';
      },
      { watchConfig: { maxRetries: 2, initialBackoffMs: 1, maxBackoffMs: 5, statusPollAttempts: 2 } },
    );

    expect(updates.some((u) => u.progress === 88)).toBe(true);
    expect(updates[updates.length - 1].status).toBe('ready');
    expect(fetchSpy.mock.calls.some(([p]) => String(p).startsWith('/api/generation/status/task-88'))).toBe(true);
  });

  it('preserves pending batch in localStorage on transient interruption and removes only on terminal error', async () => {
    const { api } = await import('../../src/lib/api/client');
    const { addPending, readPending } = await import('../../src/lib/studio/pending');
    const { followGenerationBatch } = await import('../../src/lib/studio/stream');
    const { StreamError } = await import('../../src/lib/api/stream');

    const addr = `0x${'d'.repeat(40)}`;
    const batch = {
      taskId: 'task-transient',
      songId: 'sng-transient',
      baseTitle: 'Midnight',
      pairSlots: [{ id: 'sng-transient', variation: 1 as const, title: 'Midnight (#1)' }],
      placeholders: [
        {
          id: 'ph-1',
          batchId: 'task-transient',
          variation: 1 as const,
          status: 'generating' as const,
          progress: 88,
          song: { id: 'sng-transient', title: 'Midnight', creator: addr, url: '', public: false } as any,
        },
      ],
      genAlbumId: null,
      resolvedTrackCover: '',
      createdAt: Date.now(),
    };
    addPending(addr, batch as any);

    const queryClient = new QueryClient();
    const watchMod = await import('../../src/lib/api/stream');
    vi.spyOn(watchMod, 'watch').mockRejectedValueOnce(
      new StreamError('Pod restarted during finalization', { status: 503, terminal: false }),
    );
    vi.spyOn(api, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));

    const settledTransient = await followGenerationBatch({
      batch: batch as any,
      address: addr,
      signal: new AbortController().signal,
      isCurrent: () => true,
      queryClient,
    });

    expect(settledTransient).toBe(false);
    expect(readPending(addr).some((b) => b.taskId === 'task-transient')).toBe(true);

    // Terminal 404 MUST remove the pending batch
    vi.spyOn(watchMod, 'watch').mockRejectedValueOnce(
      new StreamError('Task not found', { status: 404, terminal: true }),
    );
    const settledTerminal = await followGenerationBatch({
      batch: batch as any,
      address: addr,
      signal: new AbortController().signal,
      isCurrent: () => true,
      queryClient,
    });

    expect(settledTerminal).toBe(true);
    expect(readPending(addr).some((b) => b.taskId === 'task-transient')).toBe(false);
  });
});

describe('waveform peaks cache and authenticated lookup', () => {
  it('persists peaks asynchronously to OPFS without writing localStorage and always calls api.fetch directly', async () => {
    const opfsMap = new Map<string, Uint8Array>();
    const opfsPut = vi.fn(async (key: string, bytes: Uint8Array) => {
      opfsMap.set(key, new Uint8Array(bytes));
    });
    const opfsGet = vi.fn(async (key: string) => ({ bytes: opfsMap.get(key) ?? null }));
    vi.doMock('../../src/lib/daw/worker/pool', () => ({
      opfsStore: { put: opfsPut, get: opfsGet },
    }));

    const peakPayload = {
      mins: [-0.4, -0.2, -0.6, -0.1],
      maxs: [0.4, 0.2, 0.6, 0.1],
      rms: [0.25, 0.14, 0.4, 0.08],
      duration: 120,
    };

    const rawFetch = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', rawFetch);

    const { api } = await import('../../src/lib/api/client');
    const apiFetchSpy = vi.spyOn(api, 'fetch').mockResolvedValueOnce(Response.json(peakPayload));

    const peaksMod = await import('../../src/lib/audio/peaks');
    peaksMod.clearPeakMemoryCaches();
    const audioUrl = 'https://media.rawchunks.space/songs/generated/test-track.wav';
    const loaded = await peaksMod.extractBipolarPeaksFromUrl(audioUrl, 4);

    expect(loaded.bins).toBe(4);
    expect(rawFetch).not.toHaveBeenCalled();
    expect(apiFetchSpy).toHaveBeenCalledTimes(1);

    // Wait for async OPFS persist flush
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(opfsPut).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('peak:lru')).toBeNull();

    // Clear memory caches (simulating refresh): async OPFS restores peaks with zero extra network calls
    peaksMod.clearPeakMemoryCaches();
    expect(peaksMod.readPeaks(audioUrl, 4)).toBeNull();
    const restored = await peaksMod.extractBipolarPeaksFromUrl(audioUrl, 4);
    expect(restored.bins).toBe(4);
    expect(restored.duration).toBe(120);
    expect(restored.maxs[0]).toBeCloseTo(0.4, 2);
    expect(Math.max(...restored.maxs)).toBeCloseTo(0.6, 2);
    expect(rawFetch).not.toHaveBeenCalled();
    expect(apiFetchSpy).toHaveBeenCalledTimes(1);

    // Once hydrated from OPFS, synchronous readPeaks hits the in-memory cache immediately
    const syncHit = peaksMod.readPeaks(audioUrl, 4);
    expect(syncHit).not.toBeNull();
    expect(syncHit?.bins).toBe(4);

    vi.doUnmock('../../src/lib/daw/worker/pool');
  });
});

describe('DspHost live trigger auto-resume', () => {
  it('auto-resumes a suspended AudioContext on synth, drum, and sampler triggers', async () => {
    const { DspHost } = await import('../../src/lib/daw/host');
    const host = new DspHost();
    const resumeSpy = vi.fn(async () => {
      mockCtx.state = 'running';
    });
    const mockCtx = {
      state: 'suspended',
      resume: resumeSpy,
      suspend: vi.fn(async () => {
        mockCtx.state = 'suspended';
      }),
    };
    (host as unknown as { audioCtx: unknown }).audioCtx = mockCtx;

    host.triggerSynthNote('synth-1', { midi: 60, velocity: 0.8, durationSec: 0.5 });
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    mockCtx.state = 'suspended';
    host.triggerDrum('drums-1', { voice: 'kick', velocity: 0.9 });
    expect(resumeSpy).toHaveBeenCalledTimes(2);

    mockCtx.state = 'suspended';
    host.triggerSamplerNote('sampler-1', 64, 0.85, 0);
    expect(resumeSpy).toHaveBeenCalledTimes(3);
  });
});
