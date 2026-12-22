// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ time: 0, funded: true, update: (_: number) => { }, duration: (_: number) => { }, end: () => { }, fetch: vi.fn(), billing: { source: 'session' as 'session' | 'credits', token: 'key-a' as string | null, account: 'listener-a', network: 'eip155:84532', walletToken: 'wallet-a' } }));
vi.mock('@/lib/audio/deck', () => ({ audio: { load: vi.fn(() => { f.time = 0; }), play: vi.fn(), pause: vi.fn(), seek: vi.fn((t: number) => { f.time = t; f.update(t); }), reset: vi.fn(), stopImmediate: vi.fn(), preloadNext: vi.fn(), hasSource: () => true, position: () => f.time, setOnTimeUpdate: (cb: any) => { f.update = cb; }, setOnDuration: (cb: any) => { f.duration = cb; }, setOnEnd: (cb: any) => { f.end = cb; } } }));
vi.mock('@/lib/api/client', () => ({ api: { fetch: f.fetch }, hasStreamBudget: () => f.funded, hasPromoCreditsOnly: () => false, captureStreamBilling: () => [{ ...f.billing }], streamOptions: (b: any) => ({ key: b.token, network: b.network, userAddress: b.account, headers: { authorization: `Bearer ${b.token}` } }), registerAddressGetter: vi.fn() }));
vi.mock('@/lib/api/compose', () => ({ compose: { fetch: f.fetch, keys: { currentToken: () => f.billing.token }, wallets: { current: () => ({ address: f.billing.account }) } } }));
vi.mock('@/lib/gate', () => ({ openGate: vi.fn(async () => false) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import { store } from '@/lib/store'; import { audio } from '@/lib/audio/deck'; import { openGate } from '@/lib/gate';
const song = { id: 'song-a', title: 'A', creator: 'creator', url: 'https://cdn.test/a.wav', duration: 180, stream_price: .03, public: true } as any;
const requests = () => f.fetch.mock.calls.filter(c => String(c[0]).endsWith('/checkpoint'));
const body = (c: any[]) => JSON.parse(c[1].body);
const receipt = (b: any) => Response.json({ success: true, result: { acceptedListenedSeconds: b.listenedSeconds, billedWei: String(Math.floor(b.listenedSeconds * 500)), deltaWei: '0', status: 'confirmed' } });
function onceCheckpoint(run: (b: any) => Promise<Response>) { const original = f.fetch.getMockImplementation()!; f.fetch.mockImplementation((path: string, init: any) => { if (path.endsWith('/checkpoint')) { f.fetch.mockImplementation(original); return run(JSON.parse(init.body)); } return original(path, init); }); }
async function settle() { for (let i = 0; i < 12; i++)await Promise.resolve(); }
function advance(t: number) { f.time = t; f.update(t); }
beforeEach(async () => { store.clearUserWorkspace(); await settle(); vi.useFakeTimers(); vi.clearAllMocks(); localStorage.clear(); f.time = 0; f.funded = true; f.billing = { source: 'session', token: 'key-a', account: 'listener-a', network: 'eip155:84532', walletToken: 'wallet-a' }; f.fetch.mockImplementation(async (p: string, i: any) => p.endsWith('/checkpoint') ? receipt(JSON.parse(i.body)) : Response.json({ paymentIntentId: 'intent-a', url: song.url })); window.dispatchEvent(new Event('online')); await settle(); f.fetch.mockClear(); store.setUserAddress('listener-a'); store.setActiveSong(song); });
afterEach(async () => { store.clearUserWorkspace(); await settle(); vi.clearAllTimers(); vi.useRealTimers(); });
it('starts funded CDN audio before a pending payment request resolves', async () => { let resolve!: (r: Response) => void; f.fetch.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; })); const started = store.setPlaying(true); expect(audio.play).toHaveBeenCalled(); expect(await started).toBe(true); resolve(Response.json({ paymentIntentId: 'intent-a' })); await settle(); });
it('bills zero for waiting, loading and buffering with a stationary media playhead', async () => { await store.setPlaying(true); await settle(); vi.setSystemTime(Date.now() + 120000); advance(0); store.setActiveSong(null); await settle(); expect(requests().map(body)).toEqual([expect.objectContaining({ listenedSeconds: 0, terminal: true })]); });
it('bills the 2.003 seconds actually played before switching songs', async () => { await store.setPlaying(true); await settle(); advance(2.003); store.setActiveSong({ ...song, id: 'song-b' }); await settle(); expect(body(requests()[0])).toMatchObject({ listenedSeconds: 2.003, terminal: true }); });
it('captures a fractional media tail at pause and excludes seek jumps', async () => { await store.setPlaying(true); await settle(); advance(2); store.setPlayhead(12); advance(13); f.time = 13.125; await store.setPlaying(false); await settle(); expect(body(requests()[0]).listenedSeconds).toBe(3.125); });
it('keeps heard usage bound to the outgoing song while its admission is pending', async () => { let resolve!: (r: Response) => void; f.fetch.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; })); await store.setPlaying(true); advance(2); store.setActiveSong({ ...song, id: 'song-b' }); resolve(Response.json({ paymentIntentId: 'intent-a', url: song.url })); await settle(); expect(requests()[0][0]).toBe('/api/songs/song-a/stream/checkpoint'); expect(body(requests()[0])).toMatchObject({ listenedSeconds: 2, terminal: true }); });
it('serializes a report followed by a fractional terminal tail', async () => { await store.setPlaying(true); await settle(); let resolve!: (r: Response) => void; onceCheckpoint(() => new Promise<Response>(r => { resolve = r; })); advance(20); advance(20.125); store.setActiveSong(null); await settle(); expect(requests()).toHaveLength(1); resolve(receipt({ listenedSeconds: 20 })); await settle(); expect(requests().map(body)).toEqual([expect.objectContaining({ listenedSeconds: 20, terminal: false }), expect.objectContaining({ listenedSeconds: 20.125, terminal: true })]); });
it('retries the same failed obligation and preserves audio played offline', async () => { await store.setPlaying(true); await settle(); onceCheckpoint(async () => { throw Error('Offline'); }); advance(20); await settle(); advance(21.125); store.setActiveSong(null); await settle(); await vi.advanceTimersByTimeAsync(1000); await settle(); const r = requests().map(body); expect(r[1]).toEqual(r[0]); expect(r.at(-1)).toMatchObject({ listenedSeconds: 21.125, terminal: true }); });
it('flushes page-exit usage and retains it until acknowledgment', async () => { await store.setPlaying(true); await settle(); advance(2.003); f.fetch.mockRejectedValue(Error('Offline')); window.dispatchEvent(new Event('pagehide')); await settle(); expect(requests().map(body)).toContainEqual(expect.objectContaining({ listenedSeconds: 2.003, terminal: true })); const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k?.startsWith('stream:')); expect(keys).toHaveLength(1); expect(JSON.parse(localStorage.getItem(keys[0]!)!).observedMs).toBe(2003); });
it('preserves the admitted credential on account change', async () => { await store.setPlaying(true); await settle(); advance(2); f.billing = { ...f.billing, account: 'listener-b', token: 'key-b', network: 'eip155:8453' }; store.setUserAddress('listener-b'); await settle(); expect(requests()[0][1]).toMatchObject({ key: 'key-a', network: 'eip155:84532', userAddress: 'listener-a' }); });
it('does not acknowledge HTTP 200 success:false', async () => { await store.setPlaying(true); await settle(); onceCheckpoint(async () => Response.json({ success: false, result: null })); advance(20); await settle(); await vi.advanceTimersByTimeAsync(1000); await settle(); expect(requests()).toHaveLength(2); expect(requests().map(body)[1]).toEqual(requests().map(body)[0]); });

