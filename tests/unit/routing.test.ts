import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
  vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal('window', { dispatchEvent: () => true, addEventListener: () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Credits & Session action-aware routing', () => {
  it('revokes the captured session through the SDK after its active token is cleared', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, headers: new Headers(init.headers) });
      return Response.json({ success: true });
    });
    const { compose } = await import('../../src/lib/api/compose');
    const original = `0x${'a'.repeat(40)}`;
    compose.wallets.attach({ address: original, network: 'eip155:84532' });
    compose.keys.use('captured-key');
    compose.keys.clearToken();
    await compose.fetch('/api/keys/captured-id', {
      method: 'DELETE',
      key: 'captured-key',
      paymentMode: 'key',
      userAddress: original,
      network: 'eip155:84532',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.compose.market/api/keys/captured-id');
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].headers.get('authorization')).toBe('Bearer captured-key');
    expect(calls[0].headers.get('x-network-id')).toBe('eip155:84532');
    expect(calls[0].headers.get('x-session-user-address')).toBe(original);
    expect(compose.keys.currentToken()).toBeNull();
  });

  it('attributes a delayed playback budget response to its captured account on api.rawchunks.space', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((done) => { resolve = done; }));
    const { compose } = await import('../../src/lib/api/compose');
    const apiMod = await import('../../src/lib/api/client');
    const original = `0x${'a'.repeat(40)}`;
    compose.wallets.attach({ address: original, network: 'eip155:84532' });
    compose.keys.use('captured-key');
    const event = vi.fn();
    compose.events.on('budget', event);
    const pending = apiMod.api.fetch(
      '/api/songs/song/stream/checkpoint',
      apiMod.streamOptions({
        source: 'session',
        token: 'captured-key',
        account: original,
        network: 'eip155:84532',
        walletToken: null,
      }),
    );
    compose.wallets.attach({ address: `0x${'b'.repeat(40)}`, network: 'eip155:8453' });
    compose.keys.use('current-key');
    resolve(
      Response.json(
        {},
        {
          headers: {
            'x-session-budget-limit': '50000',
            'x-session-budget-used': '10000',
            'x-session-budget-remaining': '40000',
          },
        },
      ),
    );
    await pending;
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ userAddress: original, network: 'eip155:84532' }));
    expect(compose.keys.currentToken()).toBe('current-key');
  });

  it('keeps captured usdc checkpoint credentials and Authorization header after account and preference change', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({ error: 'Rejected' }, { status: 402 });
    });
    const { compose } = await import('../../src/lib/api/compose');
    const apiMod = await import('../../src/lib/api/client');
    const account = `0x${'a'.repeat(40)}`;
    compose.wallets.attach({ address: account, network: 'eip155:84532' });
    compose.keys.use('captured-key');
    apiMod.setCreditRequestContext({
      userAddress: account,
      authToken: 'captured-wallet',
      preferredSource: 'session',
      promoAvailableAtomics: '0',
      creditAvailableAtomics: '0',
      creditToken: null,
      creditAddress: null,
      creditNetwork: null,
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    const captured = apiMod.captureStreamBilling(account)[0];
    compose.wallets.attach({ address: `0x${'b'.repeat(40)}`, network: 'eip155:8453' });
    compose.keys.use('current-key');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'b'.repeat(40)}`,
      authToken: 'current-wallet',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '0',
      creditToken: null,
      creditAddress: null,
      creditNetwork: null,
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    const result = await apiMod.api.fetch('/api/songs/song/stream/checkpoint', {
      ...apiMod.streamOptions(captured),
      method: 'POST',
      body: JSON.stringify({ paymentIntentId: 'intent', listenedSeconds: 2.003, terminal: true }),
    });
    expect(result.status).toBe(402);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get('x-network-id')).toBe('eip155:84532');
    expect(calls[0].headers.get('x-session-user-address')).toBe(account);
    expect(calls[0].headers.get('x-wallet-auth-token')).toBe('captured-wallet');
    expect(calls[0].headers.get('authorization')).toBe('Bearer captured-key');
    expect(calls[0].headers.get('x-credit-source')).toBeNull();
  });

  it('sends Credits balance requests to Rawchunks with verified wallet credentials', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({});
    });
    const apiMod = await import('../../src/lib/api/client');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'a'.repeat(40)}`,
      authToken: 'wallet-auth',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '0',
      creditToken: null,
      creditAddress: null,
      creditNetwork: null,
      sessionActive: false,
      sessionAvailableAtomics: '0',
    });
    await apiMod.api.fetch('/api/credits/balance');
    expect(calls[0].url).toBe('https://api.rawchunks.space/api/credits/balance');
    expect(calls[0].headers.get('x-wallet-auth-token')).toBe('wallet-auth');
    expect(calls[0].headers.get('authorization')).toBeNull();
  });

  it('never forwards wallet or credit source credentials to Compose Market (/api/session)', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({});
    });
    const { compose } = await import('../../src/lib/api/compose');
    const apiMod = await import('../../src/lib/api/client');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'a'.repeat(40)}`,
      authToken: 'wallet-auth',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '0',
      creditToken: null,
      creditAddress: null,
      creditNetwork: null,
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    await compose.fetch('/api/session', { headers: { 'x-wallet-auth-token': 'wallet-auth', 'x-credit-source': 'promo' } });
    expect(calls[0].url).toBe('https://api.compose.market/api/session');
    expect(calls[0].headers.get('x-wallet-auth-token')).toBeNull();
    expect(calls[0].headers.get('x-credit-source')).toBeNull();
  });

  it('routes studio generation to preferred promo pool without adding a Compose debit', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({});
    });
    const apiMod = await import('../../src/lib/api/client');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'a'.repeat(40)}`,
      authToken: 'wallet-auth',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '0',
      creditToken: null,
      creditAddress: null,
      creditNetwork: null,
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    await apiMod.api.fetch('/api/generation/generate', { method: 'POST' });
    expect(calls[0].headers.get('x-credit-source')).toBe('promo');
    expect(calls[0].headers.get('x-wallet-auth-token')).toBe('wallet-auth');
    expect(calls[0].headers.get('authorization')).toBeNull();
  });

  it('never uses promo credits for streaming (/api/songs/:id/stream), routing directly to credit then session', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({});
    });
    const { compose } = await import('../../src/lib/api/compose');
    const apiMod = await import('../../src/lib/api/client');
    compose.wallets.attach({ address: `0x${'a'.repeat(40)}`, network: 'eip155:84532' });
    compose.keys.use('active-session-key');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'a'.repeat(40)}`,
      authToken: 'wallet-auth',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '5000000',
      creditToken: 'persistent-credit-jwt',
      creditAddress: `0x${'a'.repeat(40)}`,
      creditNetwork: 'eip155:84532',
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    await apiMod.api.fetch('/api/songs/song-123/stream');
    expect(calls[0].headers.get('x-credit-source')).toBeNull();
    expect(calls[0].headers.get('authorization')).toBe('Bearer persistent-credit-jwt');
  });

  it('falls back from promo -> credit -> session when studio endpoints return 402 and syncs x-key-budget headers', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const auth = headers.get('authorization');
      calls.push({ url, source: headers.get('x-credit-source'), auth });
      if (headers.get('x-credit-source') === 'promo') {
        return new Response(JSON.stringify({ error: 'Insufficient promo' }), { status: 402 });
      }
      if (auth === 'Bearer persistent-credit-jwt') {
        return Response.json(
          { ok: true },
          {
            headers: {
              'x-key-budget-limit': '5000000',
              'x-key-budget-used': '100000',
              'x-key-budget-reserved': '0',
              'x-key-budget-remaining': '4900000',
            },
          },
        );
      }
      return Response.json({ ok: true });
    });
    const { compose } = await import('../../src/lib/api/compose');
    const apiMod = await import('../../src/lib/api/client');
    const busMod = await import('../../src/lib/bus');
    const creditEvents: any[] = [];
    const unsub = busMod.onCreditBudget((detail) => creditEvents.push(detail));
    compose.wallets.attach({ address: `0x${'a'.repeat(40)}`, network: 'eip155:84532' });
    compose.keys.use('active-session-key');
    apiMod.setCreditRequestContext({
      userAddress: `0x${'a'.repeat(40)}`,
      authToken: 'wallet-auth',
      preferredSource: 'promo',
      promoAvailableAtomics: '1000000',
      creditAvailableAtomics: '5000000',
      creditToken: 'persistent-credit-jwt',
      creditAddress: `0x${'a'.repeat(40)}`,
      creditNetwork: 'eip155:84532',
      sessionActive: true,
      sessionAvailableAtomics: '1000000',
    });
    const res = await apiMod.api.fetch('/api/generation/generate', { method: 'POST' });
    unsub();
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.source)).toEqual(['promo', null]);
    expect(calls[1].auth).toBe('Bearer persistent-credit-jwt');
    expect(creditEvents).toEqual([
      expect.objectContaining({
        userAddress: `0x${'a'.repeat(40)}`,
        network: 'eip155:84532',
        remainingWei: '4900000',
      }),
    ]);
  });

  it('evicts unadmitted, rejected, and legacy card stream:* entries on restore while draining valid session entries', async () => {
    const storageMap = new Map<string, string>([
      [
        'stream:dead-unadmitted',
        JSON.stringify({
          id: 'dead-unadmitted',
          songId: 'sng-1',
          billing: { source: 'session', token: 'tok', account: `0x${'1'.repeat(40)}`, network: 'eip155:84532', walletToken: null },
          alternatives: [],
          intent: null,
          observedMs: 0,
          acceptedMs: 0,
          durationMs: 180000,
          terminal: true,
          rejected: false,
          exempt: false,
        }),
      ],
      [
        'stream:legacy-card',
        JSON.stringify({
          id: 'legacy-card',
          songId: 'sng-2',
          billing: { source: 'card', token: null, account: `0x${'1'.repeat(40)}`, network: 'eip155:84532', walletToken: 'tok' },
          alternatives: [],
          intent: 'crd:0x1111111111111111:legacy',
          observedMs: 12000,
          acceptedMs: 0,
          durationMs: 180000,
          terminal: false,
          rejected: false,
          exempt: false,
        }),
      ],
      [
        'stream:valid-session',
        JSON.stringify({
          id: 'valid-session',
          songId: 'sng-valid-1',
          billing: { source: 'session', token: 'session-key', account: `0x${'1'.repeat(40)}`, network: 'eip155:84532', walletToken: null },
          alternatives: [],
          intent: 'pi-valid-1',
          observedMs: 12000,
          acceptedMs: 0,
          durationMs: 180000,
          terminal: false,
          rejected: false,
          exempt: false,
        }),
      ],
    ]);
    vi.stubGlobal('localStorage', {
      get length() { return storageMap.size; },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    });
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      return Response.json({
        success: true,
        result: {
          status: 'confirmed',
          acceptedListenedSeconds: 12,
          billedWei: '6000',
          deltaWei: '6000',
        },
      });
    });

    await import('../../src/lib/store');
    await vi.waitFor(() => {
      expect(storageMap.has('stream:valid-session')).toBe(false);
    });

    expect(storageMap.has('stream:dead-unadmitted')).toBe(false);
    expect(storageMap.has('stream:legacy-card')).toBe(false);
    expect(calls.some((u) => u.endsWith('/stream'))).toBe(false);
    expect(calls).toEqual(['https://api.rawchunks.space/api/songs/sng-valid-1/stream/checkpoint']);
  });
});
