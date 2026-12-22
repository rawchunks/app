import { loadStripe, type Stripe } from '@stripe/stripe-js';
import { canonical } from './address';
import { api } from './api/client';
import { sanitizePaymentError } from './credits';
import { getStoredOAuthEmail } from './oauth';

export { sanitizePaymentError };

export type CheckoutCurrency = 'eur' | 'usd';

export interface CheckoutPricing {
  generationMasterCents: number;
  generationFastCents: number;
  editCents: number;
}

export interface CheckoutPack {
  id: string;
  amountAtomics: string;
  usd: string;
  credits?: number;
  amountCents?: number;
  eurCents?: number | null;
  popular?: boolean;
  label?: string;
}

export interface CheckoutConfig {
  enabled: boolean;
  mode: 'sandbox' | 'live';
  publishableKey: string;
  detectedCurrency?: CheckoutCurrency;
  eurUnitCents?: number | null;
  pricing?: CheckoutPricing;
  packs: CheckoutPack[];
}

export type CreateCheckoutSessionInput =
  | {
      purpose: 'topup';
      packId: string;
      currency?: CheckoutCurrency;
      reuse?: boolean;
      email?: string;
      returnUrl?: string;
    }
  | {
      purpose: 'license';
      songId: string;
      currency?: CheckoutCurrency;
      email?: string;
      returnUrl?: string;
    };

export interface CreatedCheckoutSession {
  id: string;
  stripeSessionId?: string;
  checkoutUrl: string;
  status: string;
  purpose: 'topup' | 'license';
  currency?: CheckoutCurrency;
  unitAmountCents?: number;
  packId?: string;
  songId?: string;
  amountAtomics?: string;
  amountCents?: number;
  reused?: boolean;
  expiresAt?: number | string;
}

export interface CheckoutSessionStatus {
  id: string;
  status: string;
  paymentStatus?: string;
  purpose?: 'topup' | 'license';
  packId?: string;
  songId?: string;
  amountAtomics?: string;
  creditedAtomics?: string;
  fulfilled?: boolean;
  licenseGranted?: boolean;
  error?: string | null;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CONFIG_TTL_MS = 5 * 60_000;
const WARM_TOPUP_TTL_MS = 14 * 60_000;
const DEFAULT_TOPUP_PACK_ID = 'usd-25';

const ACTIONABLE_PAYMENT_ERRORS: Readonly<Record<string, string>> = {
  incorrect_cvc: 'The security code (CVC) is incorrect. Check the back of your card and try again.',
  expired_card: 'This card has expired. Try another card or pay with Apple Pay / Google Pay.',
  insufficient_funds: 'Insufficient funds on this card. Try another card or pick a smaller pack.',
  authentication_required:
    'Your bank requires verification (3D Secure). Complete the bank prompt and try again.',
  card_declined: 'Your bank declined this card. Try another card or contact your bank.',
  generic_decline: 'Your bank declined this card. Try another card or contact your bank.',
  do_not_honor: 'Your bank declined this card. Try another card or contact your bank.',
  incorrect_number: 'That card number is invalid. Check the digits and try again.',
  invalid_number: 'That card number is invalid. Check the digits and try again.',
  invalid_expiry_month: 'Check your card expiration date and try again.',
  invalid_expiry_year: 'Check your card expiration date and try again.',
  processing_error: 'Temporary card network error. Wait a moment and try again.',
};

let configCache: CacheEntry<CheckoutConfig> | null = null;
let configInflight: Promise<CheckoutConfig> | null = null;

let stripeKey: string | null = null;
let stripePromise: Promise<Stripe | null> | null = null;

const warmTopupCache = new Map<string, CacheEntry<CreatedCheckoutSession>>();
const warmTopupInflight = new Map<string, Promise<CreatedCheckoutSession>>();

function normalizeOwner(owner?: string | null): string {
  const raw = (owner ?? '').trim();
  if (!raw) return '';
  return canonical(raw) || raw;
}

function normalizeCurrency(value: unknown): CheckoutCurrency | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === 'eur' || lower === 'usd') return lower;
  return undefined;
}