it('retains fractional usage across pause and resume without counting paused time', async () => {
  await store.setPlaying(true); await settle(); advance(2.003);
  await store.setPlaying(false); await settle(); vi.setSystemTime(Date.now() + 60000);
  await store.setPlaying(true); advance(3.128); store.setActiveSong(null); await settle();
  expect(requests().map(body)).toEqual([
    expect.objectContaining({ listenedSeconds: 2.003, terminal: false }),
    expect.objectContaining({ listenedSeconds: 3.128, terminal: true }),
  ]);
});
it('settles the outgoing repeat and starts a new playback at zero usage', async () => {
  await store.setPlaying(true); await settle(); advance(2.003); store.setRepeatMode('one');
  f.end(); await settle(); advance(1.125); store.setActiveSong(null); await settle();
  expect(requests().map(body)).toEqual([
    expect.objectContaining({ listenedSeconds: 2.003, terminal: true }),
    expect.objectContaining({ listenedSeconds: 1.125, terminal: true }),
  ]);
  const admissions = f.fetch.mock.calls.filter(c => String(c[0]).endsWith('/stream'));
  expect(admissions).toHaveLength(2);
  expect(admissions[1][1].headers['x-idempotency-key']).not.toBe(admissions[0][1].headers['x-idempotency-key']);
});
it('keeps a logout settlement on the captured credential', async () => {
  await store.setPlaying(true); await settle(); advance(2.003); store.clearUserWorkspace(); await settle();
  expect(body(requests()[0])).toMatchObject({ listenedSeconds: 2.003, terminal: true });
  expect(requests()[0][1].key).toBe('key-a');
});
it('does not retry forever when actual media progress exceeds the admitted duration', async () => {
  store.setActiveSong({ ...song, duration: 2 }); await store.setPlaying(true); await settle();
  onceCheckpoint(async b => receipt({ ...b, listenedSeconds: Math.min(b.listenedSeconds, 2) }));
  advance(2.003); store.setActiveSong(null); await settle();
  expect(body(requests()[0])).toMatchObject({ listenedSeconds: 2, terminal: true });
  expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k?.startsWith('stream:'))).toHaveLength(0);
});

