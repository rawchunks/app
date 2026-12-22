import { api } from './api/client';
import { isMainnet } from './chain/registry';
import { credits as formatCredits, dollars as formatDollars } from './format';

export type CreditSource = 'promo' | 'card' | 'royalties';

export interface CreditSourceBucket {
  availableAtomics: string;
  reservedAtomics: string;
  spentAtomics: string;
  suspendedAtomics: string;
  canRedeem: boolean;
}

export interface CreditSources {
  promo: CreditSourceBucket;
  card: CreditSourceBucket;
  royalties: CreditSourceBucket;
}

export type CheckoutIntent = { kind: 'balance' };

export interface CreditPack {
  id: string;
  amountAtomics: string;
  usd: string;
  credits?: number;
  amountCents?: number;
  label?: string;
}

export interface CreditPromoStatus {
  eligible: boolean;
  claimed: boolean;
  remaining: number;
  maxClaims: number;
  amountAtomics: string;
  availableAtomics?: string;
  allocatedAtomics?: string;
  reservedAtomics?: string;
  spentAtomics?: string;
  reason?: 'claimed' | 'identity_required' | 'exhausted';
}

export interface CreditBalance {
  availableAtomics: string;
  totalAvailableAtomics: string;
  allocatedAtomics: string;
  reservedAtomics: string;
  spentAtomics: string;
  suspendedAtomics: string;
  sources: CreditSources;
  packs: CreditPack[];
  environment: 'sandbox' | 'live';
  promo?: CreditPromoStatus;
}

export interface CreditsRequestOptions {
  userAddress?: string | null;
  authToken?: string | null;
}

export const MAINNET_MODE = isMainnet();

const FORBIDDEN_VENDOR_TERMS = [
  'stripe',
  'neon',
  'thirdweb',
  'valkey',
  'compose.market',
] as const;

const INTERNAL_ERROR_TERMS = [
  'postgres',
  'econnrefused',
  'enotfound',
  'etimedout',
  'syntax error',
  'relation "',
  'column "',
] as const;

export function parseAtomics(value: unknown): bigint {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0n;
    return BigInt(Math.floor(value));
  }
  if (typeof value !== 'string') return 0n;
  const trimmed = value.trim();
  if (!trimmed) return 0n;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return 0n;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

export function sanitizePaymentError(
  cause: unknown,
  fallback = 'Payment request failed. Please try again.',
): string {
  let raw = '';
  if (typeof cause === 'string') {
    raw = cause;
  } else if (cause instanceof Error) {
    raw = cause.message;
  } else if (cause && typeof cause === 'object') {
    const record = cause as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) {
      raw = record.message;
    } else if (typeof record.error === 'string' && record.error.trim()) {
      raw = record.error;
    } else if (record.error && typeof record.error === 'object') {
      const nested = record.error as Record<string, unknown>;
      if (typeof nested.message === 'string' && nested.message.trim()) {
        raw = nested.message;
      }
    }
  }
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  for (const term of FORBIDDEN_VENDOR_TERMS) {
    if (lower.includes(term)) return fallback;
  }
  for (const term of INTERNAL_ERROR_TERMS) {
    if (lower.includes(term)) return fallback;
  }
  return trimmed;
}

function emptyBucket(canRedeem: boolean): CreditSourceBucket {
  return {
    availableAtomics: '0',
    reservedAtomics: '0',
    spentAtomics: '0',
    suspendedAtomics: '0',
    canRedeem,
  };
}

function normalizeBucket(
  raw: Partial<CreditSourceBucket> | null | undefined,
  canRedeem: boolean,
  fallbackAvailable = '0',
  fallbackReserved = '0',
  fallbackSpent = '0',
  fallbackSuspended = '0',
): CreditSourceBucket {
  return {
    availableAtomics: parseAtomics(raw?.availableAtomics ?? fallbackAvailable).toString(),
    reservedAtomics: parseAtomics(raw?.reservedAtomics ?? fallbackReserved).toString(),
    spentAtomics: parseAtomics(raw?.spentAtomics ?? fallbackSpent).toString(),
    suspendedAtomics: parseAtomics(raw?.suspendedAtomics ?? fallbackSuspended).toString(),
    canRedeem,
  };
}

export const zeroCredits: CreditBalance = {
  availableAtomics: '0',
  totalAvailableAtomics: '0',
  allocatedAtomics: '0',
  reservedAtomics: '0',
  spentAtomics: '0',
  suspendedAtomics: '0',
  sources: {
    promo: emptyBucket(false),
    card: emptyBucket(false),
    royalties: emptyBucket(true),
  },
  packs: [],
  environment: MAINNET_MODE ? 'live' : 'sandbox',
};

export function isPromoEligible(
  promo: CreditPromoStatus | undefined,
  hasAccount = false,
): boolean {
  if (!promo || promo.claimed || promo.remaining <= 0) return false;
  return Boolean(promo.eligible) || !hasAccount || promo.reason === 'identity_required';
}

