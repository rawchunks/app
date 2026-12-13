import type {
  CryptoNetwork,
  CryptoOnrampInitOptions,
  OnrampCoordinator,
} from '@stripe/crypto';
import type { EvmNetworkId, NetworkId, SolanaNetworkId } from '@compose-market/sdk/chains';
import {
  address as solanaAddress,
  getAddressEncoder,
  getBase58Decoder,
} from '@solana/kit';
import type { Account } from 'thirdweb/wallets';
import { getAddress, hexToBytes } from 'viem';
import { api } from '@/lib/api/client';
import { compose } from '@/lib/api/compose';
import { evmChainId, isEvmNetwork, isSolanaNetwork } from '@/lib/chain/registry';
import type { SmartAccountAdminWallet } from '@/lib/evm/wallet';
import { requireSessionSupport } from '@/lib/session';
import { readCachedCreditsConfig, writeCachedCreditsConfig } from '@/lib/storage/catalog';
import { deriveSwigConfigAddress } from '@/lib/svm/account';
import { createRpc, findAta, readAccountData, readMintOwner } from '@/lib/svm/rpc';
import {
  buildDirectSvmApproveTransaction,
  buildSwigApproveTransaction,
} from '@/lib/svm/swig';
import { isSolanaBrowserAccount } from '@/lib/svm/wallet';

export type Provider = 'stripe';
export type Purpose = 'topup' | 'license';
export type Mode = 'eip3009' | 'svm-delegate' | 'none';
export type Status =
  | 'created'
  | 'authorized'
  | 'checkout_started'
  | 'processing'
  | 'retry_deposit'
  | 'funded'
  | 'fulfilled'
  | 'failed';

export type Network = CryptoNetwork;
export type Coordinator = OnrampCoordinator;

export type Appearance = Omit<CryptoOnrampInitOptions, 'expressCheckoutOptions'> & {
  expressCheckoutOptions?: CryptoOnrampInitOptions['expressCheckoutOptions'] & {
    buttonType?: {
      applePay?: string;
      googlePay?: string;
    };
    layout?: {
      maxColumns?: number;
      maxRows?: number;
      overflow?: string;
    };
    paymentMethodOrder?: string[];
  };
};

export interface Pack {
  id: string;
  amountAtomics: string;
  usd: string;
}

export interface Geo {
  country: string | null;
  subdivision: string | null;
  supported: boolean;
  sourceCurrency: 'usd' | 'eur';
}

export interface Config {
  mode: 'testnet' | 'mainnet';
  publishableKey: string;
  appId: string;
  networks: string[];
  packs: Pack[];
  geo?: Geo;
}

export interface Quote {
  available: boolean;
  network: string;
  asset: string;
  destinationAmount: string;
  sourceCurrency: string;
  sourceAmount?: string;
  sourceTotalAmount?: string;
  networkFee?: string;
  transactionFee?: string;
  expiresAt?: number;
}

export interface Intent {
  exists: boolean;
  authIntentId?: string;
  expiresAt?: number;
}

export interface Exchange {
  authenticated: true;
  customerId: string;
}

export interface Tier {
  tier: 'l0' | 'l1' | 'l2';
  status: 'unverified' | 'not_started' | 'not_available' | 'pending' | 'verified' | 'rejected';
  errors: string[];
}

export interface Verification {
  name: string;
  status: string;
  errors: string[];
}

export interface Wallet {
  id: string;
  address: string;
  network: string;
  verifiedOwnership?: boolean;
}

export interface Method {
  id: string;
  type: string;
  brand?: string;
  funding?: string;
  walletType?: string;
  last4?: string;
  expMonth?: number;
  expYear?: number;
  bankName?: string;
  accountType?: string;
}

export interface Limit {
  limit: number;
  settlementSpeed: string;
}

export type Limits = Record<string, Record<string, Limit[]>>;

export interface Customer {
  id: string;
  email?: string | null;
  kycRegion: string | null;
  kycTiers: Tier[];
  l2FallbackEligible: boolean;
  providedFields: string[];
  verifications?: Verification[];
  wallets: Wallet[];
  paymentTokens: Method[];
  limits?: Limits | null;
}

export interface Profile {
  authenticated: boolean;
  customer: Customer | null;
}

export interface Credit {
  keyId: string;
  channelId: string;
  network: string;
  token: string;
  budgetLimit: string;
  budgetUsed: string;
  budgetReserved: string;
  budgetRemaining: string;
  fundingMode?: 'evm-batch' | 'svm-batch';
}

export interface Session {
  id: string;
  stripeSessionId: string;
  purpose: Purpose;
  network: string;
  asset: string;
  walletAddress: string;
  destinationAmount: string;
  destinationAmountAtomics: string;
  sourceCurrency: string;
  sourceAmount: string | null;
  sourceTotalAmount: string | null;
  networkFee: string | null;
  transactionFee: string | null;
  depositMode: Mode;
  channelId: string | null;
  status: Status;
  stripeStatus: string;
  depositTxHash: string | null;
  stripeTxId: string | null;
  attempts: number;
  nextRetryAt: string | null;
  lastError: string | null;
  credit: Credit | null;
  createdAt: string;
  updatedAt: string;
}

export interface Authorization {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
}

export interface Sweep {
  authorization: Authorization;
  signature: `0x${string}`;
}

export interface Proof {
  kind: 'ed25519' | 'swig-secp256k1';
  signature: string;
  expiresAt: number;
  swigConfigAddress?: string;
}

export interface Svm {
  mode: 'svm-delegate';
  depositProof: Proof;
}

export interface Evm {
  mode: 'evm-batch';
  depositMode: 'eip3009';
  channelId: `0x${string}`;
  facilitatorAddress: `0x${string}`;
  token: `0x${string}`;
  tokenName: string;
  tokenVersion: string;
  depositAtomics: string;
  idempotencyKey: string;
  authorization: Authorization;
}

export interface Escrow {
  mode: 'svm-batch';
  depositMode: 'svm-delegate';
  channelId: `0x${string}`;
  escrowAddress: string;
  currentBalance: string;
  availableBalance: string;
  depositAtomics: string;
  idempotencyKey: string;
}

export type Channel = Evm | Escrow;

export interface Prepared {
  session: Session;
  channel?: Channel;
}

export interface Checkout {
  sessionId: string;
  stripeSessionId: string;
  clientSecret: string;
  status: string;
}

export interface Mandate {
  acceptedAt: number;
  ipAddress?: string;
  userAgent?: string;
}

export interface Signer {
  account: Account | undefined;
  adminWallet?: SmartAccountAdminWallet;
}

export interface Delegate {
  accountExists: boolean;
  delegateMatches: boolean;
  allowanceWei: bigint;
  balanceWei: bigint;
  tokenProgram: string;
  sourceAta: string;
}