it('continues reporting after an online event with no unacknowledged usage', async () => {
  await store.setPlaying(true); await settle(); window.dispatchEvent(new Event('online')); await settle();
  advance(20); await settle(); expect(requests()).toHaveLength(1); expect(body(requests()[0]).listenedSeconds).toBe(20);
});

it.each([
  ['eip155:84532', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'],
  ['eip155:42431', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'],
  ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'eip155:84532'],
  ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'eip155:42431'],
])('keeps a %s payment session through songs minted on %s', async (network, mintedOn) => {
  f.billing = { ...f.billing, network };
  store.setActiveSong({ ...song, network: mintedOn });
  await store.setPlaying(true); await settle(); advance(20); await settle();
  advance(40); await settle(); advance(40.125);
  store.setActiveSong({ ...song, id: 'song-b', network: mintedOn }); await settle();
  await store.setPlaying(true); await settle(); advance(2.003);
  store.setActiveSong(null); await settle();
  expect(requests().map(body)).toEqual([
    expect.objectContaining({ listenedSeconds: 20, terminal: false }),
    expect.objectContaining({ listenedSeconds: 40, terminal: false }),
    expect.objectContaining({ listenedSeconds: 40.125, terminal: true }),
    expect.objectContaining({ listenedSeconds: 2.003, terminal: true }),
  ]);
  for (const request of f.fetch.mock.calls.filter(c => /\/stream(?:\/checkpoint)?$/.test(String(c[0])))) expect(request[1]).toMatchObject({ network, key: 'key-a', userAddress: 'listener-a' });
});

it('pauses audio when the creator has no payout on the payment network', async () => {
  f.fetch.mockResolvedValueOnce(Response.json({ error: 'Creator payout unavailable' }, { status: 409 }));
  await store.setPlaying(true); advance(2.003); await settle();
  expect(audio.pause).toHaveBeenCalled();
  expect(store.getState().isPlaying).toBe(false);
  expect(requests()).toHaveLength(0);
  expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k?.startsWith('stream:'))).toHaveLength(0);
});