export function parseCreditBalance(
  raw: Partial<CreditBalance> | null | undefined,
  fallbackEnv: 'sandbox' | 'live' = zeroCredits.environment,
): CreditBalance {
  const hasExplicitSources = Boolean(raw?.sources && typeof raw.sources === 'object');
  const promoBucket = normalizeBucket(
    raw?.sources?.promo,
    false,
    raw?.promo?.availableAtomics ?? '0',
    raw?.promo?.reservedAtomics ?? '0',
    raw?.promo?.spentAtomics ?? '0',
    '0',
  );
  const cardBucket = normalizeBucket(
    raw?.sources?.card,
    false,
    hasExplicitSources ? '0' : (raw?.availableAtomics ?? '0'),
    hasExplicitSources ? '0' : (raw?.reservedAtomics ?? '0'),
    hasExplicitSources ? '0' : (raw?.spentAtomics ?? '0'),
    hasExplicitSources ? '0' : (raw?.suspendedAtomics ?? '0'),
  );
  const royaltiesBucket = normalizeBucket(raw?.sources?.royalties, true);

  const summedAvailable =
    parseAtomics(promoBucket.availableAtomics) +
    parseAtomics(cardBucket.availableAtomics) +
    parseAtomics(royaltiesBucket.availableAtomics);
  const summedReserved =
    parseAtomics(promoBucket.reservedAtomics) +
    parseAtomics(cardBucket.reservedAtomics) +
    parseAtomics(royaltiesBucket.reservedAtomics);
  const summedSpent =
    parseAtomics(promoBucket.spentAtomics) +
    parseAtomics(cardBucket.spentAtomics) +
    parseAtomics(royaltiesBucket.spentAtomics);
  const summedSuspended =
    parseAtomics(promoBucket.suspendedAtomics) +
    parseAtomics(cardBucket.suspendedAtomics) +
    parseAtomics(royaltiesBucket.suspendedAtomics);

  const explicitTotal = raw?.totalAvailableAtomics !== undefined ? parseAtomics(raw.totalAvailableAtomics) : null;
  const totalAvailable =
    hasExplicitSources || explicitTotal === null
      ? summedAvailable
      : explicitTotal > summedAvailable
        ? explicitTotal
        : summedAvailable;

  return {
    availableAtomics: totalAvailable.toString(),
    totalAvailableAtomics: totalAvailable.toString(),
    allocatedAtomics: parseAtomics(raw?.allocatedAtomics ?? '0').toString(),
    reservedAtomics: (hasExplicitSources ? summedReserved : parseAtomics(raw?.reservedAtomics ?? summedReserved.toString())).toString(),
    spentAtomics: (hasExplicitSources ? summedSpent : parseAtomics(raw?.spentAtomics ?? summedSpent.toString())).toString(),
    suspendedAtomics: (hasExplicitSources ? summedSuspended : parseAtomics(raw?.suspendedAtomics ?? summedSuspended.toString())).toString(),
    sources: {
      promo: promoBucket,
      card: cardBucket,
      royalties: royaltiesBucket,
    },
    packs: Array.isArray(raw?.packs) ? raw.packs : [],
    environment: raw?.environment === 'live' ? 'live' : raw?.environment === 'sandbox' ? 'sandbox' : fallbackEnv,
    ...(raw?.promo ? { promo: raw.promo } : {}),
  };
}

export function getNeonCreditsBreakdown(
  credits: Partial<CreditBalance> | null | undefined,
): { promo: bigint; card: bigint; royalties: bigint; total: bigint } {
  if (!credits) return { promo: 0n, card: 0n, royalties: 0n, total: 0n };
  const hasExplicitSources = Boolean(credits.sources && typeof credits.sources === 'object');
  const promo = parseAtomics(credits.sources?.promo?.availableAtomics ?? credits.promo?.availableAtomics);
  const card = parseAtomics(
    credits.sources?.card?.availableAtomics ?? (hasExplicitSources ? '0' : credits.availableAtomics),
  );
  const royalties = parseAtomics(credits.sources?.royalties?.availableAtomics);
  return {
    promo,
    card,
    royalties,
    total: promo + card + royalties,
  };
}

export function getRoyaltiesAvailableAtomics(
  credits: Partial<CreditBalance> | null | undefined,
): string {
  return parseAtomics(credits?.sources?.royalties?.availableAtomics).toString();
}

export function sumUnifiedCreditsAtomics(
  credits: Partial<CreditBalance> | null | undefined,
): string {
  return getNeonCreditsBreakdown(credits).total.toString();
}

export async function creditsApi<T>(
  path: string,
  body?: unknown,
  idempotencyKey?: string,
  options?: CreditsRequestOptions,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['x-idempotency-key'] = idempotencyKey;
  if (options?.userAddress) headers['x-session-user-address'] = options.userAddress;
  if (options?.authToken) headers['x-wallet-auth-token'] = options.authToken;

  const response = await api.fetch(`/api/credits/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(result, `Credits request failed (${response.status})`),
    );
  }
  return result;
}

export function creditLabel(atomics: string): string {
  return `${formatCredits(atomics)} ($${formatDollars(atomics)})`;
}

export const purchaseCacheKey = (owner: string) => `credit-purchase:${owner.toLowerCase()}`;
