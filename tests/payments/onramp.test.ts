// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NetworkId } from '@compose-market/sdk/chains';
import { getBase58Decoder } from '@solana/kit';
import type {
  AuthenticationResult,
  CollectPaymentMethodOnCompletionRequest,
  KycInfo,
} from '@stripe/crypto';

const mock = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  loadCryptoOnrampAndInitialize: vi.fn(),
  composeSupported: vi.fn(),
  composeSvmRelay: vi.fn(),
  buildDirectSvmApproveTx: vi.fn(),
  buildSwigApproveTx: vi.fn(),
  deriveSwigConfigAddress: vi.fn(),
  createRpc: vi.fn(),
  findAta: vi.fn(),
  readAccountData: vi.fn(),
  readMintOwner: vi.fn(),
  account: undefined as any,
  activeWallet: undefined as any,
  adminWallet: undefined as any,
  activate: vi.fn(),
  assertCurrent: vi.fn(),
}));

vi.mock('@/lib/api/client', () => ({
  api: { fetch: mock.apiFetch },
}));

vi.mock('thirdweb/react', () => ({
  useActiveAccount: () => mock.account,
  useActiveWallet: () => mock.activeWallet,
  useAdminWallet: () => mock.adminWallet,
}));

vi.mock('@/hooks/use-address', () => ({
  useSelectedUserAddress: () => ({
    activate: mock.activate,
    assertCurrent: mock.assertCurrent,
  }),
}));

vi.mock('@/lib/chain/registry', () => ({
  isEvmNetwork: (n: string) => n.startsWith('eip155:'),
  isSolanaNetwork: (n: string) => n.startsWith('solana:'),
  evmChainId: (n: string) => Number.parseInt(n.slice(7), 10),
  getChainByNetwork: (n: string) => ({
    network: n,
    name: n === 'eip155:84532' ? 'Base Sepolia' : 'Solana Devnet',
    asset: 'USDC',
    decimals: 6,
    rpcUrl: 'https://rpc.test',
    assetAddress: n.startsWith('solana:')
      ? '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
      : '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  }),
}));

vi.mock('@/lib/api/compose', () => ({
  compose: {
    x402: { facilitator: { supported: mock.composeSupported } },
    svm: { relay: mock.composeSvmRelay },
  },
}));

vi.mock('@/lib/svm/rpc', () => ({
  createRpc: mock.createRpc,
  findAta: mock.findAta,
  readAccountData: mock.readAccountData,
  readMintOwner: mock.readMintOwner,
}));

vi.mock('@/lib/svm/swig', () => ({
  buildDirectSvmApproveTransaction: mock.buildDirectSvmApproveTx,
  buildSwigApproveTransaction: mock.buildSwigApproveTx,
}));

vi.mock('@/lib/svm/account', () => ({
  deriveSwigConfigAddress: mock.deriveSwigConfigAddress,
}));

import {
  buildAppearance,
  buildSvmDepositProofMessage,
  canonicalJson,
  cleanError,
  createCoordinator,
  createLinkIntent,
  ERROR_MESSAGES,
  exchangeLinkTokens,
  Fault,
  fetchOnrampConfig,
  fetchOnrampCustomer,
  fetchOnrampQuote,
  getCardProvider,
  isCoordinatorAuthError,
  markCoordinatorAuthed,
  normalizeCanonicalEcdsaSignature,
  peekLinkIntent,
  peekOnrampConfig,
  peekOnrampCustomer,
  peekOnrampQuote,
  resetOnrampState,
  sanitizeSessionError,
  signEip3009Authorization,
  signSvmDepositAuthorization,
  signWalletOwnershipChallenge,
  stripeNetwork,
  warmOnramp,
  writeSavedOnrampEmail,
  type Config,
  type Coordinator,
  type Credit,
  type Customer,
  type Escrow,
  type Evm,
  type Quote,
  type Session,
} from '@/lib/onramp';
import { Card, computeFeeTotal, maxCardLimitMajor, stepForCustomer } from '@/components/checkout/card';
import { COUNTRIES, initialEuStage, Kyc, type Props as KycProps } from '@/components/checkout/kyc';

const BASE_SEPOLIA: NetworkId = 'eip155:84532';
const SOLANA_DEVNET: NetworkId = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const EVM_WALLET = '0x2222222222222222222222222222222222222222' as `0x${string}`;
const EVM_FACILITATOR = '0x4444444444444444444444444444444444444444' as `0x${string}`;
const EVM_TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;
const EVM_ADMIN = '0x1111111111111111111111111111111111111111' as `0x${string}`;
const SVM_WALLET = 'J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz';
const SVM_ESCROW = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    mode: 'testnet',
    publishableKey: 'pk_test_rawchunks_123',
    appId: 'app_test_1',
    networks: [BASE_SEPOLIA, SOLANA_DEVNET],
    packs: [
      { id: 'pack_10', amountAtomics: '10000000', usd: '10' },
      { id: 'pack_25', amountAtomics: '25000000', usd: '25' },
      { id: 'pack_50', amountAtomics: '50000000', usd: '50' },
    ],
    geo: { country: 'US', subdivision: 'CA', supported: true, sourceCurrency: 'usd' },
    ...overrides,
  };
}

function makeQuote(overrides: Partial<Quote> = {}): Quote {
  return {
    available: true,
    network: BASE_SEPOLIA,
    asset: 'USDC',
    destinationAmount: '10.00',
    sourceCurrency: 'usd',
    sourceAmount: '10.00',
    sourceTotalAmount: '10.50',
    networkFee: '0.10',
    transactionFee: '0.40',
    ...overrides,
  };
}

function makeCredit(overrides: Partial<Credit> = {}): Credit {
  return {
    keyId: 'key_credit_1',
    channelId: `0x${'ab'.repeat(32)}`,
    network: BASE_SEPOLIA,
    token: 'tok_credit_1',
    budgetLimit: '10000000',
    budgetUsed: '0',
    budgetReserved: '0',
    budgetRemaining: '10000000',
    fundingMode: 'evm-batch',
    ...overrides,
  };
}