it('pauses on a rejected settlement and clears the rejected checkpoint', async () => {
  await store.setPlaying(true); await settle();
  onceCheckpoint(async () => Response.json({ error: 'Recipient is invalid' }, { status: 422 }));
  advance(20); await settle();
  expect(audio.pause).toHaveBeenCalled();
  expect(store.getState().isPlaying).toBe(false);
  expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k?.startsWith('stream:'))).toHaveLength(0);
});

it('drains an in-flight checkpoint and its fractional tail before session closure completes', async () => {
  f.billing.token = 'closing-key';
  await store.setPlaying(true); await settle();
  let accept!: (response: Response) => void;
  onceCheckpoint(() => new Promise<Response>(resolve => { accept = resolve; }));
  advance(20); advance(20.125);
  let done = false;
  const closing = store.closeSessionPlayback('closing-key').then(value => { done = value; return value; });
  expect(store.getState().isPlaying).toBe(false);
  expect(audio.pause).toHaveBeenCalled();
  await settle(); expect(done).toBe(false); expect(requests()).toHaveLength(1);
  accept(receipt({ listenedSeconds: 20 })); await settle();
  expect(await closing).toBe(true);
  expect(requests().map(body)).toEqual([
    expect.objectContaining({ listenedSeconds: 20, terminal: false }),
    expect.objectContaining({ listenedSeconds: 20.125, terminal: true }),
  ]);
});

it('pauses paid playback immediately when admission fails with 503 and closes active playback when USDC session disconnects', async () => {
  f.fetch.mockResolvedValueOnce(Response.json({ error: 'Upstream unavailable' }, { status: 503 }));
  await store.setPlaying(true); await settle();
  expect(store.getState().isPlaying).toBe(false);
  expect(audio.pause).toHaveBeenCalled();

  vi.mocked(audio.pause).mockClear();
  f.billing.token = 'usdc-session'; f.funded = true;
  await store.setPlaying(true); await settle(); advance(2.003);
  expect(await store.closeSessionPlayback('usdc-session')).toBe(true);
  expect(store.getState().isPlaying).toBe(false);
  expect(audio.pause).toHaveBeenCalled();
  f.billing.token = null; f.funded = false;
  expect(await store.setPlaying(true)).toBe(false);
});

it('does not stop a newer payment session while an old session is being drained', async () => {
  f.billing.token = 'old-session';
  await store.setPlaying(true); await settle(); advance(2.003);
  store.setActiveSong({ ...song, id: 'song-b' }); await settle();
  f.billing.token = 'key-b';
  await store.setPlaying(true); await settle();
  vi.mocked(audio.pause).mockClear();
  expect(await store.closeSessionPlayback('old-session')).toBe(true);
  expect(store.getState().isPlaying).toBe(true);
  expect(audio.pause).not.toHaveBeenCalled();
});

it('allows creator playback after a USDC session disconnects', async () => {
  f.billing.token = 'creator-session';
  store.setUserAddress(song.creator); await store.setPlaying(true);
  f.billing.token = null; f.funded = false;
  expect(await store.closeSessionPlayback('creator-session')).toBe(true);
  expect(store.getState().isPlaying).toBe(true);
  await store.setPlaying(false);
  expect(await store.setPlaying(true)).toBe(true);
  expect(requests()).toHaveLength(0);
});

const previewSong = {
  ...song,
  id: 'song-prev-a',
  title: 'Preview A',
  duration: 180,
  snippet: {
    url: 'https://cdn.test/snippets/a.mp3',
    start: 60,
    end: 78,
    duration: 18,
    peaks: [0.4, 0.8],
    source: 'hash-a',
  },
};

const previewSongB = {
  ...song,
  id: 'song-prev-b',
  title: 'Preview B',
  duration: 210,
  snippet: {
    url: 'https://cdn.test/snippets/b.mp3',
    start: 40,
    end: 58,
    duration: 18,
    peaks: [0.5, 0.7],
    source: 'hash-b',
  },
};