export class Fault extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, code: string, status = 400, retryable = false) {
    super(message);
    this.name = 'Fault';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

interface Entry<T> {
  value: T;
  expiresAt: number;
  staleUntil?: number;
}

type Initializer = (
  publishableKey: string,
  appearance?: Appearance,
  options?: { locale?: string; betas?: string[] },
) => Promise<Coordinator> | Coordinator;

const EMBEDDED_SCRIPT_URL = 'https://js.stripe.com/crypto-onramp/v1/crypto-onramp.js';
const SAVED_EMAIL_PREFIX = 'rawchunks:onramp:email:';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_N_HALF = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const PROOF_TTL_SECONDS = 24 * 3600;
const CONFIG_TTL_MS = 5 * 60_000;
const QUOTE_TTL_MS = 15_000;
const QUOTE_STALE_MS = 45_000;
const CUSTOMER_TTL_MS = 60_000;
const INTENT_TTL_MS = 4 * 60_000;
const MOBILE_BREAKPOINT_PX = 760;

const RECEIVE_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const TARGET_NETWORKS: ReadonlyMap<string, CryptoNetwork> = new Map<string, CryptoNetwork>([
  ['eip155:8453', 'base'],
  ['eip155:84532', 'base'],
  ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana'],
  ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', 'solana'],
]);

const NEUTRAL_SECURITY_MESSAGE =
  "This payment couldn't be completed. Try a different payment method or contact your bank.";
const CARD_NOT_SUPPORTED_MESSAGE =
  "This card can't be used for this purchase. Try Apple Pay, Google Pay, a debit card, or a bank account.";
const INSUFFICIENT_FUNDS_MESSAGE =
  'Your card has insufficient funds or hit a spending limit. Try a smaller pack or another payment method.';
const SCA_REQUIRED_MESSAGE =
  'Your bank needs to confirm this payment. Retry and approve the prompt in your banking app, or use Apple Pay or Google Pay.';
const SOFT_DECLINE_MESSAGE =
  'Your bank declined this payment. Try again, switch to Apple Pay or Google Pay, or use a different card.';
const TRANSIENT_ISSUER_MESSAGE =
  'Your bank could not process this payment right now. Please try again shortly or use a different card.';
const INVALID_CARD_DETAILS_MESSAGE =
  'Check your card number, expiry date, security code, and postal code, then try again.';
const BANK_DECLINE_MESSAGE =
  "This bank account couldn't be used. Switch to a different bank account or pay with a card.";
const IDENTITY_REQUIRED_MESSAGE = 'Additional identity details are required to complete this purchase.';
const OWNERSHIP_REQUIRED_MESSAGE = 'Additional account confirmation is required. Please try again.';
const UNAVAILABLE_OPTION_MESSAGE = 'Card checkout is unavailable for this option.';
const QUOTE_EXPIRED_MESSAGE = 'The price quote expired. Review the updated total and try again.';
const SERVICE_UNAVAILABLE_MESSAGE = 'Card checkout is temporarily unavailable. Please try again shortly.';
const MERCHANT_UNCONFIGURED_MESSAGE = 'Card checkout is currently unavailable.';

export const ERROR_MESSAGES: ReadonlyMap<string, string> = new Map<string, string>([
  // Core backend, store, bridge, router & client codes
  ['access_denied', 'Account authorization is required to continue.'],
  ['amount_mismatch', 'Payment amount does not match the prepared order.'],
  ['auth_required', 'Sign in to your checkout account to continue.'],
  ['authority_unavailable', SERVICE_UNAVAILABLE_MESSAGE],
  ['authorization_expired', 'Your payment authorization expired. Please retry.'],
  ['authorization_required', 'Approve your payment authorization before paying.'],
  ['balance_unavailable', 'Unable to read your credit balance right now. Please try again.'],
  ['bank_account_declined', BANK_DECLINE_MESSAGE],
  ['bank_institution_block', BANK_DECLINE_MESSAGE],
  ['channel_busy', 'Payment is currently being processed. Please retry shortly.'],
  ['channel_mismatch', 'Payment details do not match this order. Please retry.'],
  ['channel_verification_unavailable', SERVICE_UNAVAILABLE_MESSAGE],
  ['checkout_abandoned', 'Checkout was cancelled before payment completed.'],
  ['conflict', 'This payment request conflicts with an active order. Please retry.'],
  ['corrupted_state', 'Payment state could not be loaded. Start a new checkout.'],
  ['credit_unavailable', 'Card checkout is temporarily unavailable for this account.'],
  ['customer_ineligible', 'Card checkout is not available for this account.'],
  ['deposit_failed', 'Credit top-up could not be completed. Please try again.'],
  ['deposit_in_progress', 'Your top-up is already being processed. Please wait a moment.'],
  ['deposit_not_confirmed', 'Payment is still confirming. Click Check Again shortly.'],
  ['deposit_tx_failed', 'Credit delivery did not complete. Please retry.'],
  ['deposit_unavailable', 'Credit delivery is temporarily unavailable. Please try again shortly.'],
  ['escrow_unavailable', SERVICE_UNAVAILABLE_MESSAGE],
  ['event_in_progress', 'Payment update is already being processed. Please wait.'],
  ['forbidden', 'This account cannot access the requested payment.'],
  ['idempotency_conflict', 'This payment attempt already exists with different details. Start a new checkout.'],
  ['identity_document_required', 'Photo ID verification is required to complete this purchase.'],
  ['identity_verification_required', IDENTITY_REQUIRED_MESSAGE],
  ['insufficient_balance', 'Insufficient balance for this purchase.'],
  ['internal_error', 'Card checkout could not be completed. Please try again.'],
  ['invalid_amount', 'The requested amount is outside supported card checkout limits.'],
  ['invalid_authorization', 'Payment authorization details are invalid. Please retry.'],
  ['invalid_balance', 'Unable to read your credit balance. Please try again.'],
  ['invalid_channel', 'Payment configuration is invalid. Please retry.'],
  ['invalid_customer', 'Unable to load your verification profile. Please retry.'],
  ['invalid_deposit_signature', 'Payment authorization signature could not be verified. Please retry.'],
  ['invalid_deposit_transfer', 'Payment transfer did not match the expected amount.'],
  ['invalid_memo', 'Payment reference could not be verified. Please retry.'],
  ['invalid_mode', 'Selected payment mode is not supported.'],
  ['invalid_network', UNAVAILABLE_OPTION_MESSAGE],
  ['invalid_payment_method', 'This saved payment method is no longer available. Please select another payment method.'],
  ['invalid_proof', 'Account confirmation could not be verified. Please retry.'],
  ['invalid_quote', 'Price quote could not be loaded. Please try again.'],
  ['invalid_request', 'Invalid payment request parameters. Check your details and try again.'],
  ['invalid_response', 'Unexpected response from payment service. Please retry.'],
  ['invalid_session', 'Card checkout could not be initialized. Please retry.'],
  ['invalid_signature', 'Account signature could not be verified. Please try again.'],
  ['invalid_state', 'This payment can no longer be updated. Start a new checkout.'],
  ['invalid_tx_hash', 'Payment confirmation reference is invalid. Please retry.'],
  ['invalid_wallet', 'Destination account address is invalid.'],
  ['invalid_webhook', 'Payment notification payload was invalid.'],
  ['limit_exceeded', 'This purchase exceeds your current card checkout limit.'],
  ['lock_timeout', 'Payment is currently being processed. Please retry shortly.'],
  ['mode_mismatch', 'Payment environment does not match the active network mode.'],
  ['network_inactive', UNAVAILABLE_OPTION_MESSAGE],
  ['network_mismatch', 'Switch to the matching network before completing checkout.'],
  ['nonce_busy', 'Payment is currently being processed. Please retry shortly.'],
  ['nonce_replayed', 'This authorization has already been used. Start a new checkout.'],
  ['not_found', 'Payment record was not found. Start a new checkout.'],
  ['onramp_not_configured', MERCHANT_UNCONFIGURED_MESSAGE],
  ['onramp_unavailable', SERVICE_UNAVAILABLE_MESSAGE],
  ['payment_rejected', 'Your card payment could not be processed. Check your card details and try again.'],
  ['pending_withdrawal', 'Your account has a pending withdrawal. Finish or cancel it before topping up.'],
  ['quote_expired', QUOTE_EXPIRED_MESSAGE],
  ['rate_limit', 'Too many payment requests. Please wait a moment and try again.'],
  ['rate_limited', 'Too many payment requests. Please wait a moment and try again.'],
  ['reconsent_required', 'Please sign in again to refresh your checkout authorization.'],
  ['region_unsupported', 'Card checkout is not available in your region.'],
  ['rpc_unavailable', SERVICE_UNAVAILABLE_MESSAGE],
  ['sdk_unavailable', 'Card checkout could not load. Check your connection and try again.'],
  ['session_busy', 'Payment is currently updating. Please retry in a moment.'],
  ['session_pending_commit', 'Payment is still initializing. Please retry shortly.'],
  ['session_timeout', 'Payment confirmation is taking longer than expected. Click Check Again shortly.'],
  ['settlement_pending', 'Payment is still settling. Please wait a moment.'],
  ['signature_rejected', 'Authorization request was cancelled.'],
  ['store_unavailable', 'Payment service storage is temporarily unavailable. Please retry shortly.'],
  ['tx_already_credited', 'This payment has already been credited.'],
  ['tx_expired', 'Payment confirmation expired. Please retry.'],
  ['tx_not_found', 'Payment is still confirming. Retry shortly.'],
  ['unauthorized', 'Sign in with your account to continue.'],
  ['unsupported_network', UNAVAILABLE_OPTION_MESSAGE],
  ['user_has_reached_max_verification_attempts', 'Verification could not be completed for this account.'],
  ['wallet_not_ready', 'Your account cannot sign this confirmation right now. Reconnect or try again.'],
  ['wallet_not_registered', 'Additional account confirmation is required before checkout.'],
  ['wallet_ownership_challenge_required', OWNERSHIP_REQUIRED_MESSAGE],
  ['wallet_ownership_required', OWNERSHIP_REQUIRED_MESSAGE],
  ['wallet_ownership_verification_required', OWNERSHIP_REQUIRED_MESSAGE],
  ['zerohash_api_error', SERVICE_UNAVAILABLE_MESSAGE],

  // Strict security non-disclosure card decline codes (NEVER reveal reason)
  ['fraudulent', NEUTRAL_SECURITY_MESSAGE],
  ['lost_card', NEUTRAL_SECURITY_MESSAGE],
  ['stolen_card', NEUTRAL_SECURITY_MESSAGE],
  ['pickup_card', NEUTRAL_SECURITY_MESSAGE],
  ['merchant_blacklist', NEUTRAL_SECURITY_MESSAGE],
  ['security_violation', NEUTRAL_SECURITY_MESSAGE],

  // Card decline & issuer response codes
  ['card_not_supported', CARD_NOT_SUPPORTED_MESSAGE],
  ['transaction_not_allowed', CARD_NOT_SUPPORTED_MESSAGE],
  ['restricted_card', CARD_NOT_SUPPORTED_MESSAGE],
  ['insufficient_funds', INSUFFICIENT_FUNDS_MESSAGE],
  ['withdrawal_count_limit_exceeded', INSUFFICIENT_FUNDS_MESSAGE],
  ['card_velocity_exceeded', INSUFFICIENT_FUNDS_MESSAGE],
  ['authentication_required', SCA_REQUIRED_MESSAGE],
  ['payment_canceled', SCA_REQUIRED_MESSAGE],
  ['expired_card', INVALID_CARD_DETAILS_MESSAGE],
  ['incorrect_cvc', INVALID_CARD_DETAILS_MESSAGE],
  ['incorrect_number', INVALID_CARD_DETAILS_MESSAGE],
  ['incorrect_zip', INVALID_CARD_DETAILS_MESSAGE],
  ['invalid_expiry_month', INVALID_CARD_DETAILS_MESSAGE],
  ['invalid_expiry_year', INVALID_CARD_DETAILS_MESSAGE],
  ['invalid_cvc', INVALID_CARD_DETAILS_MESSAGE],
  ['do_not_honor', SOFT_DECLINE_MESSAGE],
  ['generic_decline', SOFT_DECLINE_MESSAGE],
  ['call_issuer', SOFT_DECLINE_MESSAGE],
  ['card_declined', SOFT_DECLINE_MESSAGE],
  ['issuer_not_available', TRANSIENT_ISSUER_MESSAGE],
  ['processing_error', TRANSIENT_ISSUER_MESSAGE],
  ['try_again_later', TRANSIENT_ISSUER_MESSAGE],
  ['reenter_transaction', TRANSIENT_ISSUER_MESSAGE],

  // Complete Stripe crypto_onramp_* parity (all 55 codes)
  ['crypto_onramp_amount_above_maximum', 'The requested amount exceeds your current purchase limit.'],
  ['crypto_onramp_amount_below_minimum', 'The requested amount is below the minimum purchase limit.'],
  ['crypto_onramp_bank_account_declined', BANK_DECLINE_MESSAGE],
  ['crypto_onramp_bank_institution_block', BANK_DECLINE_MESSAGE],
  ['crypto_onramp_conflicting_source_total_amount_parameters', 'The requested amount parameters are invalid.'],
  ['crypto_onramp_consumer_wallet_doesnt_exist', 'Additional account confirmation is required before checkout.'],
  ['crypto_onramp_count_limit_exceeded', 'You have reached the maximum number of recent purchases.'],
  ['crypto_onramp_currency_not_available_in_region', 'Selected currency is unavailable for your region.'],
  ['crypto_onramp_customer_kyc_incomplete', IDENTITY_REQUIRED_MESSAGE],
  ['crypto_onramp_daily_limit_exceeded', 'This purchase exceeds your daily card checkout limit.'],
  ['crypto_onramp_destination_amount_too_high', 'The requested amount exceeds your current purchase limit.'],
  ['crypto_onramp_destination_amount_too_low', 'The requested amount is below the minimum purchase limit.'],
  ['crypto_onramp_disabled', MERCHANT_UNCONFIGURED_MESSAGE],
  ['crypto_onramp_fee_subsidy_unavailable', 'This pricing option is unavailable.'],
  ['crypto_onramp_headless_invalid_amount', 'The requested amount is outside supported card checkout limits.'],
  ['crypto_onramp_invalid_customer', 'Your checkout sign-in expired. Please sign in again.'],
  ['crypto_onramp_invalid_destination_currency', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_invalid_destination_network', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_invalid_merchant_configuration', MERCHANT_UNCONFIGURED_MESSAGE],
  ['crypto_onramp_invalid_payment_method', CARD_NOT_SUPPORTED_MESSAGE],
  ['crypto_onramp_invalid_payment_token', 'This saved payment method is no longer available. Please select another payment method.'],
  ['crypto_onramp_invalid_settlement_speed', 'The requested payment speed is unavailable.'],
  ['crypto_onramp_invalid_source_currency', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_invalid_wallet_address', 'The destination account address is invalid.'],
  ['crypto_onramp_lifetime_limit_exceeded', 'This purchase exceeds your account purchase limit.'],
  ['crypto_onramp_limit_exceeded', 'This purchase exceeds your current card checkout limit.'],
  ['crypto_onramp_mandate_required', 'Bank payment confirmation is required to continue.'],
  ['crypto_onramp_max_payment_methods_reached', 'You have reached the maximum number of saved payment methods. Remove an old card and try again.'],
  ['crypto_onramp_merchant_not_properly_setup', MERCHANT_UNCONFIGURED_MESSAGE],
  ['crypto_onramp_missing_document_verification', 'Photo ID verification is required to complete this purchase.'],
  ['crypto_onramp_missing_identity_verification', IDENTITY_REQUIRED_MESSAGE],
  ['crypto_onramp_missing_kyc_information', IDENTITY_REQUIRED_MESSAGE],
  ['crypto_onramp_missing_minimum_identity_verification', IDENTITY_REQUIRED_MESSAGE],
  ['crypto_onramp_missing_source_total_amount_parameters', 'The requested amount parameters are incomplete.'],
  ['crypto_onramp_missing_tax_attestation', IDENTITY_REQUIRED_MESSAGE],
  ['crypto_onramp_monthly_limit_exceeded', 'This purchase exceeds your monthly card checkout limit.'],
  ['crypto_onramp_payment_method_not_supported', CARD_NOT_SUPPORTED_MESSAGE],
  ['crypto_onramp_quote_expired', QUOTE_EXPIRED_MESSAGE],
  ['crypto_onramp_quote_invalid_destination_currencies_and_networks', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_service_error', SERVICE_UNAVAILABLE_MESSAGE],
  ['crypto_onramp_session_error', QUOTE_EXPIRED_MESSAGE],
  ['crypto_onramp_source_amount_too_high', 'The requested amount exceeds your current purchase limit.'],
  ['crypto_onramp_source_amount_too_low', 'The requested amount is below the minimum purchase limit.'],
  ['crypto_onramp_transaction_blocked', 'Card checkout is currently unavailable for this account.'],
  ['crypto_onramp_unsupportable_customer', 'Card checkout is not available for this account.'],
  ['crypto_onramp_unsupported', 'Card checkout is not available in your region.'],
  ['crypto_onramp_unsupported_country', 'Card checkout is not available in your region.'],
  ['crypto_onramp_unsupported_destination_currency', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_unsupported_destination_network', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_unsupported_source_currency', UNAVAILABLE_OPTION_MESSAGE],
  ['crypto_onramp_verification_error', 'Identity verification could not be completed. Please review your details and try again.'],
  ['crypto_onramp_wallet_address_not_supported', 'The destination account address is not supported.'],
  ['crypto_onramp_wallet_ownership_verification_required', OWNERSHIP_REQUIRED_MESSAGE],
  ['crypto_onramp_weekly_limit_exceeded', 'This purchase exceeds your weekly card checkout limit.'],
  ['crypto_onramp_yearly_limit_exceeded', 'This purchase exceeds your annual card checkout limit.'],
]);

// ============================================================================
// Module-level caches, inflight deduplication, & coordinator singleton
// ============================================================================

let configCache: Entry<Config> | null = null;
let configInflight: Promise<Config> | null = null;

const quoteCache = new Map<string, Entry<Quote>>();
const quoteInflight = new Map<string, Promise<Quote>>();

const customerCache = new Map<string, Entry<Profile>>();
const customerInflight = new Map<string, Promise<Profile>>();

const intentCache = new Map<string, Entry<Intent>>();
const intentInflight = new Map<string, Promise<Intent>>();

let scriptPromise: Promise<Initializer> | null = null;
let coordinatorKey: string | null = null;
let coordinatorResolved: Coordinator | null = null;
let coordinatorPromise: Promise<Coordinator> | null = null;
const authedCoordinators = new Set<string>();
const appearanceCache = new Map<string, Appearance>();

export function resetOnrampState(): void {
  configCache = null;
  configInflight = null;
  quoteCache.clear();
  quoteInflight.clear();
  customerCache.clear();
  customerInflight.clear();
  intentCache.clear();
  intentInflight.clear();
  scriptPromise = null;
  coordinatorKey = null;
  coordinatorResolved = null;
  coordinatorPromise = null;
  authedCoordinators.clear();
  appearanceCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHexCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70);
}

function hasHexPrefix(value: string): boolean {
  return value.length >= 2 && value[0] === '0' && (value[1] === 'x' || value[1] === 'X');
}

function isFixedHex(value: unknown, byteLength: number): value is `0x${string}` {
  if (typeof value !== 'string') return false;
  if (value.length !== 2 + byteLength * 2 || !hasHexPrefix(value)) return false;
  for (let i = 2; i < value.length; i += 1) {
    if (!isHexCharCode(value.charCodeAt(i))) return false;
  }
  return true;
}

function isVariableHex(value: unknown, minBytes: number): value is `0x${string}` {
  if (typeof value !== 'string') return false;
  if (value.length < 2 + minBytes * 2 || value.length % 2 !== 0 || !hasHexPrefix(value)) return false;
  for (let i = 2; i < value.length; i += 1) {
    if (!isHexCharCode(value.charCodeAt(i))) return false;
  }
  return true;
}

function normalizeScope(userAddress?: string | null): string {
  const trimmed = (userAddress ?? '').trim();
  if (!trimmed) return 'anon';
  return hasHexPrefix(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function quoteKey(network: string, destinationAmount: string, sourceCurrency?: string): string {
  const trimmed = destinationAmount.trim();
  const parsed = Number.parseFloat(trimmed);
  const normAmount = Number.isFinite(parsed) ? parsed.toFixed(2) : trimmed;
  return `${network}|${normAmount}|${(sourceCurrency ?? 'usd').trim().toLowerCase()}`;
}

function customerKey(
  userAddress?: string | null,
  network?: string | null,
  walletAddress?: string | null,
): string {
  const scope = normalizeScope(userAddress);
  const net = stripeNetwork(network) ?? 'default';
  const wallet = (walletAddress ?? '').trim();
  const normWallet = wallet ? (hasHexPrefix(wallet) ? wallet.toLowerCase() : wallet) : '';
  return `${scope}|${net}|${normWallet}`;
}

function intentKey(email: string, userAddress?: string | null): string {
  return `${normalizeScope(userAddress)}|${email.trim().toLowerCase()}`;
}

function authedKey(publishableKey: string, userAddress?: string | null): string {
  return `${publishableKey}|${normalizeScope(userAddress)}`;
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function getCardProvider(): Provider {
  return 'stripe';
}

export function stripeNetwork(network: string | null | undefined): CryptoNetwork | null {
  if (!network) return null;
  return TARGET_NETWORKS.get(network) ?? null;
}

export function isAuthFault(cause: unknown): boolean {
  return cause instanceof Fault && (cause.code.toLowerCase() === 'auth_required' || cause.status === 401);
}

export function isDocumentRequiredFault(cause: unknown): boolean {
  return cause instanceof Fault && cause.code.toLowerCase() === 'identity_document_required';
}

export function isCoordinatorAuthError(cause: unknown): boolean {
  if (isAuthFault(cause)) return true;
  if (cause instanceof Fault) {
    const lower = cause.code.trim().toLowerCase();
    if (lower === 'crypto_onramp_invalid_customer' || lower === 'reconsent_required' || lower === 'unauthorized') {
      return true;
    }
  }
  if (isRecord(cause)) {
    const nested = isRecord(cause.error) ? cause.error : null;
    const codes = [cause.code, nested?.code]
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase());
    if (
      codes.some(
        (code) =>
          code === 'auth_required' ||
          code === 'unauthorized' ||
          code === 'unauthenticated' ||
          code === 'crypto_onramp_invalid_customer' ||
          code === 'reconsent_required',
      )
    ) {
      return true;
    }
    if (cause.status === 401 || nested?.status === 401) return true;
  }
  const msg =
    cause instanceof Error
      ? cause.message
      : isRecord(cause) && typeof cause.message === 'string'
        ? cause.message
        : isRecord(cause) && isRecord(cause.error) && typeof cause.error.message === 'string'
          ? cause.error.message
          : '';
  const lower = msg.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('unauthenticated') ||
    lower.includes('not authenticated') ||
    lower.includes('consumer_session') ||
    lower.includes('crypto_onramp_invalid_customer') ||
    lower.includes('must authenticate') ||
    lower.includes('authentication required')
  );
}

function lookupErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return ERROR_MESSAGES.get(key) ?? null;
}

export function cleanError(cause: unknown, fallback = 'Card checkout could not be completed.'): string {
  if (cause instanceof Fault) {
    return lookupErrorCode(cause.code) ?? fallback;
  }
  if (isRecord(cause)) {
    const nested = isRecord(cause.error) ? cause.error : null;
    const candidates = [cause.decline_code, nested?.decline_code, cause.code, nested?.code];
    for (const candidate of candidates) {
      const mapped = lookupErrorCode(candidate);
      if (mapped) return mapped;
    }
    if (cause.code === 4001 || nested?.code === 4001 || cause.name === 'UserRejectedRequestError') {
      return ERROR_MESSAGES.get('signature_rejected') ?? fallback;
    }
  }
  return fallback;
}

export function sanitizeSessionError(
  lastError: string | null | undefined,
  fallback = 'Your card payment could not be completed. Please try again.',
): string {
  if (!lastError) return fallback;
  return lookupErrorCode(lastError) ?? fallback;
}

// ============================================================================
// Saved email & coordinator authentication state
// ============================================================================

export function readSavedOnrampEmail(userAddress?: string | null): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(`${SAVED_EMAIL_PREFIX}${normalizeScope(userAddress)}`);
    const trimmed = raw ? raw.trim() : '';
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function writeSavedOnrampEmail(email: string, userAddress?: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const trimmed = email.trim();
  if (!trimmed) return;
  try {
    window.localStorage.setItem(`${SAVED_EMAIL_PREFIX}${normalizeScope(userAddress)}`, trimmed);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export function clearSavedOnrampEmail(userAddress?: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(`${SAVED_EMAIL_PREFIX}${normalizeScope(userAddress)}`);
  } catch {
    // Ignore storage restrictions
  }
}

export function markCoordinatorAuthed(publishableKey: string, userAddress?: string | null): void {
  if (!publishableKey) return;
  authedCoordinators.add(authedKey(publishableKey, userAddress));
}

export function clearCoordinatorAuthed(publishableKey?: string | null, userAddress?: string | null): void {
  if (publishableKey) {
    authedCoordinators.delete(authedKey(publishableKey, userAddress));
    return;
  }
  if (!userAddress) {
    authedCoordinators.clear();
    return;
  }
  const suffix = `|${normalizeScope(userAddress)}`;
  for (const key of Array.from(authedCoordinators)) {
    if (key.endsWith(suffix)) {
      authedCoordinators.delete(key);
    }
  }
}

export function isCoordinatorAuthed(publishableKey: string, userAddress?: string | null): boolean {
  if (!publishableKey) return false;
  return authedCoordinators.has(authedKey(publishableKey, userAddress));
}

// ============================================================================
// API Transport & Cached Queries (#313 Sub-50ms Load)
// ============================================================================

function defaultCodeForStatus(status: number): string {
  if (status === 400) return 'invalid_request';
  if (status === 401) return 'unauthorized';
  if (status === 402) return 'insufficient_balance';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'onramp_unavailable';
  return 'payment_rejected';
}

async function onrampJson<T>(
  path: string,
  options?: {
    method?: 'GET' | 'POST' | 'DELETE';
    body?: unknown;
    userAddress?: string | null;
    signal?: AbortSignal;
  },
): Promise<T> {
  const method = options?.method ?? (options?.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = {};
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options?.userAddress) {
    headers['x-session-user-address'] = options.userAddress;
  }

  let response: Response;
  try {
    response = await api.fetch(`/api/onramp${path}`, {
      method,
      headers,
      ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof Fault) throw err;
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new Fault(
      ERROR_MESSAGES.get('onramp_unavailable') ?? SERVICE_UNAVAILABLE_MESSAGE,
      'onramp_unavailable',
      503,
      true,
    );
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const rawCode = isRecord(data) && typeof data.code === 'string' ? data.code.trim().toLowerCase() : '';
    const code = rawCode || defaultCodeForStatus(response.status);
    const retryable =
      isRecord(data) && typeof data.retryable === 'boolean'
        ? data.retryable
        : response.status === 409 || response.status === 429 || response.status >= 500;
    const message = ERROR_MESSAGES.get(code) ?? 'Card checkout could not be completed.';
    throw new Fault(message, code, response.status, retryable);
  }

  return data as T;
}

export function peekOnrampConfig(): Config | null {
  if (!configCache) return null;
  if (configCache.expiresAt <= Date.now()) {
    configCache = null;
    return null;
  }
  return configCache.value;
}

export function fetchOnrampConfig(signal?: AbortSignal): Promise<Config> {
  const cached = peekOnrampConfig();
  if (cached) return Promise.resolve(cached);
  if (!configInflight) {
    configInflight = onrampJson<Config>('/config', { method: 'GET' })
      .then((cfg) => {
        configCache = { value: cfg, expiresAt: Date.now() + CONFIG_TTL_MS };
        if (cfg.packs?.length && !readCachedCreditsConfig()?.packs?.length) {
          writeCachedCreditsConfig(cfg.mode === 'mainnet' ? 'live' : 'sandbox', cfg.packs);
        }
        return cfg;
      })
      .finally(() => {
        configInflight = null;
      });
  }
  return raceAbort(configInflight, signal);
}

export function peekOnrampQuote(
  input: {
    network: string;
    destinationAmount: string;
    sourceCurrency?: string;
  },
  options?: { allowStale?: boolean },
): Quote | null {
  const key = quoteKey(input.network, input.destinationAmount, input.sourceCurrency);
  const entry = quoteCache.get(key);
  if (!entry) return null;
  const now = Date.now();
  const staleUntil = entry.staleUntil ?? entry.expiresAt;
  if (staleUntil <= now) {
    quoteCache.delete(key);
    return null;
  }
  if (entry.expiresAt <= now) {
    return options?.allowStale ? entry.value : null;
  }
  return entry.value;
}

export function fetchOnrampQuote(
  input: { network: string; destinationAmount: string; sourceCurrency?: string },
  signal?: AbortSignal,
): Promise<Quote> {
  const key = quoteKey(input.network, input.destinationAmount, input.sourceCurrency);
  const cached = peekOnrampQuote(input);
  if (cached) return Promise.resolve(cached);

  let inflight = quoteInflight.get(key);
  if (!inflight) {
    const params = new URLSearchParams();
    params.set('network', input.network);
    params.set('destinationAmount', input.destinationAmount);
    if (input.sourceCurrency) params.set('sourceCurrency', input.sourceCurrency.trim().toLowerCase());
    inflight = onrampJson<Quote>(`/quote?${params.toString()}`, { method: 'GET' })
      .then((quote) => {
        const now = Date.now();
        const remoteExpiry =
          typeof quote.expiresAt === 'number' && Number.isFinite(quote.expiresAt)
            ? quote.expiresAt * 1000 - 5_000
            : now + QUOTE_TTL_MS;
        const expiresAt = Math.min(now + QUOTE_TTL_MS, Math.max(now + 2_000, remoteExpiry));
        const staleUntil = Math.max(expiresAt, now + QUOTE_STALE_MS);
        quoteCache.set(key, { value: quote, expiresAt, staleUntil });
        return quote;
      })
      .finally(() => {
        quoteInflight.delete(key);
      });
    quoteInflight.set(key, inflight);
  }
  return raceAbort(inflight, signal);
}

export function peekOnrampCustomer(
  userAddress?: string | null,
  options?: { network?: string | null; walletAddress?: string | null },
): Profile | null {
  const exactKey = customerKey(userAddress, options?.network, options?.walletAddress);
  const exact = customerCache.get(exactKey);
  if (exact && exact.expiresAt > Date.now()) return exact.value;
  if (exact) customerCache.delete(exactKey);

  // Fallback to any fresh cached customer entry for the same userAddress (same account, different wallet/network scope)
  const prefix = `${normalizeScope(userAddress)}|`;
  const now = Date.now();
  for (const [key, entry] of customerCache.entries()) {
    if (key.startsWith(prefix)) {
      if (entry.expiresAt > now) return entry.value;
      customerCache.delete(key);
    }
  }
  return null;
}

export function invalidateOnrampCustomer(userAddress?: string | null): void {
  if (!userAddress) {
    customerCache.clear();
    customerInflight.clear();
    return;
  }
  const prefix = `${normalizeScope(userAddress)}|`;
  for (const key of Array.from(customerCache.keys())) {
    if (key.startsWith(prefix)) customerCache.delete(key);
  }
  for (const key of Array.from(customerInflight.keys())) {
    if (key.startsWith(prefix)) customerInflight.delete(key);
  }
}

export function fetchOnrampCustomer(
  userAddress?: string | null,
  options?: {
    fresh?: boolean;
    network?: string | null;
    walletAddress?: string | null;
    signal?: AbortSignal;
  },
): Promise<Profile> {
  const key = customerKey(userAddress, options?.network, options?.walletAddress);
  if (!options?.fresh) {
    const hit = customerCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      return Promise.resolve(hit.value);
    }
    if (hit) customerCache.delete(key);
  } else {
    customerCache.delete(key);
  }

  let inflight = options?.fresh ? undefined : customerInflight.get(key);
  if (!inflight) {
    const params = new URLSearchParams();
    if (options?.fresh) params.set('fresh', '1');
    if (options?.network) params.set('network', options.network);
    if (options?.walletAddress) params.set('walletAddress', options.walletAddress);
    const qs = params.toString();
    const request = onrampJson<Profile>(qs ? `/customer?${qs}` : '/customer', {
      method: 'GET',
      userAddress,
    })
      .then((profile) => {
        customerCache.set(key, { value: profile, expiresAt: Date.now() + CUSTOMER_TTL_MS });
        if (profile.authenticated && profile.customer?.email) {
          writeSavedOnrampEmail(profile.customer.email, userAddress);
        }
        return profile;
      })
      .finally(() => {
        if (customerInflight.get(key) === request) {
          customerInflight.delete(key);
        }
      });
    inflight = request;
    customerInflight.set(key, request);
  }
  return raceAbort(inflight, options?.signal);
}

export function peekLinkIntent(email: string, userAddress?: string | null): Intent | null {
  const key = intentKey(email, userAddress);
  const entry = intentCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    intentCache.delete(key);
    return null;
  }
  return entry.value;
}

export function clearLinkIntentCache(userAddress?: string | null): void {
  if (!userAddress) {
    intentCache.clear();
    intentInflight.clear();
    return;
  }
  const prefix = `${normalizeScope(userAddress)}|`;
  for (const key of Array.from(intentCache.keys())) {
    if (key.startsWith(prefix)) intentCache.delete(key);
  }
  for (const key of Array.from(intentInflight.keys())) {
    if (key.startsWith(prefix)) intentInflight.delete(key);
  }
}

export function createLinkIntent(
  email: string,
  userAddress?: string | null,
  options?: { fresh?: boolean; signal?: AbortSignal },
): Promise<Intent> {
  const trimmed = email.trim();
  const key = intentKey(trimmed, userAddress);
  const fresh = options?.fresh === true;

  if (!fresh) {
    const cached = peekLinkIntent(trimmed, userAddress);
    if (cached) return Promise.resolve(cached);
    const inflight = intentInflight.get(key);
    if (inflight) return raceAbort(inflight, options?.signal);
  } else {
    intentCache.delete(key);
  }

  const request = onrampJson<Intent>('/link/intent', {
    method: 'POST',
    body: { email: trimmed },
    userAddress,
  })
    .then((intent) => {
      if (intent.exists && intent.authIntentId) {
        const remoteExpiry =
          typeof intent.expiresAt === 'number' && Number.isFinite(intent.expiresAt)
            ? intent.expiresAt * 1000 - 10_000
            : Date.now() + INTENT_TTL_MS;
        const expiresAt = Math.max(Date.now() + 5_000, Math.min(Date.now() + INTENT_TTL_MS, remoteExpiry));
        intentCache.set(key, { value: intent, expiresAt });
      }
      return intent;
    })
    .finally(() => {
      if (intentInflight.get(key) === request) {
        intentInflight.delete(key);
      }
    });

  if (!fresh) {
    intentInflight.set(key, request);
  }
  return raceAbort(request, options?.signal);
}

export async function exchangeLinkTokens(
  input: { authIntentId: string; customerId: string; email?: string },
  userAddress?: string | null,
): Promise<Exchange> {
  const result = await onrampJson<Exchange>('/link/exchange', {
    method: 'POST',
    body: input,
    userAddress,
  });
  if (input.email) {
    writeSavedOnrampEmail(input.email, userAddress);
  }
  clearLinkIntentCache(userAddress);
  invalidateOnrampCustomer(userAddress);
  return result;
}

export async function deletePaymentToken(
  tokenId: string,
  userAddress?: string | null,
): Promise<{ deleted: true }> {
  const res = await onrampJson<{ deleted: true }>(
    `/payment-tokens/${encodeURIComponent(tokenId)}`,
    {
      method: 'DELETE',
      userAddress,
    },
  );
  invalidateOnrampCustomer(userAddress);
  return res;
}

export function createOnrampSession(
  input: {
    purpose: Purpose;
    network: string;
    walletAddress?: string;
    destinationAmount: string;
    paymentToken: string;
    sourceCurrency?: string;
  },
  userAddress?: string | null,
): Promise<Prepared> {
  return onrampJson<Prepared>('/sessions', {
    method: 'POST',
    body: input,
    userAddress,
  });
}

export async function authorizeOnrampSession(
  sessionId: string,
  payload: Sweep | Svm,
  userAddress?: string | null,
): Promise<Session> {
  const res = await onrampJson<{ session: Session }>(
    `/sessions/${encodeURIComponent(sessionId)}/authorize`,
    {
      method: 'POST',
      body: payload,
      userAddress,
    },
  );
  return res.session;
}

export function checkoutOnrampSession(
  sessionId: string,
  mandate?: Mandate,
  userAddress?: string | null,
): Promise<Checkout> {
  return onrampJson<Checkout>(`/sessions/${encodeURIComponent(sessionId)}/checkout`, {
    method: 'POST',
    body: mandate ? { mandate } : {},
    userAddress,
  });
}

export async function fetchOnrampSession(
  sessionId: string,
  userAddress?: string | null,
  signal?: AbortSignal,
): Promise<Session> {
  const res = await onrampJson<{ session: Session }>(
    `/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'GET',
      userAddress,
      signal,
    },
  );
  return res.session;
}

// ============================================================================
// Direct Stripe Embedded Components Loader & Cached Appearance (R6-3)
// ============================================================================

function readSafeToken(styles: CSSStyleDeclaration | null, token: string): string | undefined {
  if (!styles) return undefined;
  const value = styles.getPropertyValue(token).trim();
  if (!value) return undefined;
  if (value.includes('var(') || value.includes('clamp(') || value.includes('calc(')) {
    return undefined;
  }
  return value;
}

export function buildAppearance(): Appearance {
  const isMobile =
    typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth < MOBILE_BREAKPOINT_PX;
  const cacheKey = isMobile ? 'mobile' : 'desktop';
  const cached = appearanceCache.get(cacheKey);
  if (cached) return cached;

  const styles =
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null;

  const colorPrimary = readSafeToken(styles, '--primary');
  const colorBackground = readSafeToken(styles, '--surface');
  const colorRaised = readSafeToken(styles, '--surface-raised');
  const colorText = readSafeToken(styles, '--text');
  const colorTextDim = readSafeToken(styles, '--text-dim');
  const colorTextSecondary = readSafeToken(styles, '--text-secondary');
  const colorTextMuted = readSafeToken(styles, '--text-muted');
  const colorDanger = readSafeToken(styles, '--error');
  const colorWarning = readSafeToken(styles, '--warning');
  const colorOnPrimary = readSafeToken(styles, '--bg');
  const colorBorder = readSafeToken(styles, '--border');
  const colorBorderBright = readSafeToken(styles, '--border-bright');
  const fontFamily = readSafeToken(styles, '--font-mono') ?? readSafeToken(styles, '--font-family');
  const borderRadius = readSafeToken(styles, '--radius-sm') ?? '4px';

  const variables: NonNullable<Appearance['variables']> = {
    ...(fontFamily ? { fontFamily } : {}),
    fontLineHeight: '1.35',
    fontSizeBase: isMobile ? '16px' : '14px',
    fontSizeSm: isMobile ? '14px' : '13px',
    fontSizeXs: '12px',
    spacingUnit: '4px',
    gridRowSpacing: '12px',
    gridColumnSpacing: '12px',
    borderRadius,
    buttonBorderRadius: borderRadius,
    ...(colorPrimary ? { colorPrimary, buttonColorBackground: colorPrimary, colorSuccess: colorPrimary } : {}),
    ...(colorOnPrimary ? { buttonColorText: colorOnPrimary, accessibleColorOnColorPrimary: colorOnPrimary } : {}),
    ...(colorBackground ? { colorBackground } : {}),
    ...(colorText ? { colorText, accessibleColorOnColorBackground: colorText } : {}),
    ...(colorTextSecondary ? { colorTextSecondary } : {}),
    ...(colorTextMuted ? { colorTextPlaceholder: colorTextMuted } : {}),
    ...(colorDanger ? { colorDanger } : {}),
    ...(colorWarning ? { colorWarning } : {}),
    ...(colorTextDim ? { iconColor: colorTextDim } : {}),
    ...(colorPrimary ? { iconHoverColor: colorPrimary } : {}),
    logoColor: 'light',
    tabLogoColor: 'light',
    tabLogoSelectedColor: 'light',
    blockLogoColor: 'light',
  };

  const rules: NonNullable<Appearance['rules']> = {};
  if (colorRaised || colorBorder || colorText) {
    rules['.Input'] = {
      ...(colorRaised ? { backgroundColor: colorRaised } : {}),
      ...(colorBorder ? { borderColor: colorBorder } : {}),
      ...(colorText ? { color: colorText } : {}),
      ...(isMobile ? { fontSize: '16px' } : {}),
    };
  }
  if (colorPrimary) {
    rules['.Input:focus'] = {
      borderColor: colorPrimary,
    };
  }
  if (colorRaised || colorBorderBright) {
    rules['.Tab'] = {
      ...(colorRaised ? { backgroundColor: colorRaised } : {}),
      ...(colorBorderBright ? { borderColor: colorBorderBright } : {}),
    };
  }

  const appearance: Appearance = {
    theme: 'night',
    labels: 'above',
    inputs: 'spaced',
    variables,
    ...(Object.keys(rules).length > 0 ? { rules } : {}),
    expressCheckoutOptions: {
      buttonHeight: 44,
      buttonTheme: {
        applePay: 'white-outline',
        googlePay: 'white',
      },
      buttonType: {
        applePay: 'top-up',
        googlePay: 'pay',
      },
      layout: {
        maxColumns: 2,
        maxRows: 1,
        overflow: 'auto',
      },
      paymentMethodOrder: ['apple_pay', 'google_pay'],
    },
  };

  appearanceCache.set(cacheKey, appearance);
  return appearance;
}

function getWindowInitializer(): Initializer | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as Window & { loadCryptoOnrampAndInitialize?: unknown })
    .loadCryptoOnrampAndInitialize;
  return typeof candidate === 'function' ? (candidate as Initializer) : null;
}

export function preloadEmbeddedScript(): Promise<Initializer> {
  const existing = getWindowInitializer();
  if (existing) return Promise.resolve(existing);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<Initializer>((resolve, reject) => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      reject(
        new Fault(
          ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
          'sdk_unavailable',
          503,
          true,
        ),
      );
      return;
    }

    const headOrBody = document.head || document.body;
    if (!headOrBody) {
      reject(
        new Fault(
          ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
          'sdk_unavailable',
          503,
          true,
        ),
      );
      return;
    }

    let script: HTMLScriptElement | null = null;
    const scripts = document.querySelectorAll('script[src]');
    for (let i = 0; i < scripts.length; i += 1) {
      const candidate = scripts[i];
      if (candidate instanceof HTMLScriptElement && candidate.src === EMBEDDED_SCRIPT_URL) {
        script = candidate;
        break;
      }
    }

    if (!script) {
      script = document.createElement('script');
      script.src = EMBEDDED_SCRIPT_URL;
      script.type = 'module';
      script.async = true;
      headOrBody.appendChild(script);
    }

    const onLoad = () => {
      const loaded = getWindowInitializer();
      if (loaded) {
        resolve(loaded);
      } else {
        scriptPromise = null;
        reject(
          new Fault(
            ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
            'sdk_unavailable',
            503,
            true,
          ),
        );
      }
    };

    const onError = () => {
      scriptPromise = null;
      reject(
        new Fault(
          ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
          'sdk_unavailable',
          503,
          true,
        ),
      );
    };

    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
  });

  return scriptPromise;
}

export function peekCoordinator(publishableKey?: string | null): Coordinator | null {
  if (!coordinatorResolved) return null;
  if (publishableKey && coordinatorKey !== publishableKey) return null;
  return coordinatorResolved;
}

export async function createCoordinator(publishableKey: string): Promise<Coordinator> {
  if (coordinatorResolved && coordinatorKey === publishableKey) {
    return coordinatorResolved;
  }
  if (coordinatorPromise && coordinatorKey === publishableKey) {
    return coordinatorPromise;
  }

  coordinatorKey = publishableKey;
  const boot = (async () => {
    const init = await preloadEmbeddedScript();
    const coordinator = await init(publishableKey, buildAppearance(), {
      locale: 'auto',
      betas: ['crypto_onramp_localization_beta_1'],
    });
    if (!coordinator) {
      throw new Fault(
        ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
        'sdk_unavailable',
        503,
        true,
      );
    }
    coordinatorResolved = coordinator;
    return coordinator;
  })().catch((err) => {
    if (coordinatorKey === publishableKey) {
      coordinatorPromise = null;
      coordinatorResolved = null;
    }
    throw err;
  });

  coordinatorPromise = boot;
  return boot;
}

export function warmOnramp(input: {
  userAddress?: string | null;
  network?: string | null;
  walletAddress?: string | null;
  prefetchIntent?: boolean;
  sdk?: boolean;
}): void {
  if (input.sdk) {
    // Kick off the Stripe Embedded Components ESM script download only on card-checkout intent
    void preloadEmbeddedScript().catch(() => {});
  }

  const configTask = fetchOnrampConfig().catch(() => null);
  const customerTask = input.userAddress
    ? fetchOnrampCustomer(input.userAddress, {
        network: input.network,
        walletAddress: input.walletAddress,
      }).catch(() => null)
    : Promise.resolve(null);

  void configTask.then((cfg) => {
    if (!cfg) return;
    if (input.sdk && cfg.publishableKey) {
      void createCoordinator(cfg.publishableKey).catch(() => {});
    }
    const net = input.network && stripeNetwork(input.network) ? input.network : cfg.networks[0];
    if (net && cfg.geo?.supported !== false) {
      const currency = cfg.geo?.sourceCurrency ?? 'usd';
      for (const pack of cfg.packs.slice(0, 3)) {
        void fetchOnrampQuote({
          network: net,
          destinationAmount: pack.usd,
          sourceCurrency: currency,
        }).catch(() => {});
      }
    }
  });

  if (input.prefetchIntent && input.userAddress) {
    const savedEmail = readSavedOnrampEmail(input.userAddress);
    if (savedEmail) {
      void configTask.then((cfg) => {
        if (!cfg?.publishableKey || cfg.geo?.supported === false) return;
        if (isCoordinatorAuthed(cfg.publishableKey, input.userAddress)) return;
        void createLinkIntent(savedEmail, input.userAddress).catch(() => {});
      });
    }
    void Promise.all([configTask, customerTask]).then(([cfg, profile]) => {
      if (!cfg?.publishableKey || cfg.geo?.supported === false) return;
      if (isCoordinatorAuthed(cfg.publishableKey, input.userAddress)) return;
      const email = profile?.customer?.email?.trim() || readSavedOnrampEmail(input.userAddress);
      if (!email || (savedEmail && email.toLowerCase() === savedEmail.toLowerCase())) return;
      void createLinkIntent(email, input.userAddress).catch(() => {});
    });
  }
}

// ============================================================================
// Cryptographic Signatures: EIP-3009 Base Sweep & Solana Delegate Sweep
// ============================================================================

export function normalizeCanonicalEcdsaSignature(signature: `0x${string}`): `0x${string}` {
  if (!isFixedHex(signature, 65)) {
    throw new Fault(
      ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid signature.',
      'invalid_signature',
      400,
      false,
    );
  }
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  let s = BigInt(`0x${signature.slice(66, 130)}`);
  let v = Number.parseInt(signature.slice(130, 132), 16);
  if (v === 0 || v === 1) {
    v += 27;
  } else if (v !== 27 && v !== 28) {
    throw new Fault(
      ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid recovery identifier.',
      'invalid_signature',
      400,
      false,
    );
  }
  if (r === 0n || s === 0n || s >= SECP256K1_N) {
    throw new Fault(
      ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid signature scalar.',
      'invalid_signature',
      400,
      false,
    );
  }
  if (s > SECP256K1_N_HALF) {
    s = SECP256K1_N - s;
    v = v === 27 ? 28 : 27;
  }
  const rHex = r.toString(16).padStart(64, '0');
  const sHex = s.toString(16).padStart(64, '0');
  const vHex = v.toString(16).padStart(2, '0');
  return `0x${rHex}${sHex}${vHex}`;
}

export async function signWalletOwnershipChallenge(input: {
  network: NetworkId;
  walletAddress: string;
  message: string;
  signer: Signer;
}): Promise<string> {
  const { network, walletAddress, message, signer } = input;
  const { account } = signer;

  if (isSolanaNetwork(network)) {
    if (isSolanaBrowserAccount(account) && account.address === walletAddress) {
      const hexSig = await account.signMessage({ message });
      const rawBytes = hexToBytes(hexSig);
      if (rawBytes.length !== 64) {
        throw new Fault(
          ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid Solana signature.',
          'invalid_signature',
          400,
          false,
        );
      }
      return getBase58Decoder().decode(rawBytes);
    }
    throw new Fault(
      ERROR_MESSAGES.get('wallet_not_ready') ?? 'Account cannot sign verification challenge.',
      'wallet_not_ready',
      400,
      false,
    );
  }

  if (isEvmNetwork(network)) {
    if (
      !account ||
      account.address.toLowerCase() !== walletAddress.toLowerCase() ||
      typeof account.signMessage !== 'function'
    ) {
      throw new Fault(
        ERROR_MESSAGES.get('wallet_not_ready') ?? 'Account signer is not ready.',
        'wallet_not_ready',
        400,
        false,
      );
    }
    return account.signMessage({ message });
  }

  throw new Fault(
    ERROR_MESSAGES.get('unsupported_network') ?? UNAVAILABLE_OPTION_MESSAGE,
    'unsupported_network',
    400,
    false,
  );
}

export async function signEip3009Authorization(input: {
  network: EvmNetworkId;
  channel: Evm;
  signer: Signer;
}): Promise<Sweep> {
  const { network, channel, signer } = input;
  const payerAccount = signer.account;
  const auth = channel.authorization;

  if (
    !payerAccount ||
    payerAccount.address.toLowerCase() !== auth.from.toLowerCase() ||
    typeof payerAccount.signTypedData !== 'function'
  ) {
    throw new Fault(
      ERROR_MESSAGES.get('wallet_not_ready') ?? 'Account signer is not ready.',
      'wallet_not_ready',
      400,
      false,
    );
  }
  if (!channel.token || !channel.tokenName || !channel.tokenVersion || !isFixedHex(auth.nonce, 32)) {
    throw new Fault(
      ERROR_MESSAGES.get('invalid_channel') ?? 'Missing authorization parameters.',
      'invalid_channel',
      400,
      false,
    );
  }

  const rawSig = await payerAccount.signTypedData({
    domain: {
      name: channel.tokenName,
      version: channel.tokenVersion,
      chainId: evmChainId(network),
      verifyingContract: getAddress(channel.token),
    },
    types: RECEIVE_AUTHORIZATION_TYPES,
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: getAddress(auth.from),
      to: getAddress(auth.to),
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce.toLowerCase() as `0x${string}`,
    },
  });

  if (!isVariableHex(rawSig, 65)) {
    throw new Fault(
      ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid authorization signature.',
      'invalid_signature',
      400,
      false,
    );
  }

  // Keep >65-byte ERC-6492 / smart-account signatures completely untouched; normalize 65-byte ECDSA.
  const signature = isFixedHex(rawSig, 65) ? normalizeCanonicalEcdsaSignature(rawSig) : rawSig;

  return {
    authorization: {
      from: getAddress(auth.from),
      to: getAddress(auth.to),
      value: BigInt(auth.value).toString(),
      validAfter: BigInt(auth.validAfter).toString(),
      validBefore: BigInt(auth.validBefore).toString(),
      nonce: auth.nonce.toLowerCase() as `0x${string}`,
    },
    signature,
  };
}

// ============================================================================
// Solana Canonical Deposit Proof & Delegate Approval
// ============================================================================

function orderedValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(orderedValue);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      out[key] = orderedValue(record[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(orderedValue(value));
}

export function buildSvmDepositProofMessage(input: {
  network: SolanaNetworkId;
  payer: string;
  channelId: string;
  amount: string;
  idempotencyKey: string;
  expiresAt: number;
}): string {
  return canonicalJson({
    action: 'svm-channel-deposit',
    amount: BigInt(input.amount).toString(),
    channelId: input.channelId.toLowerCase(),
    expiresAt: input.expiresAt,
    idempotencyKey: input.idempotencyKey,
    network: input.network,
    payer: input.payer,
  });
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function readSvmDelegate(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  owner: string;
  mint: string;
  delegate: string;
}): Promise<Delegate> {
  const rpc = createRpc(input.network, input.rpcUrl);
  const mintAddr = solanaAddress(input.mint);
  const tokenProgram = await readMintOwner(rpc, mintAddr);
  const sourceAta = await findAta({ owner: input.owner, mint: input.mint, tokenProgram });
  const data = await readAccountData(rpc, sourceAta, tokenProgram);

  if (!data || data.length < 165) {
    return {
      accountExists: false,
      delegateMatches: false,
      allowanceWei: 0n,
      balanceWei: 0n,
      tokenProgram,
      sourceAta,
    };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const balanceWei = view.getBigUint64(64, true);
  const delegateOption = view.getUint32(72, true);
  let delegateMatches = false;
  let allowanceWei = 0n;

  if (delegateOption === 1) {
    const encoder = getAddressEncoder();
    const expected = new Uint8Array(encoder.encode(solanaAddress(input.delegate)));
    const actual = data.subarray(76, 108);
    if (bytesEqual(actual, expected)) {
      delegateMatches = true;
      allowanceWei = view.getBigUint64(121, true);
    }
  }

  return {
    accountExists: true,
    delegateMatches,
    allowanceWei,
    balanceWei,
    tokenProgram,
    sourceAta,
  };
}

export async function ensureSvmDelegateApproved(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  walletAddress: string;
  assetAddress: string;
  channel: Escrow;
  signer: Signer;
  activate?: () => Promise<unknown>;
  assertCurrent: () => void;
}): Promise<void> {
  const { network, rpcUrl, walletAddress, assetAddress, channel, signer, activate, assertCurrent } = input;
  const requiredAmount = BigInt(channel.depositAtomics);

  const snap = await readSvmDelegate({
    network,
    rpcUrl,
    owner: walletAddress,
    mint: assetAddress,
    delegate: channel.escrowAddress,
  });
  assertCurrent();
  if (snap.accountExists && snap.delegateMatches && snap.allowanceWei >= requiredAmount) {
    return;
  }

  const support = await compose.x402.facilitator.supported();
  assertCurrent();
  const kind = requireSessionSupport(support, network);
  const feePayerRaw = kind.extra?.feePayer;
  if (typeof feePayerRaw !== 'string' || !feePayerRaw) {
    throw new Fault(
      ERROR_MESSAGES.get('deposit_unavailable') ?? 'Credit delivery is temporarily unavailable.',
      'deposit_unavailable',
      503,
      true,
    );
  }
  const feePayer = solanaAddress(feePayerRaw);

  let unsignedTransaction: string;
  if (isSolanaBrowserAccount(signer.account) && signer.account.address === walletAddress) {
    const browserAccount = signer.account;
    unsignedTransaction = await buildDirectSvmApproveTransaction({
      owner: walletAddress,
      usdcMint: assetAddress,
      amount: requiredAmount,
      feePayer,
      network,
      rpcUrl,
      signTransaction: async (bytes) => {
        assertCurrent();
        const signed = await browserAccount.signSolanaTransaction(bytes);
        assertCurrent();
        return signed;
      },
    });
  } else {
    const admin = signer.adminWallet?.getAccount();
    if (!admin) {
      throw new Fault(
        ERROR_MESSAGES.get('wallet_not_ready') ?? 'Account signer is not ready.',
        'wallet_not_ready',
        400,
        false,
      );
    }
    if (activate) {
      await activate();
      assertCurrent();
    }
    const swigConfigAddress = await deriveSwigConfigAddress(admin.address);
    assertCurrent();
    unsignedTransaction = await buildSwigApproveTransaction({
      swigConfigAddress,
      expectedWalletAddress: walletAddress,
      evmSignerAddress: admin.address,
      usdcMint: assetAddress,
      amount: requiredAmount,
      feePayer,
      network,
      rpcUrl,
      signMessage: async (bytes) => {
        assertCurrent();
        const signed = await admin.signMessage({ message: { raw: bytes } });
        assertCurrent();
        return signed;
      },
    });
  }

  assertCurrent();
  const relayed = await compose.svm.relay({ unsignedTransaction, network });
  assertCurrent();
  if (!relayed.confirmed && !relayed.signature) {
    throw new Fault(
      ERROR_MESSAGES.get('deposit_tx_failed') ?? 'Credit authorization could not be confirmed.',
      'deposit_tx_failed',
      502,
      true,
    );
  }
}

async function signSvmCanonicalPayload(input: {
  message: string;
  payer: string;
  account: Account | undefined;
  adminWallet?: SmartAccountAdminWallet;
}): Promise<{ kind: 'ed25519' | 'swig-secp256k1'; signature: string; swigConfigAddress?: string }> {
  if (isSolanaBrowserAccount(input.account) && input.account.address === input.payer) {
    const hexSig = await input.account.signMessage({ message: input.message });
    const raw = hexToBytes(hexSig);
    if (raw.length !== 64) {
      throw new Fault(
        ERROR_MESSAGES.get('invalid_signature') ?? 'Invalid signature.',
        'invalid_signature',
        400,
        false,
      );
    }
    return {
      kind: 'ed25519',
      signature: getBase58Decoder().decode(raw),
    };
  }

  const admin = input.adminWallet?.getAccount();
  if (!admin || typeof admin.signMessage !== 'function') {
    throw new Fault(
      ERROR_MESSAGES.get('wallet_not_ready') ?? 'Account signer is not ready.',
      'wallet_not_ready',
      400,
      false,
    );
  }

  const swigConfigAddress = await deriveSwigConfigAddress(admin.address);
  const rawSig = await admin.signMessage({ message: input.message });
  return {
    kind: 'swig-secp256k1',
    signature: normalizeCanonicalEcdsaSignature(rawSig),
    swigConfigAddress,
  };
}

export async function signSvmDepositAuthorization(input: {
  network: SolanaNetworkId;
  walletAddress: string;
  channel: Escrow;
  signer: Signer;
  nowSec?: number;
}): Promise<Svm> {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + PROOF_TTL_SECONDS;
  const depositMessage = buildSvmDepositProofMessage({
    network: input.network,
    payer: input.walletAddress,
    channelId: input.channel.channelId,
    amount: input.channel.depositAtomics,
    idempotencyKey: input.channel.idempotencyKey,
    expiresAt,
  });
  const signedDeposit = await signSvmCanonicalPayload({
    message: depositMessage,
    payer: input.walletAddress,
    account: input.signer.account,
    adminWallet: input.signer.adminWallet,
  });
  const depositProof: Proof = {
    kind: signedDeposit.kind,
    signature: signedDeposit.signature,
    expiresAt,
    ...(signedDeposit.swigConfigAddress ? { swigConfigAddress: signedDeposit.swigConfigAddress } : {}),
  };
  return { mode: 'svm-delegate', depositProof };
}
