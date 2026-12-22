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

});