it('plays 18s preview without billing or mutating activeSong.duration for logged-off users', async () => {
  store.clearUserWorkspace();
  f.billing.token = null;
  f.funded = false;
  store.setActiveSong(previewSong, [previewSong], null, 'song:song-prev-a', false, {
    domain: 'song',
    id: 'song:song-prev-a',
    label: 'creator',
    isPrivate: false,
  });

  expect(await store.setPlaying(true)).toBe(true);
  expect(audio.load).toHaveBeenCalledWith(previewSong.snippet.url, false);
  expect(store.getState().isPreview).toBe(true);
  expect(store.getState().previewWindow).toMatchObject({ url: previewSong.snippet.url, start: 60, end: 78, duration: 18 });
  expect(store.getState().duration).toBe(18);

  f.duration(18.024);
  expect(store.getState().duration).toBe(18.024);
  expect(store.getState().activeSong?.duration).toBe(180);

  advance(12);
  await settle();
  expect(f.fetch.mock.calls.filter((c) => /\/(stream|checkpoint|play)/.test(String(c[0])))).toHaveLength(0);
  expect(openGate).not.toHaveBeenCalled();
});

it('auto-advances across multi-track market previews and opens snippet prompt at single-song end', async () => {
  store.clearUserWorkspace();
  store.setRepeatMode('off');
  f.billing.token = null;
  f.funded = false;

  // Multi-track Market browsing auto-advances to next track's preview
  store.setActiveSong(previewSong, [previewSong, previewSongB], null, 'market:feed', false, {
    domain: 'market',
    id: 'market:feed',
    label: 'Market',
    isPrivate: false,
  });
  expect(await store.setPlaying(true)).toBe(true);
  advance(15);
  expect(audio.preloadNext).toHaveBeenCalledWith(previewSongB.snippet.url);
  f.end();
  await settle();
  expect(store.getState().activeSong?.id).toBe(previewSongB.id);
  expect(store.getState().isPreview).toBe(true);
  expect(store.getState().previewPrompt).toBeNull();
  expect(audio.load).toHaveBeenCalledWith(previewSongB.snippet.url, false);

  // Single-song stage pauses and opens snippet-like preview prompt at 0:18
  store.setActiveSong(previewSong, [previewSong, previewSongB], null, 'song:song-prev-a', false, {
    domain: 'song',
    id: 'song:song-prev-a',
    label: 'creator',
    isPrivate: false,
  });
  expect(await store.setPlaying(true)).toBe(true);
  f.end();
  await settle();
  expect(store.getState().isPlaying).toBe(false);
  expect(store.getState().playhead).toBe(0);
  expect(store.getState().previewPrompt).toEqual({ song: previewSong, ended: true });

  // Replay restarts preview cleanly
  expect(await store.replayPreview()).toBe(true);
  expect(store.getState().isPlaying).toBe(true);
  expect(store.getState().previewPrompt).toBeNull();
});

it('upgrades seamlessly from active preview to full playback after gate unlocks', async () => {
  store.clearUserWorkspace();
  f.billing.token = null;
  f.funded = false;
  store.setActiveSong(previewSong, [previewSong], null, 'song:song-prev-a', false, {
    domain: 'song',
    id: 'song:song-prev-a',
    label: 'creator',
    isPrivate: false,
  });
  expect(await store.setPlaying(true)).toBe(true);
  advance(7.5);
  store.openPreviewPrompt(false);
  expect(store.getState().previewPrompt).toEqual({ song: previewSong, ended: false });

  vi.mocked(openGate).mockImplementationOnce(async () => {
    f.billing.token = 'key-unlocked';
    f.funded = true;
    return true;
  });

  expect(await store.unlockFullTrack()).toBe(true);
  await settle();
  expect(store.getState().isPreview).toBe(false);
  expect(store.getState().previewWindow).toBeNull();
  expect(store.getState().previewPrompt).toBeNull();
  expect(store.getState().duration).toBe(180);
  expect(store.getState().playhead).toBe(67.5);
  expect(audio.load).toHaveBeenLastCalledWith(previewSong.url, false);
});

