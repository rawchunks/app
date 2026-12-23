// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stripeMock = vi.hoisted(() => ({
  loadStripe: vi.fn(),
}));

const addrMock = vi.hoisted(() => ({
  userAddress: '0xe396121f1dfca456d816a132bd7639689f920794' as string | null,
  readAddress: '0xe396121f1dfca456d816a132bd7639689f920794' as string | null,
  evmAddress: '0xe396121f1dfca456d816a132bd7639689f920794' as string | null,
  svmAddress: 'J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz' as string | null,
  accountId: '0xe396121f1dfca456d816a132bd7639689f920794' as string | null,
  paymentNetwork: 'eip155:84532',
  isReconnecting: false,
  evmSignerAddress: null as string | null,
  activate: vi.fn(),
  captureSolanaOperation: vi.fn(),
  assertCurrent: vi.fn(),
}));

vi.mock('@stripe/stripe-js', () => ({
  loadStripe: (...args: unknown[]) => stripeMock.loadStripe(...args),
}));

vi.mock('@/hooks/use-address', () => ({
  useSelectedUserAddress: () => addrMock,
}));

vi.mock('thirdweb/react', () => ({
  useActiveAccount: () => undefined,
  useActiveWallet: () => undefined,
  useAdminWallet: () => undefined,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const origFetch = globalThis.fetch;

beforeEach(() => {
  vi.stubEnv('VITE_API_URL', 'https://api.rawchunks.space');
  vi.stubEnv('VITE_COMPOSE_API_URL', 'https://api.compose.market');
  localStorage.clear();
  stripeMock.loadStripe.mockReset();
  addrMock.userAddress = '0xe396121f1dfca456d816a132bd7639689f920794';
  addrMock.readAddress = '0xe396121f1dfca456d816a132bd7639689f920794';
  addrMock.evmAddress = '0xe396121f1dfca456d816a132bd7639689f920794';
  addrMock.svmAddress = 'J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz';
  addrMock.accountId = '0xe396121f1dfca456d816a132bd7639689f920794';
});

afterEach(() => {
  cleanup();
  globalThis.fetch = origFetch;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

describe('HTML preconnects & Vercel CSP/Permissions-Policy', () => {
  it('configures checkout preconnects, payment Permissions-Policy, and zero Connect JS or crypto-onramp origins', () => {
    const appRoot = path.resolve(__dirname, '../..');
    const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
    expect(html).toContain('https://js.stripe.com');
    expect(html).toContain('https://api.stripe.com');
    expect(html).toContain('https://m.stripe.network');
    expect(html).toContain('https://api.rawchunks.space');
    expect(html).not.toContain('crypto-onramp');
    expect(html).not.toContain('connect-js.stripe.com');

    const vercelRaw = fs.readFileSync(path.join(appRoot, 'vercel.json'), 'utf8');
    const vercel = JSON.parse(vercelRaw);
    const rootHeaders = vercel.headers.find((h: { source: string }) => h.source === '/(.*)')?.headers ?? [];
    const permPolicy = rootHeaders.find((h: { key: string }) => h.key === 'Permissions-Policy')?.value ?? '';
    const csp = rootHeaders.find((h: { key: string }) => h.key === 'Content-Security-Policy')?.value ?? '';

    expect(permPolicy).toBe('payment=(self "https://js.stripe.com" "https://checkout.stripe.com")');
    expect(csp).toContain('https://js.stripe.com');
    expect(csp).toContain('https://pay.google.com');
    expect(csp).toContain('https://checkout.stripe.com');
    expect(csp).toContain('https://api.stripe.com');
    expect(csp).not.toContain('connect-js.stripe.com');
  });
});

describe('Unified Credits parsing, summation, and burn precedence', () => {
  it('parses 3-source Neon credits with canRedeem flags and sums Neon + active Compose credit into one unified balance', async () => {
    const {
      parseCreditBalance,
      sumUnifiedCreditsAtomics,
      getRoyaltiesAvailableAtomics,
      sanitizePaymentError,
    } = await import('@/lib/credits');

    const parsed = parseCreditBalance({
      availableAtomics: '0',
      allocatedAtomics: '0',
      reservedAtomics: '0',
      spentAtomics: '0',
      suspendedAtomics: '0',
      totalAvailableAtomics: '45000000',
      sources: {
        promo: { availableAtomics: '8333', reservedAtomics: '0', spentAtomics: '991667', suspendedAtomics: '0', canRedeem: true as any },
        card: { availableAtomics: '25000000', reservedAtomics: '0', spentAtomics: '0', suspendedAtomics: '0', canRedeem: true as any },
        royalties: { availableAtomics: '15000000', reservedAtomics: '0', spentAtomics: '0', suspendedAtomics: '0', canRedeem: false as any },
      },
      packs: [{ id: 'usd-10', amountAtomics: '10000000', usd: '10' }],
      environment: 'sandbox',
    });

    // Strict canRedeem invariants: promo=false, card=false, royalties=true
    expect(parsed.sources.promo.canRedeem).toBe(false);
    expect(parsed.sources.card.canRedeem).toBe(false);
    expect(parsed.sources.royalties.canRedeem).toBe(true);
    expect(parsed.totalAvailableAtomics).toBe('40008333');
    expect(parsed.availableAtomics).toBe('40008333');
    expect(getRoyaltiesAvailableAtomics(parsed)).toBe('15000000');

    // Sums all 3 Neon credit buckets into ONE unified Credits balance
    expect(sumUnifiedCreditsAtomics(parsed)).toBe('40008333');

    // Sanitizes all vendor names
    for (const vendor of ['Stripe', 'Neon', 'Thirdweb', 'Valkey', 'compose.market']) {
      expect(sanitizePaymentError(new Error(`${vendor} API timed out`), 'Safe fallback')).toBe('Safe fallback');
    }
    expect(sanitizePaymentError(new Error('Card declined by your bank'), 'Safe fallback')).toBe(
      'Card declined by your bank',
    );
  });

  it('prioritizes 1. Session (x402) -> 2. Unified Credits (promo -> card -> royalties) -> 3. 402 only if all insufficient', async () => {
    const { compose } = await import('@/lib/api/compose');
    const apiMod = await import('@/lib/api/client');
    const user = '0xe396121f1dfca456d816a132bd7639689f920794';
    compose.wallets.attach({ address: user, network: 'eip155:84532' });
    compose.keys.use('x402-session-jwt');

    const attempts: Array<{ creditSource: string | null; auth: string | null; network: string | null }> = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      attempts.push({
        creditSource: h.get('x-credit-source'),
        auth: h.get('authorization'),
        network: h.get('x-network-id'),
      });
      if (h.get('x-credit-source') === 'credits') {
        return jsonResponse({ ok: true }, 200, { 'x-credit-hold-id': 'crd:hold-unified' });
      }
      return jsonResponse({ error: 'Insufficient' }, 402);
    }) as unknown as typeof fetch;

    // Default priority with active Session + Credits: 1. Session (x402) -> 2. Credits (single atomic call, no x-network-id)
    apiMod.setCreditRequestContext({
      userAddress: user,
      authToken: 'wallet-tok',
      creditsAvailableAtomics: '4000300',
      sessionActive: true,
      sessionAvailableAtomics: '5000000',
    });

    const res = await apiMod.api.fetch('/api/generation/generate', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(attempts).toEqual([
      { creditSource: null, auth: 'Bearer x402-session-jwt', network: 'eip155:84532' },
      { creditSource: 'credits', auth: null, network: null },
    ]);

    // Streaming billing order matches strict Session -> Credits priority
    const streamPlan = apiMod.captureStreamBilling(user);
    expect(streamPlan.map((s) => s.source)).toEqual(['session', 'credits']);
    expect(apiMod.streamOptions(streamPlan[1]).key).toBeNull();
    expect(apiMod.streamOptions(streamPlan[1]).headers['x-credit-source']).toBe('credits');
    expect(apiMod.streamOptions(streamPlan[1]).headers['x-network-id']).toBeUndefined();

    // When preferredRail === 'credits': sends ONE unified x-credit-source: credits (omitting x-network-id)
    attempts.length = 0;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      attempts.push({
        creditSource: h.get('x-credit-source'),
        auth: h.get('authorization'),
        network: h.get('x-network-id'),
      });
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    apiMod.setCreditRequestContext({
      userAddress: user,
      authToken: 'wallet-tok',
      preferredRail: 'credits',
      creditsAvailableAtomics: '4000300',
      sessionActive: true,
      sessionAvailableAtomics: '5000000',
    });
    await apiMod.api.fetch('/api/generation/generate', { method: 'POST' });
    expect(attempts).toEqual([{ creditSource: 'credits', auth: null, network: null }]);
    expect(apiMod.captureStreamBilling(user).map((s) => s.source)).toEqual(['credits', 'session']);
    expect(apiMod.hasStreamBudget()).toBe(true);

    // When preferredRail === 'session': x402 session stays strictly priority #1 untouched!
    attempts.length = 0;
    apiMod.setCreditRequestContext({
      userAddress: user,
      authToken: 'wallet-tok',
      preferredRail: 'session',
      creditsAvailableAtomics: '7000000',
      sessionActive: true,
      sessionAvailableAtomics: '5000000',
    });
    await apiMod.api.fetch('/api/generation/generate', { method: 'POST' });
    expect(attempts).toEqual([{ creditSource: null, auth: 'Bearer x402-session-jwt', network: 'eip155:84532' }]);
    expect(apiMod.captureStreamBilling(user).map((s) => s.source)).toEqual(['session', 'credits']);
  });
});

describe('OAuth helpers & v2 Checkout API client', () => {
  it('extracts stored OAuth email and legal name cleanly from localStorage["oauth-profiles"]', async () => {
    const { getStoredOAuthEmail, getStoredOAuthName } = await import('@/lib/oauth');
    expect(getStoredOAuthEmail()).toBeNull();
    expect(getStoredOAuthName()).toBeNull();

    localStorage.setItem(
      'oauth-profiles',
      JSON.stringify({
        x: { platform: 'x', providerId: 'x', providerUserId: '1', handle: '@jelly', url: '', email: null, name: 'X Alias' },
        google: {
          platform: 'google',
          providerId: 'google',
          providerUserId: '2',
          handle: 'jelly',
          url: '',
          email: 'jelly@rawchunks.space',
          name: 'Marco Rossi',
        },
      }),
    );
    expect(getStoredOAuthEmail()).toBe('jelly@rawchunks.space');
    expect(getStoredOAuthName()).toBe('Marco Rossi');

    // Ignores email-like names
    localStorage.setItem(
      'oauth-profiles',
      JSON.stringify({
        google: {
          platform: 'google',
          providerId: 'google',
          providerUserId: '2',
          handle: 'jelly',
          url: '',
          email: 'jelly@rawchunks.space',
          name: 'jelly@rawchunks.space',
        },
      }),
    );
    expect(getStoredOAuthName()).toBeNull();
  });

  it('maps actionable decline codes without leaking vendor names', async () => {
    const { formatActionablePaymentError } = await import('@/lib/checkout');

    expect(formatActionablePaymentError({ code: 'incorrect_cvc' })).toContain('security code (CVC)');
    expect(formatActionablePaymentError({ decline_code: 'expired_card' })).toContain('expired');
    expect(formatActionablePaymentError({ error: { decline_code: 'insufficient_funds' } })).toContain(
      'Insufficient funds',
    );
    expect(formatActionablePaymentError({ code: 'authentication_required' })).toContain('3D Secure');
    expect(formatActionablePaymentError({ code: 'card_declined' })).toContain('bank declined');

    for (const vendor of ['Stripe', 'Neon', 'Thirdweb', 'Valkey', 'compose.market']) {
      const msg = formatActionablePaymentError(new Error(`${vendor} gateway failed`), 'Safe fallback');
      expect(msg).toBe('Safe fallback');
      expect(msg.toLowerCase()).not.toContain(vendor.toLowerCase());
    }
  });

  it('fetches v2 checkout config with eurUnitCents/pricing, caches Stripe singleton, and caches warm topup sessions per owner+currency', async () => {
    const checkout = await import('@/lib/checkout');
    const apiMod = await import('@/lib/api/client');
    checkout.resetCheckoutCache();

    localStorage.setItem(
      'oauth-profiles',
      JSON.stringify({
        google: { platform: 'google', providerId: 'google', providerUserId: '2', handle: 'jelly', url: '', email: 'jelly@rawchunks.space' },
      }),
    );

    apiMod.setCreditRequestContext({
      userAddress: '0xe396121f1dfca456d816a132bd7639689f920794',
      authToken: 'secret-wallet-token',
      preferredRail: 'credits',
    });

    let configCalls = 0;
    let sessionCreateCalls = 0;
    const capturedBodies: unknown[] = [];
    let configHeaders: Headers | null = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/checkout/config')) {
        configCalls += 1;
        configHeaders = new Headers(init?.headers);
        return jsonResponse({
          enabled: true,
          mode: 'sandbox',
          publishableKey: 'pk_test_123',
          detectedCurrency: 'eur',
          eurUnitCents: 94,
          pricing: {
            generationMasterCents: 10,
            generationFastCents: 5,
            editCents: 2,
          },
          packs: [
            { id: 'usd-10', amountAtomics: '10000000', usd: '10.00', amountCents: 1000, eurCents: 940, popular: false },
            { id: 'usd-25', amountAtomics: '25000000', usd: '25.00', amountCents: 2500, eurCents: 2350, popular: true },
          ],
        });
      }
      if (url.endsWith('/api/checkout/sessions') && init?.method === 'POST') {
        sessionCreateCalls += 1;
        const body = JSON.parse(String(init.body || '{}'));
        capturedBodies.push(body);
        return jsonResponse({
          id: `cs_${sessionCreateCalls}`,
          checkoutUrl: `https://checkout.stripe.com/c/pay/cs_${sessionCreateCalls}`,
          status: 'open',
          purpose: body.purpose,
          currency: body.currency ?? 'eur',
          unitAmountCents: (body.currency ?? 'eur') === 'eur' ? 94 : 100,
          packId: body.packId,
        });
      }
      if (url.includes('/api/checkout/sessions/cs_1')) {
        return jsonResponse({
          id: 'cs_1',
          status: 'fulfilled',
          fulfilled: true,
          creditedAtomics: '25000000',
        });
      }
      return jsonResponse({ error: 'Stripe internal error' }, 500);
    }) as unknown as typeof fetch;

    // 1. Public config with zero auth headers + cached + v2 currency/pricing fields
    const [cfg1, cfg2] = await Promise.all([checkout.getCheckoutConfig(), checkout.getCheckoutConfig()]);
    expect(cfg1.publishableKey).toBe('pk_test_123');
    expect(cfg1.detectedCurrency).toBe('eur');
    expect(cfg1.eurUnitCents).toBe(94);
    expect(cfg1.pricing).toEqual({ generationMasterCents: 10, generationFastCents: 5, editCents: 2 });
    expect(cfg1.packs[1].eurCents).toBe(2350);
    expect(cfg1.packs[1].popular).toBe(true);
    expect(cfg2).toEqual(cfg1);
    expect(configCalls).toBe(1);
    expect(configHeaders?.get('x-wallet-auth-token')).toBeNull();
    expect(configHeaders?.get('authorization')).toBeNull();

    // 2. Stripe singleton resets on load error so retry succeeds
    stripeMock.loadStripe.mockRejectedValueOnce(new Error('Stripe script failed'));
    await expect(checkout.getStripePromise()).rejects.toThrow('Card checkout failed to initialize. Please try again.');

    const fakeStripe = { elements: vi.fn() };
    stripeMock.loadStripe.mockResolvedValueOnce(fakeStripe);
    const s1 = await checkout.getStripePromise();
    const s2 = await checkout.getStripePromise();
    expect(s1).toBe(fakeStripe);
    expect(s2).toBe(fakeStripe);
    expect(stripeMock.loadStripe).toHaveBeenCalledTimes(2);

    // 3. Single-flight dedup + 14-min TTL cache scoped per owner:currency
    const upperOwner = '0xE396121F1DFCA456D816A132BD7639689F920794';
    const lowerOwner = upperOwner.toLowerCase();
    const [warmed, acquired] = await Promise.all([
      checkout.warmTopupSession(upperOwner, 'usd-25'),
      checkout.getOrCreateTopupSession(lowerOwner, 'usd-25'),
    ]);
    expect(warmed?.id).toBe('cs_1');
    expect(warmed?.checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_1');
    expect(acquired.id).toBe('cs_1');
    expect(acquired.currency).toBe('eur');
    expect(sessionCreateCalls).toBe(1);
    const browserCurrency = checkout.detectBrowserCurrency();
    expect(capturedBodies[0]).toEqual({
      purpose: 'topup',
      packId: 'usd-25',
      ...(browserCurrency ? { currency: browserCurrency } : {}),
      reuse: true,
      email: 'jelly@rawchunks.space',
    });

    // Cached hit for auto AND resolved eur currency on the same pack (usd-25)
    const cachedAuto = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-25');
    const cachedEur = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-25', { currency: 'eur' });
    expect(cachedAuto.id).toBe('cs_1');
    expect(cachedEur.id).toBe('cs_1');
    expect(sessionCreateCalls).toBe(1);

    // Switching pack to usd-10 uses isolated cache key `${normOwner}:usd-10:eur`
    const pack10Session = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-10', { currency: 'eur' });
    expect(pack10Session.id).toBe('cs_2');
    expect(pack10Session.packId).toBe('usd-10');
    expect(sessionCreateCalls).toBe(2);

    // Switching currency to USD uses isolated cache key `${normOwner}:usd-25:usd`
    const usdSession = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-25', { currency: 'usd' });
    expect(usdSession.id).toBe('cs_3');
    expect(usdSession.currency).toBe('usd');
    expect(sessionCreateCalls).toBe(3);
    expect(capturedBodies[2]).toEqual({
      purpose: 'topup',
      packId: 'usd-25',
      currency: 'usd',
      reuse: true,
      email: 'jelly@rawchunks.space',
    });

    // Invalidating warm session clears ALL pack & currency caches for that owner
    checkout.invalidateWarmTopupSession(lowerOwner);
    const fresh = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-10', { currency: 'eur' });
    expect(fresh.id).toBe('cs_4');
    expect(sessionCreateCalls).toBe(4);

    // Different owner has isolated cache
    const otherOwner = '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e';
    const other = await checkout.getOrCreateTopupSession(otherOwner, 'usd-25');
    expect(other.id).toBe('cs_5');
    expect(sessionCreateCalls).toBe(5);

    // 14-minute TTL expiry triggers refresh
    vi.useFakeTimers();
    vi.advanceTimersByTime(14 * 60_000 + 1_000);
    const expired = await checkout.getOrCreateTopupSession(lowerOwner, 'usd-25');
    expect(expired.id).toBe('cs_6');
    vi.useRealTimers();

    // Status fetch & error sanitization
    const status = await checkout.getCheckoutSessionStatus('cs_1');
    expect(status.fulfilled).toBe(true);
    expect(status.creditedAtomics).toBe('25000000');

    await expect(checkout.getCheckoutSessionStatus('cs_fail')).rejects.toThrow(
      'Could not verify payment status. Please try again.',
    );
  });
});

describe('In-Page Creators Tier Payouts API client, IBAN Mod-97 & usePayouts hook', () => {
  it('validates ISO-13616 Mod-97 IBANs, formats spacing, and detects country accurately', async () => {
    const { validateIbanMod97, formatIbanDisplay, detectInitialCountry } = await import(
      '@/components/dashboard/creator'
    );

    expect(validateIbanMod97('IT60 X054 2811 1010 0000 0123 456')).toBe(true);
    expect(validateIbanMod97('DE89 3704 0044 0532 0130 00')).toBe(true);
    expect(validateIbanMod97('IT60 X054 2811 1010 0000 0123 457')).toBe(false);
    expect(validateIbanMod97('IT60')).toBe(false);
    expect(formatIbanDisplay('it60x0542811101000000123456')).toBe(
      'IT60 X054 2811 1010 0000 0123 456',
    );

    expect(detectInitialCountry(['IT', 'US', 'DE'], 'DE', 'IT')).toBe('DE');
    expect(detectInitialCountry(['IT', 'US', 'DE'], null, 'IT')).toBe('IT');
  });

  it('supports status, bank-session, IBAN lookup, onboard, method update, document upload, withdraw, and vendor sanitization', async () => {
    const payouts = await import('@/lib/payouts');
    const calls: Array<{ url: string; method: string; body?: unknown; idem?: string | null }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body, idem: headers.get('x-idempotency-key') });

      if (url.includes('/api/payouts/status')) {
        return jsonResponse({
          status: 'unstarted',
          isCreator: false,
          country: null,
          detectedCountry: 'IT',
          detectedEmail: 'jelly@rawchunks.space',
          currentlyDue: [],
          payoutMethod: null,
          royaltiesAvailableAtomics: '15000000',
          minPayoutAtomics: '10000000',
          supportedCountries: ['IT', 'US', 'CA'],
          debitCardCountries: ['IT', 'US', 'CA'],
          financialConnectionsCountries: ['US', 'CA'],
          payouts: [],
        });
      }
      if (url.endsWith('/api/payouts/bank-session')) {
        return jsonResponse({ clientSecret: 'fcsess_client_secret_123', sessionId: 'fcsess_123' });
      }
      if (url.includes('/api/payouts/iban/')) {
        return jsonResponse({
          valid: true,
          country: 'IT',
          currency: 'eur',
          bankName: 'INTESA SANPAOLO S.P.A.',
          bic: 'BCITITMM',
        });
      }
      if (url.endsWith('/api/payouts/onboard')) {
        return jsonResponse({
          ok: true,
          status: 'active',
          isCreator: true,
          country: body.country,
          detectedCountry: 'IT',
          detectedEmail: body.email,
          currentlyDue: [],
          payoutMethod: { type: 'bank_account', label: 'BANK', last4: '3456', currency: 'eur' },
          royaltiesAvailableAtomics: '15000000',
          minPayoutAtomics: '10000000',
          supportedCountries: ['IT', 'US', 'CA'],
          debitCardCountries: ['IT', 'US', 'CA'],
          financialConnectionsCountries: ['US', 'CA'],
          payouts: [],
        });
      }
      if (url.endsWith('/api/payouts/method')) {
        return jsonResponse({
          ok: true,
          status: 'active',
          currentlyDue: [],
          payoutMethod: { type: 'card', label: 'Visa Debit •••• 4242', last4: '4242', currency: 'eur' },
        });
      }
      if (url.endsWith('/api/payouts/document')) {
        return jsonResponse({ ok: true, status: 'active', currentlyDue: [] });
      }
      if (url.endsWith('/api/payouts/withdraw')) {
        return jsonResponse({
          ok: true,
          payout: { id: 'po_1', amountAtomics: body.amountAtomics, status: 'paid', createdAt: '2026-12-23T00:00:00Z' },
        });
      }
      return jsonResponse({ error: 'Stripe account error' }, 500);
    }) as unknown as typeof fetch;

    const status = await payouts.getPayoutStatus(true);
    expect(status.status).toBe('unstarted');
    expect(status.currentlyDue).toEqual([]);
    expect(status.debitCardCountries).toEqual(['IT', 'US', 'CA']);
    expect(status.financialConnectionsCountries).toEqual(['US', 'CA']);
    expect(calls[0].url).toContain('/api/payouts/status?fresh=1');

    const fc = await payouts.createBankSession({ country: 'US', email: 'jelly@rawchunks.space' });
    expect(fc).toEqual({ clientSecret: 'fcsess_client_secret_123', sessionId: 'fcsess_123' });

    const iban = await payouts.lookupIban('IT60 X054 2811 1010 0000 0123 456');
    expect(iban).toEqual({
      valid: true,
      country: 'IT',
      currency: 'eur',
      bankName: 'INTESA SANPAOLO S.P.A.',
      bic: 'BCITITMM',
    });

    const onboarded = await payouts.onboardCreator({
      email: 'jelly@rawchunks.space',
      firstName: 'Marco',
      lastName: 'Rossi',
      dob: { day: 15, month: 1, year: 1990 },
      country: 'IT',
      address: { line1: 'Via Roma 1', city: 'Milano', postalCode: '20121', country: 'IT' },
      externalAccountToken: 'btok_test_1234',
      tosAccepted: true,
    });
    expect(onboarded.ok).toBe(true);
    expect(onboarded.isCreator).toBe(true);

    const swapped = await payouts.updatePayoutMethod('tok_debit_4242');
    expect(swapped.ok).toBe(true);
    expect(swapped.payoutMethod?.last4).toBe('4242');

    const doc = await payouts.uploadCreatorDocument({
      frontBase64: 'YWJj',
      frontMime: 'image/jpeg',
    });
    expect(doc).toEqual({ ok: true, status: 'active', currentlyDue: [] });

    const wd = await payouts.withdrawRoyalties('10000000');
    expect(wd.ok).toBe(true);
    expect(wd.payout.id).toBe('po_1');
    const wdCall = calls.find((c) => c.url.endsWith('/api/payouts/withdraw'));
    expect(wdCall?.body).toEqual({ amountAtomics: '10000000' });
    expect(Boolean(wdCall?.idem)).toBe(true);

    // Vendor error sanitization
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: 'Stripe Connect balance insufficient' }, 400)) as unknown as typeof fetch;
    await expect(payouts.withdrawRoyalties('10000000')).rejects.toThrow(
      'Could not convert royalties. Please try again.',
    );
  });

  it('usePayouts syncs isCreator (both false and true) into profile cache and invalidates queries on onboard & withdraw', async () => {
    const { usePayouts } = await import('@/hooks/use-payouts');
    const { readCachedProfile, writeCachedProfile } = await import('@/lib/storage/catalog');

    // Seed stale true value to prove unstarted status flips profile cache back to false
    writeCachedProfile(addrMock.evmAddress!, { isCreator: true });

    let activeState = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/payouts/status')) {
        return jsonResponse({
          status: activeState ? 'active' : 'unstarted',
          isCreator: activeState,
          country: activeState ? 'IT' : null,
          detectedCountry: 'IT',
          detectedEmail: 'jelly@rawchunks.space',
          currentlyDue: [],
          payoutMethod: activeState ? { type: 'bank_account', label: 'BANK', last4: '6789' } : null,
          royaltiesAvailableAtomics: '15000000',
          minPayoutAtomics: '10000000',
          supportedCountries: ['IT'],
          payouts: [],
        });
      }
      if (url.endsWith('/api/payouts/onboard')) {
        activeState = true;
        return jsonResponse({
          ok: true,
          status: 'active',
          isCreator: true,
          country: 'IT',
          detectedCountry: 'IT',
          detectedEmail: 'jelly@rawchunks.space',
          currentlyDue: [],
          payoutMethod: { type: 'bank_account', label: 'BANK', last4: '6789' },
          royaltiesAvailableAtomics: '15000000',
          minPayoutAtomics: '10000000',
          supportedCountries: ['IT'],
          payouts: [],
        });
      }
      if (url.endsWith('/api/payouts/withdraw')) {
        return jsonResponse({
          ok: true,
          payout: { id: 'po_2', amountAtomics: '10000000', status: 'paid', createdAt: '2026-12-23T00:00:00Z' },
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const { result } = renderHook(() => usePayouts(true), { wrapper });

    await waitFor(() => {
      expect(result.current.data?.status).toBe('unstarted');
    });
    expect(readCachedProfile(addrMock.evmAddress!)?.isCreator).toBe(false);
    expect(readCachedProfile(addrMock.svmAddress!)?.isCreator).toBe(false);

    invalidateSpy.mockClear();
    await act(async () => {
      await result.current.onboard({
        email: 'jelly@rawchunks.space',
        firstName: 'Marco',
        lastName: 'Rossi',
        dob: { day: 15, month: 1, year: 1990 },
        country: 'IT',
        address: { line1: 'Via Roma 1', city: 'Milano', postalCode: '20121', country: 'IT' },
        externalAccountToken: 'btok_test_1234',
        tosAccepted: true,
      });
    });

    expect(readCachedProfile(addrMock.evmAddress!)?.isCreator).toBe(true);
    expect(readCachedProfile(addrMock.svmAddress!)?.isCreator).toBe(true);

    invalidateSpy.mockClear();
    await act(async () => {
      await result.current.withdraw('10000000');
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify((c[0] as any)?.queryKey));
    expect(invalidatedKeys).toContain(JSON.stringify(['payouts']));
    expect(invalidatedKeys).toContain(JSON.stringify(['credits']));
    expect(invalidatedKeys).toContain(JSON.stringify(['profile']));
  });
});

describe('Off-chain licensing & creator profile persistence', () => {
  it('avoids N+1 /license requests on /market and own /profile tracks, and supports buyWithCredits', async () => {
    const { useLicense } = await import('@/hooks/use-license');
    const requestedUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(`${init?.method || 'GET'} ${url}`);
      if (url.endsWith('/license') && init?.method === 'POST') {
        return jsonResponse({ ok: true, licensed: true, license: { id: 'lic_1', songId: 'song-other', source: 'credits' }, remaining: 4 });
      }
      if (url.endsWith('/remix') && init?.method === 'POST') {
        return jsonResponse({ id: 'remix-draft-1', title: 'Other Track (Remix)', creator: addrMock.evmAddress, public: false });
      }
      return jsonResponse({ licensed: false, license: null });
    }) as unknown as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const otherSong = {
      id: 'song-other',
      title: 'Other Track',
      creator: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e',
      public: true,
      licenses: 5,
      license_price: 2.5,
    } as any;

    // 1. Market initial load (readOnMount=false) -> ZERO /license GET requests!
    const marketHook = renderHook(() => useLicense(otherSong, undefined, false, false), { wrapper });
    await act(async () => {});
    expect(requestedUrls.filter((u) => u.includes('/license'))).toHaveLength(0);

    // 2. Profile own song (readOnMount=true, isOwnSong=true) -> ZERO /license GET requests!
    const ownSong = { ...otherSong, id: 'song-own', creator: addrMock.evmAddress! };
    renderHook(() => useLicense(ownSong, undefined, false, true), { wrapper });
    await act(async () => {});
    expect(requestedUrls.filter((u) => u.includes('/license'))).toHaveLength(0);

    // 3. Buying off-chain license with Credits sets hasOffChainLicense=true and ensures remix draft
    await act(async () => {
      const ok = await marketHook.result.current.buyWithCredits();
      expect(ok).toBe(true);
    });
    expect(marketHook.result.current.hasOffChainLicense).toBe(true);
    expect(marketHook.result.current.data?.owned).toBe(true);
    expect(requestedUrls.some((u) => u.includes('POST') && u.endsWith('/api/songs/song-other/license'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('POST') && u.endsWith('/api/songs/song-other/remix'))).toBe(true);
  });

  it('persists and returns isCreator on own and public creator profiles', async () => {
    const { useProfile } = await import('@/hooks/use-profile');
    const { writeCachedProfile, readCachedProfile } = await import('@/lib/storage/catalog');
    const targetAddr = '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e';

    writeCachedProfile(targetAddr, { nickname: 'Creator One', isCreator: true });
    expect(readCachedProfile(targetAddr)?.isCreator).toBe(true);

    // Updating another field preserves isCreator: true
    writeCachedProfile(targetAddr, { bio: 'Electronic producer' });
    expect(readCachedProfile(targetAddr)?.isCreator).toBe(true);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const { result } = renderHook(() => useProfile(targetAddr), { wrapper });
    expect(result.current.isCreator).toBe(true);
    expect(result.current.nickname).toBe('Creator One');
  });
});