const EUROZONE_TIMEZONES: ReadonlySet<string> = new Set([
  'Europe/Rome', 'Europe/Berlin', 'Europe/Busingen', 'Europe/Paris', 'Europe/Madrid',
  'Atlantic/Canary', 'Europe/Amsterdam', 'Europe/Brussels', 'Europe/Vienna', 'Europe/Dublin',
  'Europe/Lisbon', 'Atlantic/Madeira', 'Europe/Helsinki', 'Europe/Athens', 'Europe/Zagreb',
  'Europe/Bratislava', 'Europe/Ljubljana', 'Europe/Vilnius', 'Europe/Riga', 'Europe/Tallinn',
  'Europe/Luxembourg', 'Europe/Malta', 'Asia/Nicosia', 'Europe/Nicosia',
]);

export function detectBrowserCurrency(): CheckoutCurrency | undefined {
  if (typeof Intl === 'undefined') return undefined;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && EUROZONE_TIMEZONES.has(tz)) return 'eur';
  } catch {
    // Ignore timezone lookup failure
  }
  return undefined;
}

function resolveEmail(explicit?: string | null): string | undefined {
  const trimmed = (explicit ?? '').trim();
  if (trimmed) return trimmed;
  return getStoredOAuthEmail() ?? undefined;
}

function resolveReturnUrl(explicit?: string | null): string | undefined {
  const trimmed = (explicit ?? '').trim();
  if (trimmed) return trimmed;
  if (typeof window === 'undefined' || !window.location) return undefined;
  const { origin, pathname } = window.location;
  if (!origin || !origin.startsWith('http')) return undefined;
  if (!pathname || pathname === '/') return undefined;
  return `${origin}${pathname}`;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function parsePricing(raw: unknown): CheckoutPricing | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const generationMasterCents = parsePositiveInt(record.generationMasterCents);
  const generationFastCents = parsePositiveInt(record.generationFastCents);
  const editCents = parsePositiveInt(record.editCents);
  if (!generationMasterCents || !generationFastCents || !editCents) return undefined;
  return { generationMasterCents, generationFastCents, editCents };
}

function extractPaymentErrorCode(cause: unknown): string | null {
  if (!cause) return null;
  if (typeof cause === 'string') {
    const lower = cause.trim().toLowerCase();
    if (lower in ACTIONABLE_PAYMENT_ERRORS) return lower;
    for (const code of Object.keys(ACTIONABLE_PAYMENT_ERRORS)) {
      if (lower.includes(code)) return code;
    }
    return null;
  }
  if (cause instanceof Error) {
    const tagged = cause as Error & { code?: unknown; decline_code?: unknown };
    const direct =
      (typeof tagged.decline_code === 'string' && tagged.decline_code.trim().toLowerCase()) ||
      (typeof tagged.code === 'string' && tagged.code.trim().toLowerCase()) ||
      '';
    if (direct && direct in ACTIONABLE_PAYMENT_ERRORS) return direct;
    return extractPaymentErrorCode(cause.message);
  }
  if (typeof cause === 'object') {
    const record = cause as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === 'object'
        ? (record.error as Record<string, unknown>)
        : null;
    const candidates = [
      record.decline_code,
      record.declineCode,
      record.code,
      nested?.decline_code,
      nested?.declineCode,
      nested?.code,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const lower = candidate.trim().toLowerCase();
        if (lower in ACTIONABLE_PAYMENT_ERRORS) return lower;
      }
    }
    const textCandidates = [record.message, record.error, nested?.message];
    for (const text of textCandidates) {
      if (typeof text === 'string') {
        const fromText = extractPaymentErrorCode(text);
        if (fromText) return fromText;
      }
    }
  }
  return null;
}

export function formatActionablePaymentError(
  cause: unknown,
  fallback = 'Payment could not be completed. Please try again.',
): string {
  const code = extractPaymentErrorCode(cause);
  if (code && code in ACTIONABLE_PAYMENT_ERRORS) {
    return ACTIONABLE_PAYMENT_ERRORS[code];
  }
  return sanitizePaymentError(cause, fallback);
}