it('plays free public songs in full and blocks private drafts from preview mode', async () => {
  store.clearUserWorkspace();
  f.billing.token = null;
  f.funded = false;

  const freeSong = { ...previewSong, id: 'song-free', stream_price: 0 };
  store.setActiveSong(freeSong);
  expect(await store.setPlaying(true)).toBe(true);
  expect(store.getState().isPreview).toBe(false);
  expect(audio.load).toHaveBeenLastCalledWith(freeSong.url, false);
  expect(requests()).toHaveLength(0);

  const privateDraft = { ...previewSong, id: 'song-draft', public: false, stream_price: null, license_price: null, licenses: null };
  store.setActiveSong(privateDraft);
  expect(await store.setPlaying(true)).toBe(false);
  expect(store.getState().isPreview).toBe(false);
  expect(openGate).toHaveBeenCalled();

  const nullPricePublic = { ...previewSong, id: 'song-null-price', public: true, stream_price: null };
  store.setActiveSong(nullPricePublic);
  expect(await store.setPlaying(true)).toBe(true);
  expect(store.getState().isPreview).toBe(true);
});

it('navigates backwards cleanly across multi-track previews without corrupting history', async () => {
  store.clearUserWorkspace();
  store.setRepeatMode('off');
  f.billing.token = null;
  f.funded = false;

  const previewSongC = {
    ...previewSongB,
    id: 'song-prev-c',
    title: 'Preview C',
    url: 'https://cdn.example/c.mp3',
    snippet: {
      ...previewSongB.snippet,
      url: 'https://cdn.example/snippets/song-prev-c.mp3',
      start: 20,
      end: 38,
      source: 'hash-c',
    },
  };

  store.setActiveSong(previewSong, [previewSong, previewSongB, previewSongC], null, 'song:song-prev-a', false, {
    domain: 'song',
    id: 'song:song-prev-a',
    label: 'creator',
    isPrivate: false,
  });

  expect(await store.setPlaying(true)).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSong.id);

  // Advance A -> B -> C
  expect(await store.playNextTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSongB.id);
  advance(6);
  expect(await store.playNextTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSongC.id);
  advance(6);

  // Back from C after 6s in preview returns straight to B, then back from B after 6s returns straight to A
  expect(await store.playPreviousTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSongB.id);
  advance(6);
  expect(await store.playPreviousTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSong.id);

  // Back on A with no earlier track restarts A instead of bouncing forward to B
  advance(5);
  expect(await store.playPreviousTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSong.id);
  expect(store.getState().playhead).toBe(0);

  // Forward again returns B -> C
  expect(await store.playNextTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSongB.id);
  expect(await store.playNextTrack()).toBe(true);
  expect(store.getState().activeSong?.id).toBe(previewSongC.id);
});

it('does not stop a unified credits stream when a crypto session disconnects', async () => {
  f.billing = { source: 'credits', token: null, account: 'listener-a', network: '', walletToken: 'wallet-a' };
  await store.setPlaying(true); await settle(); advance(2.003);
  vi.mocked(audio.pause).mockClear();
  expect(await store.closeSessionPlayback('key-a')).toBe(true);
  expect(store.getState().isPlaying).toBe(true);
  expect(audio.pause).not.toHaveBeenCalled();
});

it('replays persisted audible usage after reload without charging elapsed offline time', async () => {
  await store.setPlaying(true); await settle(); advance(2.003);
  f.fetch.mockRejectedValue(Error('Offline')); store.setActiveSong(null); await settle();
  vi.setSystemTime(Date.now() + 120000);
  f.fetch.mockImplementation(async (path: string, init: any) => path.endsWith('/checkpoint') ? receipt(JSON.parse(init.body)) : Response.json({ paymentIntentId: 'intent-a' }));
  f.fetch.mockClear(); vi.resetModules(); await import('@/lib/store'); await settle();
  expect(requests().map(body)).toEqual([expect.objectContaining({ listenedSeconds: 2.003, terminal: true })]);
  expect(requests()[0][1].key).toBe('key-a');
  expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(k => k?.startsWith('stream:'))).toHaveLength(0);
});