function makeCustomer(overrides: Partial<Customer> = {}): Customer {
  return {
    id: 'cus_test_1',
    email: 'artist@example.com',
    kycRegion: 'us',
    kycTiers: [
      { tier: 'l0', status: 'verified', errors: [] },
      { tier: 'l1', status: 'verified', errors: [] },
      { tier: 'l2', status: 'not_started', errors: [] },
    ],
    l2FallbackEligible: false,
    providedFields: ['name', 'address'],
    verifications: [],
    wallets: [{ id: 'cw_1', address: EVM_WALLET, network: 'base', verifiedOwnership: true }],
    paymentTokens: [{ id: 'pt_saved_1', type: 'card', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2029 }],
    limits: { 'usd.fiat': { card: [{ limit: 50000, settlementSpeed: 'instant' }] } },
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ons_1',
    stripeSessionId: 'cos_1',
    purpose: 'topup',
    network: BASE_SEPOLIA,
    asset: 'USDC',
    walletAddress: EVM_WALLET,
    destinationAmount: '10.00',
    destinationAmountAtomics: '10000000',
    sourceCurrency: 'usd',
    sourceAmount: '10.00',
    sourceTotalAmount: '10.50',
    networkFee: '0.10',
    transactionFee: '0.40',
    depositMode: 'eip3009',
    channelId: `0x${'ab'.repeat(32)}`,
    status: 'created',
    stripeStatus: 'initialized',
    depositTxHash: null,
    stripeTxId: null,
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    credit: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeEvmChannel(): Evm {
  return {
    mode: 'evm-batch',
    depositMode: 'eip3009',
    channelId: `0x${'ab'.repeat(32)}`,
    facilitatorAddress: EVM_FACILITATOR,
    token: EVM_TOKEN,
    tokenName: 'USD Coin',
    tokenVersion: '2',
    depositAtomics: '10000000',
    idempotencyKey: 'stripe-onramp:cos_1',
    authorization: {
      from: EVM_WALLET,
      to: EVM_FACILITATOR,
      value: '10000000',
      validAfter: '0',
      validBefore: String(Math.floor(Date.now() / 1000) + 3600),
      nonce: `0x${'cd'.repeat(32)}`,
    },
  };
}

function makeCoordinator(overrides: Partial<Record<keyof Coordinator, any>> = {}): Coordinator {
  return {
    registerLinkUser: vi.fn(async () => ({ created: true })),
    authenticate: vi.fn(async (_intentId: string, onComplete: (r: AuthenticationResult) => void) => {
      const el = document.createElement('div');
      el.setAttribute('data-testid', 'link-auth-embed');
      setTimeout(() => onComplete({ result: 'success', crypto_customer_id: 'cus_test_1' }), 0);
      return el;
    }),
    submitKycInfo: vi.fn(async () => undefined),
    registerWalletAddress: vi.fn(async () => ({
      id: 'cw_1',
      object: 'crypto.consumer_wallet' as const,
      wallet_address: EVM_WALLET,
      network: 'base',
      verified_ownership: true,
    })),
    deleteWalletAddress: vi.fn(async () => undefined),
    getWalletOwnershipChallenge: vi.fn(async () => ({
      challengeId: 'ch_1',
      walletAddress: EVM_WALLET,
      network: 'base' as const,
      message: 'Sign ownership challenge',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    submitWalletOwnershipSignature: vi.fn(async () => ({
      id: 'cw_1',
      object: 'crypto.consumer_wallet' as const,
      wallet_address: EVM_WALLET,
      network: 'base',
      verified_ownership: true,
    })),
    collectPaymentMethod: vi.fn(async () => {
      const el = document.createElement('div');
      el.setAttribute('data-testid', 'stripe-payment-embed');
      return el;
    }),
    verifyDocuments: vi.fn(async () => ({ result: 'success' as const })),
    performCheckout: vi.fn(async (sid: string, cb: (id: string) => Promise<string>) => {
      await cb(sid);
      return { successful: true };
    }),
    getMissingIdentifiers: vi.fn(async () => ({
      identifiers: [],
      alternatives: [],
      carf_tin_required: false,
    })),
    updateKycInfo: vi.fn(async () => ({
      completed: true,
      identifiers: [],
      alternatives: [],
      invalid_identifiers: [],
      carf_tin_required: false,
    })),
    promptUserAttestation: vi.fn(async () => document.createElement('div')),
    destroy: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetOnrampState();
  (window as any).loadCryptoOnrampAndInitialize = mock.loadCryptoOnrampAndInitialize;
  mock.account = {
    address: EVM_WALLET,
    signMessage: vi.fn(async () => `0x${'11'.repeat(32)}${'22'.repeat(32)}1b`),
    signTypedData: vi.fn(async () => `0x${'11'.repeat(32)}${'22'.repeat(32)}1b`),
  };
  mock.activeWallet = undefined;
  mock.adminWallet = undefined;
  mock.activate.mockResolvedValue(null);
  mock.assertCurrent.mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  resetOnrampState();
  vi.unstubAllEnvs();
  delete (window as any).loadCryptoOnrampAndInitialize;
});

// ============================================================================
// R9-4: Complete Backend & Stripe Error Code Parity + .toLowerCase() Lookup
// ============================================================================
describe('R9-4: Error catalog completeness, .toLowerCase() lookup, & non-disclosure', () => {
  const ALL_55_CRYPTO_ONRAMP_CODES = [
    'crypto_onramp_amount_above_maximum',
    'crypto_onramp_amount_below_minimum',
    'crypto_onramp_bank_account_declined',
    'crypto_onramp_bank_institution_block',
    'crypto_onramp_conflicting_source_total_amount_parameters',
    'crypto_onramp_consumer_wallet_doesnt_exist',
    'crypto_onramp_count_limit_exceeded',
    'crypto_onramp_currency_not_available_in_region',
    'crypto_onramp_customer_kyc_incomplete',
    'crypto_onramp_daily_limit_exceeded',
    'crypto_onramp_destination_amount_too_high',
    'crypto_onramp_destination_amount_too_low',
    'crypto_onramp_disabled',
    'crypto_onramp_fee_subsidy_unavailable',
    'crypto_onramp_headless_invalid_amount',
    'crypto_onramp_invalid_customer',
    'crypto_onramp_invalid_destination_currency',
    'crypto_onramp_invalid_destination_network',
    'crypto_onramp_invalid_merchant_configuration',
    'crypto_onramp_invalid_payment_method',
    'crypto_onramp_invalid_payment_token',
    'crypto_onramp_invalid_settlement_speed',
    'crypto_onramp_invalid_source_currency',
    'crypto_onramp_invalid_wallet_address',
    'crypto_onramp_lifetime_limit_exceeded',
    'crypto_onramp_limit_exceeded',
    'crypto_onramp_mandate_required',
    'crypto_onramp_max_payment_methods_reached',
    'crypto_onramp_merchant_not_properly_setup',
    'crypto_onramp_missing_document_verification',
    'crypto_onramp_missing_identity_verification',
    'crypto_onramp_missing_kyc_information',
    'crypto_onramp_missing_minimum_identity_verification',
    'crypto_onramp_missing_source_total_amount_parameters',
    'crypto_onramp_missing_tax_attestation',
    'crypto_onramp_monthly_limit_exceeded',
    'crypto_onramp_payment_method_not_supported',
    'crypto_onramp_quote_expired',
    'crypto_onramp_quote_invalid_destination_currencies_and_networks',
    'crypto_onramp_service_error',
    'crypto_onramp_session_error',
    'crypto_onramp_source_amount_too_high',
    'crypto_onramp_source_amount_too_low',
    'crypto_onramp_transaction_blocked',
    'crypto_onramp_unsupportable_customer',
    'crypto_onramp_unsupported',
    'crypto_onramp_unsupported_country',
    'crypto_onramp_unsupported_destination_currency',
    'crypto_onramp_unsupported_destination_network',
    'crypto_onramp_unsupported_source_currency',
    'crypto_onramp_verification_error',
    'crypto_onramp_wallet_address_not_supported',
    'crypto_onramp_wallet_ownership_verification_required',
    'crypto_onramp_weekly_limit_exceeded',
    'crypto_onramp_yearly_limit_exceeded',
  ] as const;

  const REQUIRED_BACKEND_CODES = [
    'corrupted_state',
    'session_busy',
    'store_unavailable',
    'lock_timeout',
    'rate_limit',
    'rate_limited',
    'wallet_ownership_verification_required',
    'zerohash_api_error',
    'reconsent_required',
    'credit_unavailable',
    'session_pending_commit',
    'deposit_not_confirmed',
    'network_mismatch',
    'unauthorized',
    'not_found',
    'conflict',
  ] as const;

  const SECURITY_NON_DISCLOSURE_CODES = [
    'fraudulent',
    'lost_card',
    'stolen_card',
    'pickup_card',
    'merchant_blacklist',
    'security_violation',
  ] as const;

  test('maps all 55 crypto_onramp_* codes, required backend codes, and 6 security non-disclosure codes with 0 vendor leaks', () => {
    for (const code of [...ALL_55_CRYPTO_ONRAMP_CODES, ...REQUIRED_BACKEND_CODES]) {
      const msg = ERROR_MESSAGES.get(code);
      expect(msg, `Missing ERROR_MESSAGES entry for ${code}`).toBeTruthy();
    }

    for (const code of SECURITY_NON_DISCLOSURE_CODES) {
      const msg = ERROR_MESSAGES.get(code)!;
      expect(msg).toBe("This payment couldn't be completed. Try a different payment method or contact your bank.");
      expect(msg.toLowerCase()).not.toContain('fraud');
      expect(msg.toLowerCase()).not.toContain('stolen');
      expect(msg.toLowerCase()).not.toContain('lost');
      expect(msg.toLowerCase()).not.toContain('blacklist');
      expect(msg.toLowerCase()).not.toContain('security');
    }

    for (const [code, msg] of ERROR_MESSAGES.entries()) {
      const lower = msg.toLowerCase();
      expect(lower, `Vendor leak in ${code}`).not.toContain('stripe');
      expect(lower, `Vendor leak in ${code}`).not.toContain('zerohash');
      expect(lower, `Vendor leak in ${code}`).not.toContain('paypal');
      expect(lower, `Vendor leak in ${code}`).not.toContain('compose');
      expect(lower, `Crypto leak in ${code}`).not.toContain('usdc');
    }
  });

  test('performs case-insensitive .toLowerCase() lookup in cleanError, sanitizeSessionError, and onrampJson', async () => {
    expect(cleanError(new Fault('raw', 'CORRUPTED_STATE', 500))).toBe(ERROR_MESSAGES.get('corrupted_state'));
    expect(cleanError({ code: '  ZEROHASH_API_ERROR ' })).toBe(ERROR_MESSAGES.get('zerohash_api_error'));
    expect(cleanError({ error: { decline_code: 'STOLEN_CARD' } })).toBe(ERROR_MESSAGES.get('stolen_card'));
    expect(sanitizeSessionError('LOCK_TIMEOUT')).toBe(ERROR_MESSAGES.get('lock_timeout'));
    expect(sanitizeSessionError('internal_raw_stripe_trace_xyz')).toBe(
      'Your card payment could not be completed. Please try again.',
    );

    mock.apiFetch.mockResolvedValueOnce(jsonRes({ code: 'SESSION_BUSY' }, 409));
    await expect(fetchOnrampConfig()).rejects.toMatchObject({
      code: 'session_busy',
      message: ERROR_MESSAGES.get('session_busy'),
    });
  });
});

// ============================================================================
// Pure Utilities: R4-1, R7-4, R6-3, EIP-3009, SVM Delegate, R9-2 stepForCustomer
// ============================================================================
describe('Core utilities, appearance, signing, and EU/US stepForCustomer (R9-2, R7-4, R6-3, R4-1)', () => {
  test('R4-1 & R10-1: maxCardLimitMajor converts Stripe minor-unit usd.fiat / eur.fiat card limits (cents) to major units & US L0 never unnecessarily escalates KYC', () => {
    expect(
      maxCardLimitMajor({ 'usd.fiat': { card: [{ limit: 193694, settlementSpeed: 'instant' }] } }, 'usd'),
    ).toBeCloseTo(1936.94);
    expect(
      maxCardLimitMajor({ 'usd.fiat': { card: [{ limit: 0, settlementSpeed: 'instant' }] } }, 'usd'),
    ).toBe(0);
    expect(
      maxCardLimitMajor(
        {
          'eur.fiat': {
            card: [
              { limit: 25000, settlementSpeed: 'instant' },
              { limit: 150000, settlementSpeed: 'standard' },
            ],
          },
        },
        'EUR',
      ),
    ).toBe(1500);
    expect(maxCardLimitMajor(null, 'usd')).toBeNull();

    const usL0WithLimit = makeCustomer({
      kycRegion: 'us',
      kycTiers: [
        { tier: 'l0', status: 'verified', errors: [] },
        { tier: 'l1', status: 'not_started', errors: [] },
        { tier: 'l2', status: 'not_started', errors: [] },
      ],
      limits: { 'usd.fiat': { card: [{ limit: 5000, settlementSpeed: 'instant' }] } },
    });
    expect(stepForCustomer(usL0WithLimit, { amountMajor: 10, sourceCurrency: 'usd' })).toBe('payment');
    expect(stepForCustomer(usL0WithLimit, { amountMajor: 50, sourceCurrency: 'usd' })).toBe('payment');
    expect(stepForCustomer(usL0WithLimit, { amountMajor: 100, sourceCurrency: 'usd' })).toBe('kyc');

    // Limits unavailable (null) must NOT unnecessarily escalate an L0-verified buyer to L1 SSN KYC
    const usL0NoLimits = makeCustomer({
      kycRegion: 'us',
      kycTiers: [
        { tier: 'l0', status: 'verified', errors: [] },
        { tier: 'l1', status: 'not_started', errors: [] },
        { tier: 'l2', status: 'not_started', errors: [] },
      ],
      limits: null,
    });
    expect(stepForCustomer(usL0NoLimits, { amountMajor: 10, sourceCurrency: 'usd' })).toBe('payment');

    // Explicit remaining limit = 0 DOES escalate to L1 KYC
    const usL0Exhausted = makeCustomer({
      kycRegion: 'us',
      kycTiers: [
        { tier: 'l0', status: 'verified', errors: [] },
        { tier: 'l1', status: 'not_started', errors: [] },
        { tier: 'l2', status: 'not_started', errors: [] },
      ],
      limits: { 'usd.fiat': { card: [{ limit: 0, settlementSpeed: 'instant' }] } },
    });
    expect(stepForCustomer(usL0Exhausted, { amountMajor: 10, sourceCurrency: 'usd' })).toBe('kyc');
  });

  test('R7-4: computeFeeTotal parses networkFee & transactionFee independently and ignores empty strings', () => {
    expect(computeFeeTotal(makeQuote({ networkFee: '0.15', transactionFee: '0.35' }))).toBeCloseTo(0.5);
    expect(computeFeeTotal(makeQuote({ networkFee: '', transactionFee: '0.40' }))).toBeCloseTo(0.4);
    expect(computeFeeTotal(makeQuote({ networkFee: '   ', transactionFee: '' }))).toBeNull();
    expect(computeFeeTotal(makeQuote({ networkFee: '0', transactionFee: '0' }))).toBeNull();
    expect(computeFeeTotal(makeQuote({ networkFee: undefined, transactionFee: undefined }))).toBeNull();
  });

  test('R6-3: buildAppearance & createCoordinator pass 3rd arg, light logos, valid layout, 0 .destroy()', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
    const mobileAppearance = buildAppearance();
    expect(mobileAppearance.theme).toBe('night');
    expect(mobileAppearance.labels).toBe('above');
    expect(mobileAppearance.inputs).toBe('spaced');
    expect(mobileAppearance.variables?.fontSizeBase).toBe('16px');
    expect(mobileAppearance.variables?.logoColor).toBe('light');
    expect(mobileAppearance.variables?.tabLogoColor).toBe('light');
    expect(mobileAppearance.variables?.tabLogoSelectedColor).toBe('light');
    expect(mobileAppearance.variables?.blockLogoColor).toBe('light');
    expect(mobileAppearance.expressCheckoutOptions?.layout).toEqual({
      maxColumns: 2,
      maxRows: 1,
      overflow: 'auto',
    });
    expect((mobileAppearance.expressCheckoutOptions as any).maxColumns).toBeUndefined();
    expect(JSON.stringify(mobileAppearance)).not.toContain('clamp(');
    expect(JSON.stringify(mobileAppearance)).not.toContain('var(');

    const coord = makeCoordinator();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValueOnce(coord);
    const created = await createCoordinator('pk_test_123');
    expect(created).toBe(coord);
    expect(mock.loadCryptoOnrampAndInitialize).toHaveBeenCalledWith(
      'pk_test_123',
      expect.objectContaining({ theme: 'night', labels: 'above', inputs: 'spaced' }),
      { locale: 'auto', betas: ['crypto_onramp_localization_beta_1'] },
    );
    expect(coord.destroy).not.toHaveBeenCalled();
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  });

  test('R9-2: EU stepForCustomer requires l2 verified + identifiers + attestation (never accepts l1 alone)', () => {
    const euL1Only = makeCustomer({
      kycRegion: 'eu',
      kycTiers: [
        { tier: 'l0', status: 'verified', errors: [] },
        { tier: 'l1', status: 'verified', errors: [] },
        { tier: 'l2', status: 'not_started', errors: [] },
      ],
      providedFields: ['nationalities', 'address', 'identifiers', 'attestation'],
    });
    expect(stepForCustomer(euL1Only)).toBe('kyc');

    const euL2MissingAttestation = makeCustomer({
      kycRegion: 'eu',
      kycTiers: [{ tier: 'l2', status: 'verified', errors: [] }],
      providedFields: ['nationalities', 'address', 'identifiers'],
    });
    expect(stepForCustomer(euL2MissingAttestation)).toBe('kyc');

    const euComplete = makeCustomer({
      kycRegion: 'eu',
      kycTiers: [{ tier: 'l2', status: 'verified', errors: [] }],
      providedFields: ['nationalities', 'address', 'identifiers', 'attestation'],
    });
    expect(stepForCustomer(euComplete)).toBe('payment');

    // Pending verification check (R6-6)
    const pendingVerif = makeCustomer({
      verifications: [{ name: 'document', status: 'pending', errors: [] }],
    });
    expect(stepForCustomer(pendingVerif)).toBe('verifying');

    // EU stage resume helper
    expect(initialEuStage(makeCustomer({ providedFields: [] }))).toBe('profile');
    expect(initialEuStage(makeCustomer({ providedFields: ['nationalities', 'address'] }))).toBe('identifiers');
    expect(
      initialEuStage(makeCustomer({ providedFields: ['nationalities', 'address', 'identifiers'] })),
    ).toBe('attestation');
    expect(
      initialEuStage(
        makeCustomer({ providedFields: ['nationalities', 'address', 'identifiers', 'attestation'] }),
      ),
    ).toBe('documents');
  });

  test('R7-3: COUNTRIES contains ONLY US + EU-27 (0 GB/CA/AU/NO/IS)', () => {
    const codes = new Set(COUNTRIES.map((c) => c.code));
    expect(COUNTRIES).toHaveLength(28);
    expect(codes.has('US')).toBe(true);
    expect(codes.has('DE')).toBe(true);
    expect(codes.has('IE')).toBe(true);
    for (const excluded of ['GB', 'CA', 'AU', 'NO', 'IS', 'CH']) {
      expect(codes.has(excluded)).toBe(false);
    }
  });

  test('getCardProvider is Stripe-only regardless of env overrides', () => {
    expect(getCardProvider()).toBe('stripe');
    vi.stubEnv('VITE_CARD_PROVIDER', 'paypal');
    expect(getCardProvider()).toBe('stripe');
    vi.stubEnv('VITE_CARD_PROVIDER', '');
    expect(getCardProvider()).toBe('stripe');
  });

  test('stripeNetwork supports Base and Solana only (no Tempo)', () => {
    expect(stripeNetwork('eip155:8453')).toBe('base');
    expect(stripeNetwork('eip155:84532')).toBe('base');
    expect(stripeNetwork('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp')).toBe('solana');
    expect(stripeNetwork('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')).toBe('solana');
    expect(stripeNetwork('eip155:42431')).toBeNull();
  });

  test('signEip3009Authorization preserves >65B ERC-6492 signatures untouched & normalizes 65B ECDSA', async () => {
    const erc6492Sig = `0x${'ab'.repeat(160)}` as `0x${string}`;
    mock.account.signTypedData.mockResolvedValueOnce(erc6492Sig);
    const res6492 = await signEip3009Authorization({
      network: BASE_SEPOLIA,
      channel: makeEvmChannel(),
      signer: { account: mock.account },
    });
    expect(res6492.signature).toBe(erc6492Sig);

    // High-S 65-byte ECDSA normalized to canonical low-S
    const highSSig = `0x${'11'.repeat(32)}fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd036414000` as `0x${string}`;
    const normalized = normalizeCanonicalEcdsaSignature(highSSig);
    expect(normalized.length).toBe(132);
    expect(normalized.endsWith('1c')).toBe(true);
  });

  test('signSvmDepositAuthorization builds svm-delegate depositProof only (0 sessionProof) and signs ownership challenge', async () => {
    const raw64 = new Uint8Array(64).fill(7);
    const hex64 = `0x${Array.from(raw64, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const browserSolAccount = {
      address: SVM_WALLET,
      isSolanaBrowserAccount: true,
      signMessage: vi.fn(async () => hex64),
      signSolanaTransaction: vi.fn(async (bytes: Uint8Array) => bytes),
    } as any;
    const escrow: Escrow = {
      mode: 'svm-batch',
      depositMode: 'svm-delegate',
      channelId: `0x${'ef'.repeat(32)}`,
      escrowAddress: SVM_ESCROW,
      currentBalance: '0',
      availableBalance: '0',
      depositAtomics: '10000000',
      idempotencyKey: 'stripe-onramp:cos_sol_1',
    };
    const svmAuth = await signSvmDepositAuthorization({
      network: SOLANA_DEVNET,
      walletAddress: SVM_WALLET,
      channel: escrow,
      signer: { account: browserSolAccount },
      nowSec: 1_700_000_000,
    });
    expect(svmAuth.mode).toBe('svm-delegate');
    expect((svmAuth as any).sessionProof).toBeUndefined();
    expect(svmAuth.depositProof.kind).toBe('ed25519');
    expect(svmAuth.depositProof.signature).toBe(getBase58Decoder().decode(raw64));
    expect(svmAuth.depositProof.expiresAt).toBe(1_700_000_000 + 24 * 3600);
    expect(browserSolAccount.signMessage).toHaveBeenCalledWith({
      message: buildSvmDepositProofMessage({
        network: SOLANA_DEVNET,
        payer: SVM_WALLET,
        channelId: escrow.channelId,
        amount: escrow.depositAtomics,
        idempotencyKey: escrow.idempotencyKey,
        expiresAt: 1_700_000_000 + 24 * 3600,
      }),
    });
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');

    const ownedSig = await signWalletOwnershipChallenge({
      network: SOLANA_DEVNET,
      walletAddress: SVM_WALLET,
      message: 'verify ownership',
      signer: { account: browserSolAccount },
    });
    expect(ownedSig).toBe(getBase58Decoder().decode(raw64));
    expect(isCoordinatorAuthError(new Fault('x', 'crypto_onramp_invalid_customer', 401))).toBe(true);
  });

  test('#313 & R5-4 & R6-5: warmOnramp gates Stripe SDK behind sdk: true, prefetches intent, createLinkIntent fresh bypasses cache, exchange clears caches', async () => {
    const coord = makeCoordinator();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    delete (window as any).loadCryptoOnrampAndInitialize;
    writeSavedOnrampEmail('artist@example.com', EVM_WALLET);
    mock.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: true, customer: makeCustomer() });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      if (path === '/api/onramp/link/intent') return jsonRes({ exists: true, authIntentId: 'ai_warm_1' });
      if (path === '/api/onramp/link/exchange') return jsonRes({ authenticated: true, customerId: 'cus_test_1' });
      return jsonRes({});
    });

    warmOnramp({
      userAddress: EVM_WALLET,
      network: BASE_SEPOLIA,
      walletAddress: EVM_WALLET,
      prefetchIntent: true,
    });

    await waitFor(() => {
      expect(peekOnrampConfig()?.publishableKey).toBe('pk_test_rawchunks_123');
      expect(peekOnrampCustomer(EVM_WALLET)?.authenticated).toBe(true);
      expect(peekLinkIntent('artist@example.com', EVM_WALLET)?.authIntentId).toBe('ai_warm_1');
    });

    // Default API-only warming must NOT inject Stripe script or initialize the coordinator
    expect(document.querySelector('script[src*="crypto-onramp.js"]')).toBeNull();
    expect(mock.loadCryptoOnrampAndInitialize).toHaveBeenCalledTimes(0);

    // Explicit card-intent warming (sdk: true) boots the Stripe coordinator on demand
    (window as any).loadCryptoOnrampAndInitialize = mock.loadCryptoOnrampAndInitialize;
    warmOnramp({
      userAddress: EVM_WALLET,
      network: BASE_SEPOLIA,
      walletAddress: EVM_WALLET,
      sdk: true,
    });

    await waitFor(() => {
      expect(mock.loadCryptoOnrampAndInitialize).toHaveBeenCalledTimes(1);
    });

    // fresh: true MUST bypass cached intent
    const beforeCalls = mock.apiFetch.mock.calls.filter((c) => c[0] === '/api/onramp/link/intent').length;
    await createLinkIntent('artist@example.com', EVM_WALLET, { fresh: true });
    const afterCalls = mock.apiFetch.mock.calls.filter((c) => c[0] === '/api/onramp/link/intent').length;
    expect(afterCalls).toBe(beforeCalls + 1);

    // R5-4: exchangeLinkTokens clears BOTH intent cache AND customer cache
    await exchangeLinkTokens(
      { authIntentId: 'ai_warm_1', customerId: 'cus_test_1', email: 'artist@example.com' },
      EVM_WALLET,
    );
    expect(peekLinkIntent('artist@example.com', EVM_WALLET)).toBeNull();
    expect(peekOnrampCustomer(EVM_WALLET)).toBeNull();
  });

  test('Instant Stripe pre-warm: normalizes quoteKey("10") === quoteKey("10.00"), SWR peek, prefetches Link intent for saved email when unauthenticated, and reuses prefetched intent on submit with silent fresh retry', async () => {
    const coord = makeCoordinator();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    writeSavedOnrampEmail('saved@example.com', EVM_WALLET);
    let intentCalls = 0;
    mock.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: false, customer: null });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      if (path === '/api/onramp/link/intent') {
        intentCalls += 1;
        return jsonRes({ exists: true, authIntentId: `ai_saved_${intentCalls}` });
      }
      return jsonRes({});
    });

    warmOnramp({
      userAddress: EVM_WALLET,
      network: BASE_SEPOLIA,
      walletAddress: EVM_WALLET,
      prefetchIntent: true,
      sdk: true,
    });

    await waitFor(() => {
      expect(peekOnrampQuote({ network: BASE_SEPOLIA, destinationAmount: '10.00', sourceCurrency: 'usd' })).not.toBeNull();
      expect(peekOnrampQuote({ network: BASE_SEPOLIA, destinationAmount: '10', sourceCurrency: 'usd' })).not.toBeNull();
      expect(peekLinkIntent('saved@example.com', EVM_WALLET)?.authIntentId).toBe('ai_saved_1');
      expect(mock.loadCryptoOnrampAndInitialize).toHaveBeenCalledTimes(1);
    });

    // Submitting the saved email in Card MUST reuse the prefetched intent (0 extra /link/intent calls!)
    // AND if coordinator.authenticate rejects the cached intent, Card silently retries ONCE with a fresh intent
    let authAttempts = 0;
    coord.authenticate = vi.fn(async (intentId: string) => {
      authAttempts += 1;
      if (intentId === 'ai_saved_1') {
        throw new Error('expired_intent');
      }
      const el = document.createElement('div');
      el.textContent = `Link Mounted (${intentId})`;
      return el;
    });

    const view = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onCancel: vi.fn(),
      }),
    );

    // Frame-1 order summary already displays normalized cached quote fee ($0.50) without waiting
    expect(screen.getByText('$10.50')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /CONTINUE WITH LINK/i }));
    await waitFor(() => expect(screen.getByText('Link Mounted (ai_saved_2)')).toBeTruthy());
    expect(authAttempts).toBe(2);
    expect(intentCalls).toBe(2);

    // Verify stale-while-revalidate quote peek after 15s TTL expires (within 45s SWR window)
    const nowSpy = vi.spyOn(Date, 'now');
    const baseNow = Date.now();
    nowSpy.mockReturnValue(baseNow);
    resetOnrampState();
    await fetchOnrampQuote({ network: BASE_SEPOLIA, destinationAmount: '10', sourceCurrency: 'usd' });
    nowSpy.mockReturnValue(baseNow + 20_000);
    expect(peekOnrampQuote({ network: BASE_SEPOLIA, destinationAmount: '10.00', sourceCurrency: 'usd' })).toBeNull();
    expect(
      peekOnrampQuote({ network: BASE_SEPOLIA, destinationAmount: '10.00', sourceCurrency: 'usd' }, { allowStale: true }),
    ).not.toBeNull();
    nowSpy.mockRestore();
    view.unmount();
  });
});

// ============================================================================
// R9-2 & R8-3: Lazy Kyc Component (EU birth_country/birth_city + alternatives)
// ============================================================================
describe('R9-2 & R8-3: Kyc component (EU MiCA birth fields, alternatives, & editable register chip)', () => {
  test('EU profile submits birth_country & birth_city, then identifiers renders and toggles alternatives', async () => {
    const coord = makeCoordinator({
      submitKycInfo: vi.fn(async () => undefined),
      getMissingIdentifiers: vi.fn(async () => ({
        identifiers: [{ type: 'fr_nir', regulation: 'eu_mica' }],
        alternatives: [
          {
            original_missing_identifiers: ['fr_nir'],
            alternative_missing_identifiers: ['fr_spi'],
          },
        ],
        carf_tin_required: true,
      })),
      updateKycInfo: vi.fn(async () => ({
        completed: true,
        identifiers: [],
        alternatives: [],
        invalid_identifiers: [],
        carf_tin_required: false,
      })),
      promptUserAttestation: vi.fn(async () => {
        const el = document.createElement('div');
        el.setAttribute('data-testid', 'carf-attestation');
        return el;
      }),
    });

    mock.apiFetch.mockResolvedValue(
      jsonRes({ authenticated: true, customer: makeCustomer({ kycRegion: 'eu', providedFields: ['nationalities', 'address'] }) }),
    );

    const kycProps: KycProps = {
      mode: 'kyc',
      coordinator: coord,
      email: 'eu@example.com',
      customer: makeCustomer({
        kycRegion: 'eu',
        kycTiers: [{ tier: 'l2', status: 'not_started', errors: [] }],
        providedFields: [],
      }),
      userAddress: EVM_WALLET,
      network: BASE_SEPOLIA,
      walletAddress: EVM_WALLET,
      geoCountry: 'FR',
      prefill: { given_name: 'Camille', surname: 'Laurent' },
      cancelLabel: 'BACK',
      onRegistered: vi.fn(),
      onCompleted: vi.fn(),
      onChangeEmail: vi.fn(),
      onAuthExpired: vi.fn(),
      onCancel: vi.fn(),
    };

    render(React.createElement(Kyc, kycProps));

    // Prefilled from KycInfo
    expect((screen.getByLabelText('FIRST NAME') as HTMLInputElement).value).toBe('Camille');
    expect((screen.getByLabelText('LAST NAME') as HTMLInputElement).value).toBe('Laurent');

    fireEvent.change(screen.getByLabelText('DATE OF BIRTH'), { target: { value: '1992-05-14' } });
    fireEvent.change(screen.getByLabelText('COUNTRY OF BIRTH'), { target: { value: 'FR' } });
    fireEvent.change(screen.getByLabelText('CITY OF BIRTH'), { target: { value: 'Lyon' } });
    fireEvent.change(screen.getByLabelText('STREET ADDRESS'), { target: { value: '10 Rue de Rivoli' } });
    fireEvent.change(screen.getByLabelText('CITY'), { target: { value: 'Paris' } });
    fireEvent.change(screen.getByLabelText('POSTAL CODE'), { target: { value: '75001' } });
    fireEvent.click(screen.getByRole('button', { name: 'CONTINUE' }));

    await waitFor(() => {
      expect(coord.submitKycInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          given_name: 'Camille',
          surname: 'Laurent',
          birth_country: 'FR',
          birth_city: 'Lyon',
          nationalities: ['FR'],
          address: expect.objectContaining({
            country: 'FR',
            line1: '10 Rue de Rivoli',
            city: 'Paris',
            postal_code: '75001',
          }),
        }),
      );
    });

    // Advances to identifiers stage with alternatives toggle
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /French Tax Number/i })).toBeTruthy();
    });

    // Switch to alternative identifier (`fr_spi`)
    fireEvent.click(screen.getByRole('button', { name: /French Tax Number/i }));
    const spiInput = screen.getByLabelText(/French Tax Number/i);
    fireEvent.change(spiInput, { target: { value: '1234567890123' } });
    fireEvent.click(screen.getByRole('button', { name: 'CONTINUE' }));

    await waitFor(() => {
      expect(coord.updateKycInfo).toHaveBeenCalledWith([{ type: 'fr_spi', value: '1234567890123' }]);
    });
  });

  test('R7-3: register mode shows editable email chip with CHANGE action', () => {
    const onChangeEmail = vi.fn();
    render(
      React.createElement(Kyc, {
        mode: 'register',
        coordinator: makeCoordinator(),
        email: 'typo@example.com',
        customer: null,
        userAddress: EVM_WALLET,
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        geoCountry: 'US',
        cancelLabel: 'CANCEL',
        onRegistered: vi.fn(),
        onCompleted: vi.fn(),
        onChangeEmail,
        onAuthExpired: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(screen.getByText('typo@example.com')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'CHANGE' }));
    expect(onChangeEmail).toHaveBeenCalledOnce();
  });
});

// ============================================================================
// R9-1 (#268), R9-5, R8-1, R8-3, R6-2, R6-6: Card Component Integration Tests
// ============================================================================
describe('Card Checkout UI: R9-1 retry, R9-5 embed spinner, R8-1 pack stability, R8-3 callbacks', () => {
  test('R9-1 / #268: onFulfilled rejection renders error + RETRY and completes without recharging card', async () => {
    const coord = makeCoordinator();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    const customer = makeCustomer();
    let createCalls = 0;
    let pollCount = 0;

    mock.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: true, customer });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      if (path === '/api/onramp/sessions' && init?.method === 'POST') {
        createCalls += 1;
        return jsonRes({
          session: makeSession({ id: 'ons_lic_1', purpose: 'license', depositMode: 'none' }),
        });
      }
      if (path === '/api/onramp/sessions/ons_lic_1/checkout') {
        return jsonRes({
          sessionId: 'ons_lic_1',
          stripeSessionId: 'cos_1',
          clientSecret: 'cs_secret_1',
          status: 'initialized',
        });
      }
      if (path === '/api/onramp/sessions/ons_lic_1') {
        pollCount += 1;
        // First poll simulates transient network hiccup; second poll returns fulfilled!
        if (pollCount === 1) throw new Error('network blip');
        return jsonRes({
          session: makeSession({
            id: 'ons_lic_1',
            purpose: 'license',
            depositMode: 'none',
            status: 'fulfilled',
            stripeStatus: 'fulfillment_complete',
          }),
        });
      }
      return jsonRes({});
    });

    // Pre-seed authed coordinator for instant payment screen
    await fetchOnrampConfig();
    await fetchOnrampCustomer(EVM_WALLET, { network: BASE_SEPOLIA, walletAddress: EVM_WALLET });
    await createCoordinator('pk_test_rawchunks_123');
    markCoordinatorAuthed('pk_test_rawchunks_123', EVM_WALLET);

    let fulfillAttempts = 0;
    const onFulfilled = vi.fn(async () => {
      fulfillAttempts += 1;
      if (fulfillAttempts === 1) {
        throw new Fault('RPC timeout', 'deposit_not_confirmed', 409, true);
      }
    });

    render(
      React.createElement(Card, {
        purpose: 'license',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        creditsLabel: 'Remix License',
        cancelLabel: 'BACK',
        onFulfilled,
        onCancel: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /PAY \$10\.50/i })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /PAY \$10\.50/i }));

    // Transient poll error survives -> reaches fulfilled -> onFulfilled fails once -> shows error + RETRY + BACK
    await waitFor(
      () => {
        expect(screen.getByRole('alert').textContent).toContain(ERROR_MESSAGES.get('deposit_not_confirmed')!);
        expect(screen.getByRole('button', { name: 'RETRY' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'BACK' })).toBeTruthy();
      },
      { timeout: 6_000 },
    );

    expect(createCalls).toBe(1);
    expect(coord.performCheckout).toHaveBeenCalledTimes(1);
    expect(onFulfilled).toHaveBeenCalledTimes(1);

    // Clicking RETRY re-invokes onFulfilled on the SAME paid session without recharging!
    fireEvent.click(screen.getByRole('button', { name: 'RETRY' }));
    await waitFor(() => expect(onFulfilled).toHaveBeenCalledTimes(2));
    expect(createCalls).toBe(1);
    expect(coord.performCheckout).toHaveBeenCalledTimes(1);
  });

  test('R9-1: onFunded rejection renders error + RETRY and re-invokes onFunded without recharging', async () => {
    const coord = makeCoordinator();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    const customer = makeCustomer();
    const credit = makeCredit();
    let createCalls = 0;

    mock.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: true, customer });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      if (path === '/api/onramp/sessions' && init?.method === 'POST') {
        createCalls += 1;
        return jsonRes({ session: makeSession(), channel: makeEvmChannel() });
      }
      if (path === '/api/onramp/sessions/ons_1/authorize') {
        return jsonRes({ session: makeSession({ status: 'authorized' }) });
      }
      if (path === '/api/onramp/sessions/ons_1/checkout') {
        return jsonRes({
          sessionId: 'ons_1',
          stripeSessionId: 'cos_1',
          clientSecret: 'cs_secret_1',
          status: 'initialized',
        });
      }
      if (path === '/api/onramp/sessions/ons_1') {
        return jsonRes({
          session: makeSession({ status: 'funded', stripeStatus: 'fulfillment_complete', credit }),
        });
      }
      return jsonRes({});
    });

    await fetchOnrampConfig();
    await fetchOnrampCustomer(EVM_WALLET, { network: BASE_SEPOLIA, walletAddress: EVM_WALLET });
    await createCoordinator('pk_test_rawchunks_123');
    markCoordinatorAuthed('pk_test_rawchunks_123', EVM_WALLET);

    let fundedCalls = 0;
    const onFunded = vi.fn(async () => {
      fundedCalls += 1;
      if (fundedCalls === 1) throw new Error('sync glitch');
    });

    render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onFunded,
        onCancel: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /PAY \$10\.50/i })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /PAY \$10\.50/i }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'RETRY' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'RETRY' }));
    await waitFor(() => expect(onFunded).toHaveBeenCalledTimes(2));
    expect(onFunded).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'ons_1' }), credit);
    expect(createCalls).toBe(1);
    expect(coord.performCheckout).toHaveBeenCalledTimes(1);
  });

  test('R9-5: silent authenticate() === null shows Confirming your checkout spinner; collectPaymentMethod shows Loading payment methods spinner until mounted', async () => {
    let resolveAuth!: (el: HTMLElement | null) => void;
    let resolveCollect!: (el: HTMLElement) => void;

    const coord = makeCoordinator({
      authenticate: vi.fn(
        () =>
          new Promise<HTMLElement | null>((res) => {
            resolveAuth = res;
          }),
      ),
      collectPaymentMethod: vi.fn(
        () =>
          new Promise<HTMLElement>((res) => {
            resolveCollect = res;
          }),
      ),
    });
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    const customer = makeCustomer({ paymentTokens: [] });

    mock.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: true, customer });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      if (path === '/api/onramp/link/intent') return jsonRes({ exists: true, authIntentId: 'ai_silent_1' });
      return jsonRes({});
    });

    const view = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onCancel: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText('Confirming your checkout…')).toBeTruthy());
    await act(async () => {
      resolveAuth(null);
    });
    // Still shows spinner while silent Link cookie re-auth completes
    expect(screen.getByText('Confirming your checkout…')).toBeTruthy();

    view.unmount();

    // Now test payment embed loading spinner
    resetOnrampState();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    await fetchOnrampConfig();
    await fetchOnrampCustomer(EVM_WALLET, { network: BASE_SEPOLIA, walletAddress: EVM_WALLET });
    await createCoordinator('pk_test_rawchunks_123');
    markCoordinatorAuthed('pk_test_rawchunks_123', EVM_WALLET);

    render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onCancel: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText('Loading payment methods…')).toBeTruthy());
    const embedEl = document.createElement('div');
    embedEl.textContent = 'Stripe Payment Element';
    await act(async () => {
      resolveCollect(embedEl);
    });
    await waitFor(() => expect(screen.queryByText('Loading payment methods…')).toBeNull());
    expect(screen.getByText('Stripe Payment Element')).toBeTruthy();
  });

  test('R8-1 & R8-3: pack switch never tears down auth/addingMethod, USE ANOTHER EMAIL sticks, and collectPaymentMethod uses real callback keys', async () => {
    let collectCallback!: (req: CollectPaymentMethodOnCompletionRequest & { kycInfo?: KycInfo }) => void;
    const coord = makeCoordinator({
      authenticate: vi.fn(async () => {
        const el = document.createElement('div');
        el.textContent = 'Link OTP Iframe';
        return el;
      }),
      collectPaymentMethod: vi.fn(async (_opts: any, cb: any) => {
        collectCallback = cb;
        const el = document.createElement('div');
        el.textContent = 'New Card Form';
        return el;
      }),
    });
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    const customer = makeCustomer();
    let createdPayload: any = null;

    mock.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: true, customer });
      if (path.startsWith('/api/onramp/quote')) {
        const url = new URL(`https://x${path}`);
        const amt = url.searchParams.get('destinationAmount') ?? '10.00';
        return jsonRes(makeQuote({ destinationAmount: amt, sourceAmount: amt, sourceTotalAmount: `${Number(amt) + 0.5}` }));
      }
      if (path === '/api/onramp/link/intent') return jsonRes({ exists: true, authIntentId: 'ai_pack_1' });
      if (path === '/api/onramp/sessions' && init?.method === 'POST') {
        createdPayload = JSON.parse(String(init.body));
        return jsonRes({ session: makeSession(), channel: makeEvmChannel() });
      }
      if (path === '/api/onramp/sessions/ons_1/authorize') return jsonRes({ session: makeSession({ status: 'authorized' }) });
      if (path === '/api/onramp/sessions/ons_1/checkout') {
        return jsonRes({ sessionId: 'ons_1', stripeSessionId: 'cos_1', clientSecret: 'cs_1', status: 'initialized' });
      }
      if (path === '/api/onramp/sessions/ons_1') {
        return jsonRes({ session: makeSession({ status: 'funded', credit: makeCredit() }) });
      }
      return jsonRes({});
    });

    // 1) Pack switch on `auth` MUST NOT re-call coordinator.authenticate
    const view = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onCancel: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByText('Link OTP Iframe')).toBeTruthy());
    expect(coord.authenticate).toHaveBeenCalledTimes(1);

    view.rerender(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '25.00',
        onCancel: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByText('$25.00')).toBeTruthy());
    expect(coord.authenticate).toHaveBeenCalledTimes(1);

    // 2) USE ANOTHER EMAIL clears email & state and subsequent pack switch does NOT resurrect old email
    fireEvent.click(screen.getByRole('button', { name: 'USE ANOTHER EMAIL' }));
    await waitFor(() => expect((screen.getByLabelText('EMAIL ADDRESS') as HTMLInputElement).value).toBe(''));

    view.rerender(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '50.00',
        onCancel: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByText('$50.00')).toBeTruthy());
    expect((screen.getByLabelText('EMAIL ADDRESS') as HTMLInputElement).value).toBe('');
    view.unmount();

    // 3) Pack switch on `payment` with `addingMethod === true` preserves embed + real callback keys submit paymentToken
    resetOnrampState();
    mock.loadCryptoOnrampAndInitialize.mockResolvedValue(coord);
    await fetchOnrampConfig();
    await fetchOnrampCustomer(EVM_WALLET, { network: BASE_SEPOLIA, walletAddress: EVM_WALLET });
    await createCoordinator('pk_test_rawchunks_123');
    markCoordinatorAuthed('pk_test_rawchunks_123', EVM_WALLET);

    const onFunded = vi.fn();
    const payView = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onFunded,
        onCancel: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'CHANGE' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'CHANGE' }));
    await waitFor(() => expect(screen.getByText('New Card Form')).toBeTruthy());
    expect(coord.collectPaymentMethod).toHaveBeenCalledTimes(1);

    payView.rerender(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '25.00',
        onFunded,
        onCancel: vi.fn(),
      }),
    );
    await waitFor(() => expect(screen.getByText('$25.00')).toBeTruthy());
    expect(screen.getByText('New Card Form')).toBeTruthy();
    expect(coord.collectPaymentMethod).toHaveBeenCalledTimes(1);

    // Emit REAL @stripe/crypto callback payload keys
    await act(async () => {
      collectCallback({
        cryptoPaymentToken: 'pt_new_card',
        paymentMethodDetails: {
          type: 'card',
          card: { brand: 'mastercard', exp_month: 10, exp_year: 2028, funding: 'debit', last4: '1111', wallet: null },
        },
        kycInfo: { given_name: 'Alex', surname: 'Rivera' },
      });
    });

    await waitFor(() => expect(onFunded).toHaveBeenCalledOnce());
    expect(createdPayload).toMatchObject({
      purpose: 'topup',
      paymentToken: 'pt_new_card',
      destinationAmount: '25.00',
    });
  });

  test('R6-2 & R6-6: renders official /payments/*.svg logos and 1-click TOP UP WITH CRYPTO on unsupported geo', async () => {
    const onSwitchCrypto = vi.fn();
    mock.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/onramp/config') {
        return jsonRes(
          makeConfig({
            geo: { country: 'JP', subdivision: null, supported: false, sourceCurrency: 'usd' },
          }),
        );
      }
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: false, customer: null });
      return jsonRes({});
    });

    const view = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onSwitchCrypto,
        onCancel: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'TOP UP WITH CRYPTO' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'TOP UP WITH CRYPTO' }));
    expect(onSwitchCrypto).toHaveBeenCalledOnce();
    view.unmount();

    // Verify official /payments/*.svg logos render on email screen (Frame 1)
    resetOnrampState();
    mock.apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/onramp/config') return jsonRes(makeConfig());
      if (path.startsWith('/api/onramp/customer')) return jsonRes({ authenticated: false, customer: null });
      if (path.startsWith('/api/onramp/quote')) return jsonRes(makeQuote());
      return jsonRes({});
    });

    const { container } = render(
      React.createElement(Card, {
        purpose: 'topup',
        network: BASE_SEPOLIA,
        walletAddress: EVM_WALLET,
        destinationAmount: '10.00',
        onCancel: vi.fn(),
      }),
    );
    const logos = Array.from(container.querySelectorAll<HTMLImageElement>('img.card-brand-logo')).map(
      (img) => img.getAttribute('src'),
    );
    expect(logos).toEqual([
      '/payments/apple-pay.svg',
      '/payments/google-pay.svg',
      '/payments/visa.svg',
      '/payments/mastercard.svg',
      '/payments/link.svg',
    ]);
  });
});
