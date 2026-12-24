// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { purge, write } from '../src/lib/storage/quota';
import { writeProject, writeWip, type Project } from '../src/lib/storage/project';
import { writeCachedVideoBundle } from '../src/lib/video/cache';
import type { Score, Wip } from '../src/lib/video/types';
import { writeSession, sessionCacheKey, type SessionState } from '../src/lib/session';
import { usePublic } from '../src/hooks/use-public';
import type { Song } from '../src/lib/schema';

const mintMock = vi.hoisted(() => ({ ensure: vi.fn() }));
const accountMock = vi.hoisted(() => ({ account: { address: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e' } }));

vi.mock('thirdweb/react', () => ({
  useActiveAccount: () => accountMock.account,
  useActiveWallet: () => undefined,
  useAdminWallet: () => undefined,
}));

vi.mock('../src/hooks/use-address', () => ({
  useSelectedUserAddress: () => ({
    userAddress: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e',
  }),
}));

vi.mock('../src/hooks/use-mint', () => ({
  useMint: () => ({ ensure: mintMock.ensure, pending: '' }),
}));

function createQuotaStorage(maxChars: number): Storage {
  const map = new Map<string, string>();
  const totalChars = () => {
    let n = 0;
    for (const [k, v] of map.entries()) n += k.length + v.length;
    return n;
  };
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      const prev = map.get(key);
      const nextSize = totalChars() - (prev ? key.length + prev.length : 0) + key.length + value.length;
      if (nextSize > maxChars) {
        const err = new DOMException(
          `Failed to execute 'setItem' on 'Storage': Setting the value of '${key}' exceeded the quota.`,
          'QuotaExceededError',
        );
        throw err;
      }
      map.set(key, value);
    },
  };
}

function makeProject(songId: string): Project {
  return {
    song: {
      id: songId,
      title: songId,
      creator: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e',
      url: 'https://example.test/song.wav',
      duration: 120,
      tags: [],
      licenses: null,
      stream_price: null,
      license_price: null,
      public: false,
      created_at: '2026-12-01T00:00:00Z',
    },
    stems: [],
    takes: [],
    commits: [],
  };
}

function makeVideoBundle(songId: string): { score: Score; wip: Wip } {
  return {
    score: {
      songId,
      durationSec: 120,
      bpm: 120,
      segments: [],
      bars: [{ index: 0, start: 0, end: 2, energy: 0.5, onset: 0.2, centroidHz: 800, chroma: Array(12).fill(0) }],
    } as unknown as Score,
    wip: {
      songId,
      updatedAt: Date.now(),
    } as unknown as Wip,
  };
}

describe('Quota-safe storage eviction & cache caps', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('evicts multiple disposable cache prefixes until critical mint write succeeds while preserving auth/identity keys', () => {
    const storage = createQuotaStorage(540);
    // Critical keys that must never be evicted (~132 chars)
    storage.setItem('last_account', '{"address":"0x4f50"}');
    storage.setItem('selected_network', 'eip155:84532');
    storage.setItem('wallet-token:0x4f50', 'tok');
    storage.setItem('session:eip155:84532:0x4f50', '{"active":true}');
    // Disposable caches filling up the rest of quota (~376 chars -> total ~508/540, 32 chars free)
    storage.setItem('video-bundle:sng-1', 'x'.repeat(60));
    storage.setItem('market:folds:50:60', 'y'.repeat(120));
    storage.setItem('waveform:sng-2', 'z'.repeat(140));

    // Needs ~162 chars — evicting video-bundle: frees 78 chars (110 free < 162), so must continue to market: (+138 -> 248 free)
    const mintPayload = JSON.stringify({
      network: 'eip155:84532',
      cid: 'bafkreibkqalo4ms4dvzowfo26qkiu5kfd5wyh6jcabtmikpxbmumweongm',
      after: '44',
      submitted: false,
    });
    write(storage, 'mint:sng-e07b6f8b', mintPayload);

    expect(storage.getItem('mint:sng-e07b6f8b')).toBe(mintPayload);
    expect(storage.getItem('video-bundle:sng-1')).toBeNull();
    expect(storage.getItem('market:folds:50:60')).toBeNull();
    // Stops as soon as space is freed (waveform cache remains intact)
    expect(storage.getItem('waveform:sng-2')).toBe('z'.repeat(140));
    // Critical keys intact
    expect(storage.getItem('last_account')).toBe('{"address":"0x4f50"}');
    expect(storage.getItem('selected_network')).toBe('eip155:84532');
    expect(storage.getItem('wallet-token:0x4f50')).toBe('tok');
    expect(storage.getItem('session:eip155:84532:0x4f50')).toBe('{"active":true}');
  });

  it('writeSession recovers from quota exhaustion caused by video-bundle and market caches', () => {
    const storage = createQuotaStorage(400);
    storage.setItem('video-bundle:sng-big', 'v'.repeat(180));
    storage.setItem('market:folds:50:60', 'm'.repeat(150));

    const scope = { address: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e', network: 'eip155:84532' as const };
    const value: SessionState = {
      fundingSource: 'wallet',
      active: true,
      userAddress: scope.address,
      network: scope.network,
      keyId: 'key-1',
      token: 'session-token',
      budgetLimit: '1000000',
      budgetUsed: '0',
      budgetLocked: '0',
      budgetRemaining: '1000000',
      expiresAt: Date.now() + 3600_000,
    };

    writeSession(storage, scope, value);
    expect(storage.getItem(sessionCacheKey(scope))).toContain('session-token');
    expect(storage.getItem('video-bundle:sng-big')).toBeNull();
  });

  it('caps video-bundle:* to max 2 entries', () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 100));

    const b1 = makeVideoBundle('sng-1');
    const b2 = makeVideoBundle('sng-2');
    const b3 = makeVideoBundle('sng-3');

    writeCachedVideoBundle('sng-1', b1.score, b1.wip);
    writeCachedVideoBundle('sng-2', b2.score, b2.wip);
    writeCachedVideoBundle('sng-3', b3.score, b3.wip);

    expect(localStorage.getItem('video-bundle:sng-1')).toBeNull();
    expect(localStorage.getItem('video-bundle:sng-2')).not.toBeNull();
    expect(localStorage.getItem('video-bundle:sng-3')).not.toBeNull();
  });

  it('caps project:* to max 3 entries and wip:* to max 5 entries', () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 100));
    const addr = '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e';

    for (let i = 1; i <= 5; i++) {
      writeProject(makeProject(`sng-${i}`), addr);
    }
    const projectKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (k): k is string => Boolean(k?.startsWith('project:')),
    );
    expect(projectKeys).toHaveLength(3);
    expect(localStorage.getItem(`project:${addr}:sng-1`)).toBeNull();
    expect(localStorage.getItem(`project:${addr}:sng-2`)).toBeNull();
    expect(localStorage.getItem(`project:${addr}:sng-5`)).not.toBeNull();

    for (let i = 1; i <= 7; i++) {
      writeWip(`sng-${i}`, { updatedAt: i * 1000, tracks: [] });
    }
    const wipKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (k): k is string => Boolean(k?.startsWith('wip:')),
    );
    expect(wipKeys).toHaveLength(5);
    expect(localStorage.getItem('wip:sng-1')).toBeNull();
    expect(localStorage.getItem('wip:sng-2')).toBeNull();
    expect(localStorage.getItem('wip:sng-7')).not.toBeNull();
  });

  it('purge() atomically clears playback, queue, stream, wip, video-bundle, and workstation session keys while preserving songs:public', () => {
    localStorage.setItem('songs:public', '[{"id":"pub-1"}]');
    localStorage.setItem('songs:0xabc', '[{"id":"priv-1"}]');
    localStorage.setItem('playback:0xabc', '{"song":{"id":"priv-1"}}');
    localStorage.setItem('queue:0xabc', '{"userQueue":[]}');
    localStorage.setItem('stream:lane-1', '{"id":"lane-1"}');
    localStorage.setItem('wip:sng-1', '{"updatedAt":1}');
    localStorage.setItem('video-bundle:sng-1', '{"updatedAt":1}');
    sessionStorage.setItem('editing', '{"id":"priv-1"}');
    sessionStorage.setItem('video', '{"id":"priv-1"}');
    sessionStorage.setItem('editor_selection', '{"songId":"priv-1","start":0,"end":10}');

    purge();

    expect(localStorage.getItem('songs:public')).toBe('[{"id":"pub-1"}]');
    expect(localStorage.getItem('songs:0xabc')).toBeNull();
    expect(localStorage.getItem('playback:0xabc')).toBeNull();
    expect(localStorage.getItem('queue:0xabc')).toBeNull();
    expect(localStorage.getItem('stream:lane-1')).toBeNull();
    expect(localStorage.getItem('wip:sng-1')).toBeNull();
    expect(localStorage.getItem('video-bundle:sng-1')).toBeNull();
    expect(sessionStorage.getItem('editing')).toBeNull();
    expect(sessionStorage.getItem('video')).toBeNull();
    expect(sessionStorage.getItem('editor_selection')).toBeNull();
  });
});

describe('usePublic error surfacing', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mintMock.ensure.mockReset();
  });

  it('displays the actual concise publish error instead of blaming network change', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => '1');
    mintMock.ensure.mockRejectedValueOnce(new Error('The mint transaction reverted'));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => usePublic(), { wrapper });
    const song: Song = {
      id: 'sng-test',
      title: 'Test Track',
      creator: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e',
      url: 'https://example.test/song.wav',
      duration: 120,
      tags: [],
      licenses: null,
      stream_price: null,
      license_price: null,
      public: false,
      created_at: '2026-12-01T00:00:00Z',
    };

    const pricing = { stream_price: 0.01, license_price: 5, licenses: 20 };
    await act(async () => {
      const updated = await result.current.toggle(song, pricing);
      expect(updated).toBeNull();
    });

    expect(mintMock.ensure).toHaveBeenCalledWith(song, pricing);
    expect(errorSpy).toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith('The mint transaction reverted');
  });
});