export async function getCheckoutConfig(): Promise<CheckoutConfig> {
  const now = Date.now();
  if (configCache && configCache.expiresAt > now) {
    return configCache.value;
  }
  if (configInflight) {
    return configInflight;
  }
  let req!: Promise<CheckoutConfig>;
  req = (async (): Promise<CheckoutConfig> => {
    const response = await api.fetch('/api/checkout/config', { method: 'GET' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        formatActionablePaymentError(data, 'Card checkout is temporarily unavailable. Please try again.'),
      );
    }
    const detectedCurrency = normalizeCurrency(data?.detectedCurrency);
    const eurUnitCents =
      data?.eurUnitCents === null ? null : parsePositiveInt(data?.eurUnitCents) ?? undefined;
    const pricing = parsePricing(data?.pricing);
    const packs: CheckoutPack[] = Array.isArray(data?.packs)
      ? (data.packs as CheckoutPack[]).map((pack) => ({
          ...pack,
          ...(pack.eurCents !== undefined
            ? { eurCents: pack.eurCents === null ? null : parsePositiveInt(pack.eurCents) }
            : {}),
          ...(pack.popular !== undefined ? { popular: Boolean(pack.popular) } : {}),
        }))
      : [];

    const config: CheckoutConfig = {
      enabled: Boolean(data?.enabled),
      mode: data?.mode === 'live' ? 'live' : 'sandbox',
      publishableKey: typeof data?.publishableKey === 'string' ? data.publishableKey.trim() : '',
      ...(detectedCurrency ? { detectedCurrency } : {}),
      ...(eurUnitCents !== undefined ? { eurUnitCents } : {}),
      ...(pricing ? { pricing } : {}),
      packs,
    };
    if (configInflight === req) {
      configCache = { value: config, expiresAt: Date.now() + CONFIG_TTL_MS };
    }
    return config;
  })().finally(() => {
    if (configInflight === req) {
      configInflight = null;
    }
  });
  configInflight = req;
  return req;
}

export async function getStripePromise(overrideKey?: string): Promise<Stripe | null> {
  let key = (overrideKey ?? '').trim();
  if (!key) {
    const config = await getCheckoutConfig();
    if (!config.enabled || !config.publishableKey) {
      throw new Error('Card checkout is currently unavailable.');
    }
    key = config.publishableKey;
  }
  if (stripePromise && stripeKey === key) {
    return stripePromise;
  }
  stripeKey = key;
  const loader = Promise.resolve()
    .then(() => loadStripe(key))
    .then((instance) => {
      if (!instance) {
        if (stripePromise === loader) {
          stripePromise = null;
          stripeKey = null;
        }
        throw new Error('Card checkout failed to initialize. Please try again.');
      }
      return instance;
    })
    .catch((err) => {
      if (stripePromise === loader) {
        stripePromise = null;
        stripeKey = null;
      }
      throw new Error(
        sanitizePaymentError(err, 'Card checkout failed to initialize. Please try again.'),
      );
    });
  stripePromise = loader;
  return loader;
}

export function warmCheckout(): void {
  void getCheckoutConfig()
    .then((config) => {
      if (config.enabled && config.publishableKey) {
        return getStripePromise(config.publishableKey);
      }
      return null;
    })
    .catch(() => null);
}

export async function createCheckoutSession(
  input: CreateCheckoutSessionInput,
): Promise<CreatedCheckoutSession> {
  const email = resolveEmail(input.email);
  const currency = normalizeCurrency(input.currency);
  const returnUrl = resolveReturnUrl(input.returnUrl);
  const body =
    input.purpose === 'topup'
      ? {
          purpose: 'topup' as const,
          packId: input.packId,
          ...(currency ? { currency } : {}),
          ...(input.reuse !== undefined ? { reuse: input.reuse } : {}),
          ...(email ? { email } : {}),
          ...(returnUrl ? { returnUrl } : {}),
        }
      : {
          purpose: 'license' as const,
          songId: input.songId,
          ...(currency ? { currency } : {}),
          ...(email ? { email } : {}),
          ...(returnUrl ? { returnUrl } : {}),
        };

  const response = await api.fetch('/api/checkout/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      formatActionablePaymentError(data, 'Could not start card checkout. Please try again.'),
    );
  }
  if (!data || typeof data.checkoutUrl !== 'string' || !data.checkoutUrl.trim()) {
    throw new Error('Could not start card checkout. Please try again.');
  }
  const sessionCurrency = normalizeCurrency(data.currency);
  return {
    ...(data as CreatedCheckoutSession),
    ...(sessionCurrency ? { currency: sessionCurrency } : {}),
  };
}

