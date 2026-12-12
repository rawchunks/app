// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { store } from '@/lib/store';
import { audio } from '@/lib/audio/deck';
import { api, setCreditRequestContext, hasStreamBudget, captureStreamBilling, streamOptions } from '@/lib/api/client';
import { onCreditBudget, onCreditCharge } from '@/lib/bus';
import { compose } from '@/lib/api/compose';
import { closeGate, GATE_EVENT } from '@/lib/gate';

vi.mock('@/lib/audio/deck', () => ({
  audio: {
    load: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    reset: vi.fn(),
    stopImmediate: vi.fn(),
    preloadNext: vi.fn(),
    position: vi.fn(() => 0),
    setVolume: vi.fn(),
    hasSource: vi.fn(() => false),
    setOnTimeUpdate: vi.fn(),
    setOnDuration: vi.fn(),
    setOnEnd: vi.fn(),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

describe('Streaming Session Gate and Playback', () => {
  const song = {
    id: 'sng-neon-stream',
    title: 'Neon Stream',
    creator: '0xCreatorAddress123',
    url: '/api/songs/sng-neon-stream/stream',
    duration: 180,
    stream_price: 0.03,
    license_price: 1.0,
    tags: ['cyberpunk'],
    licenses: 10,
    public: true,
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    closeGate(false);
    store.setActiveSong(null);
    setCreditRequestContext(null);
  });

  it('does not treat a stale session balance without a token as stream authorization', () => {
    vi.spyOn(compose.keys, 'currentToken').mockReturnValue(null);
    setCreditRequestContext({
      userAddress: 'listener',
      promoAvailableAtomics: '0',
      sessionAvailableAtomics: '1000000',
    });
    expect(hasStreamBudget()).toBe(false);
  });

  it('authorizes streaming from persistent card credits even when no crypto session exists', () => {
    vi.spyOn(compose.keys, 'currentToken').mockReturnValue(null);
    setCreditRequestContext({
      userAddress: '0x2222222222222222222222222222222222222222',
      promoAvailableAtomics: '0',
      creditToken: 'compose-credit-jwt',
      creditAddress: '0x2222222222222222222222222222222222222222',
      creditNetwork: 'eip155:84532',
      creditAvailableAtomics: '18851000',
    });
    expect(hasStreamBudget()).toBe(true);
    const billing = captureStreamBilling('0x2222222222222222222222222222222222222222');
    expect(billing[0]).toMatchObject({
      source: 'credit',
      token: 'compose-credit-jwt',
      network: 'eip155:84532',
    });
  });

  it('parses x-key-budget-* headers on credit streaming checkpoints and Studio ops for real-time balance decrement', async () => {
    vi.spyOn(compose.keys, 'currentToken').mockReturnValue(null);
    const addr = '0x2222222222222222222222222222222222222222';
    setCreditRequestContext({
      userAddress: addr,
      promoAvailableAtomics: '0',
      creditToken: 'compose-credit-jwt',
      creditAddress: addr,
      creditNetwork: 'eip155:84532',
      creditAvailableAtomics: '18851000',
    });

    const budgets: Array<Record<string, unknown>> = [];
    let chargeCount = 0;
    const unsubBudget = onCreditBudget((event) => budgets.push(event as any));
    const unsubCharge = onCreditCharge(() => { chargeCount += 1; });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // 1) Stream checkpoint returning x-key-budget-* (no x-session-budget-*, no x-receipt)
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-key-budget-limit': '20000000',
          'x-key-budget-used': '1152300',
          'x-key-budget-reserved': '0',
          'x-key-budget-remaining': '18847700',
        },
      }),
    );
    const billing = captureStreamBilling(addr)[0];
    await api.fetch('/api/songs/sng-neon-stream/stream/checkpoint', {
      ...streamOptions(billing),
      method: 'POST',
      body: JSON.stringify({ listenedSeconds: 20, terminal: false }),
    });
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toMatchObject({
      limitWei: '20000000',
      usedWei: '1152300',
      lockedWei: '0',
      remainingWei: '18847700',
      userAddress: addr,
      network: 'eip155:84532',
    });

    // 2) Studio POST returning x-key-budget-*
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ taskId: 'job-1' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-key-budget-limit': '20000000',
          'x-key-budget-used': '1182300',
          'x-key-budget-reserved': '0',
          'x-key-budget-remaining': '18817700',
        },
      }),
    );
    await api.fetch('/api/studio/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'synthwave' }),
    });
    expect(budgets).toHaveLength(2);
    expect(budgets[1]).toMatchObject({
      remainingWei: '18817700',
      usedWei: '1182300',
    });

    // 3) Fallback emitCreditCharge when ok billable credit response omits budget headers
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await api.fetch('/api/songs/sng-neon-stream/stream/checkpoint', {
      ...streamOptions(billing),
      method: 'POST',
      body: JSON.stringify({ listenedSeconds: 40, terminal: true }),
    });
    expect(chargeCount).toBe(1);

    unsubBudget();
    unsubCharge();
    fetchSpy.mockRestore();
  });

  it('checks funding before resuming an already loaded song', async () => {
    store.setUserAddress('listener'); store.setActiveSong(song);
    const token = vi.spyOn(compose.keys, 'currentToken').mockReturnValue('session');
    const loaded = vi.spyOn(audio, 'hasSource').mockReturnValue(true);
    vi.spyOn(api, 'fetch').mockResolvedValueOnce(Response.json({ paymentIntentId: 'intent', url: 'https://cdn.test/song.wav' }));
    expect(await store.setPlaying(true)).toBe(true);
    token.mockReturnValue(null);
    const played = vi.mocked(audio.play).mock.calls.length;
    expect(await store.setPlaying(true)).toBe(false);
    expect(vi.mocked(audio.play).mock.calls.length).toBe(played);
    expect(store.getState().isPlaying).toBe(false);
    loaded.mockRestore();
  });

  it('blocks non-creator playback when no session token is present and dispatches open-gate event', async () => {
    let gateOpened = false;
    const listener = () => { gateOpened = true; };
    window.addEventListener(GATE_EVENT, listener);

    // Set non-creator user
    store.setUserAddress('0xListenerNonCreator');
    store.setActiveSong(song);

    // Mock no active token
    vi.spyOn(compose.keys, 'currentToken').mockReturnValue(null);

    const started = await store.setPlaying(true);

    expect(started).toBe(false);
    expect(store.getState().isPlaying).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();
    expect(gateOpened).toBe(true);

    window.removeEventListener(GATE_EVENT, listener);
  });

  it('allows creator to stream their own song without paying session fees', async () => {
    store.setUserAddress(song.creator);
    store.setActiveSong(song);

    vi.spyOn(api, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      id: song.id,
      url: 'https://cdn.rawchunks.io/stream-authorized.wav',
      isCreator: true,
      streamPriceUsd: 0,
    }), { status: 200 }));

    const started = await store.setPlaying(true);

    expect(started).toBe(true);
    expect(store.getState().isPlaying).toBe(true);
    expect(audio.load).toHaveBeenCalledWith('https://cdn.rawchunks.io/stream-authorized.wav', false);
    expect(audio.play).toHaveBeenCalled();
  });

  it('authorizes non-creator playback when active session token is present and plays stream', async () => {
    store.setUserAddress('0xListenerNonCreator');
    store.setActiveSong(song);

    vi.spyOn(compose.keys, 'currentToken').mockReturnValue('compose-valid-session-jwt');

    vi.spyOn(api, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      id: song.id,
      url: 'https://cdn.rawchunks.io/stream-authorized.wav',
      paymentIntentId: 'intent',
      isCreator: false,
      streamPriceUsd: 0.03,
    }), { status: 200 }));

    const started = await store.setPlaying(true);

    expect(started).toBe(true);
    expect(store.getState().isPlaying).toBe(true);
    expect(audio.load).toHaveBeenCalledWith('https://cdn.rawchunks.io/stream-authorized.wav', false);
    expect(audio.play).toHaveBeenCalled();
  });

  it('blocks playback and opens the funding gate when backend returns 402 payment required', async () => {
    let gateOpened = false;
    const listener = () => { gateOpened = true; };
    window.addEventListener(GATE_EVENT, listener);

    store.setUserAddress('0xListenerNonCreator');
    store.setActiveSong(song);

    vi.spyOn(compose.keys, 'currentToken').mockReturnValue('compose-exhausted-session-jwt');

    vi.spyOn(api, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'Budget exhausted',
    }), { status: 402 }));

    const started = await store.setPlaying(true);

    expect(started).toBe(false);
    expect(store.getState().isPlaying).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();
    expect(gateOpened).toBe(true);

    window.removeEventListener(GATE_EVENT, listener);
  });
});