export async function getOrCreateTopupSession(
  owner: string,
  packId = DEFAULT_TOPUP_PACK_ID,
  options?: { email?: string; currency?: CheckoutCurrency; forceNew?: boolean },
): Promise<CreatedCheckoutSession> {
  const normOwner = normalizeOwner(owner);
  if (!normOwner) {
    throw new Error('Sign in to top up with card.');
  }
  const currency = normalizeCurrency(options?.currency) ?? detectBrowserCurrency();
  const cacheKey = `${normOwner}:${packId}:${currency ?? 'auto'}`;
  const now = Date.now();

  if (!options?.forceNew) {
    const cached = warmTopupCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = warmTopupInflight.get(cacheKey);
    if (inflight) {
      return inflight;
    }
  } else {
    warmTopupCache.delete(cacheKey);
    warmTopupInflight.delete(cacheKey);
  }

  const req = createCheckoutSession({
    purpose: 'topup',
    packId,
    ...(currency ? { currency } : {}),
    reuse: !options?.forceNew,
    ...(options?.email ? { email: options.email } : {}),
  })
    .then((session) => {
      const expiresAt = Date.now() + WARM_TOPUP_TTL_MS;
      if (warmTopupInflight.get(cacheKey) === req) {
        warmTopupCache.set(cacheKey, { value: session, expiresAt });
        if (!currency && session.currency) {
          warmTopupCache.set(`${normOwner}:${packId}:${session.currency}`, { value: session, expiresAt });
        }
      }
      return session;
    })
    .finally(() => {
      if (warmTopupInflight.get(cacheKey) === req) {
        warmTopupInflight.delete(cacheKey);
      }
    });

  warmTopupInflight.set(cacheKey, req);
  return req;
}

export function warmTopupSession(
  owner?: string | null,
  packId = DEFAULT_TOPUP_PACK_ID,
  currency?: CheckoutCurrency,
): Promise<CreatedCheckoutSession | null> {
  const normOwner = normalizeOwner(owner);
  if (!normOwner) return Promise.resolve(null);
  const resolved = normalizeCurrency(currency) ?? detectBrowserCurrency();
  return getOrCreateTopupSession(normOwner, packId, resolved ? { currency: resolved } : undefined).catch(
    () => null,
  );
}

export function invalidateWarmTopupSession(owner?: string | null): void {
  if (owner) {
    const normOwner = normalizeOwner(owner);
    if (normOwner) {
      const prefix = `${normOwner}:`;
      for (const key of Array.from(warmTopupCache.keys())) {
        if (key === normOwner || key.startsWith(prefix)) {
          warmTopupCache.delete(key);
        }
      }
      for (const key of Array.from(warmTopupInflight.keys())) {
        if (key === normOwner || key.startsWith(prefix)) {
          warmTopupInflight.delete(key);
        }
      }
      return;
    }
  }
  warmTopupCache.clear();
  warmTopupInflight.clear();
}

export function resetCheckoutCache(): void {
  configCache = null;
  configInflight = null;
  stripeKey = null;
  stripePromise = null;
  warmTopupCache.clear();
  warmTopupInflight.clear();
}

export async function getCheckoutSessionStatus(id: string): Promise<CheckoutSessionStatus> {
  const trimmed = id.trim();
  if (!trimmed) {
    throw new Error('Checkout session identifier is required.');
  }
  const response = await api.fetch(`/api/checkout/sessions/${encodeURIComponent(trimmed)}`, {
    method: 'GET',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      formatActionablePaymentError(data, 'Could not verify payment status. Please try again.'),
    );
  }
  return data as CheckoutSessionStatus;
}
