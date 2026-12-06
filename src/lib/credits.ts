import { api } from './api/client';
import { isMainnet } from './chain/registry';
import { credits as formatCredits, dollars as formatDollars } from './format';

export type CheckoutIntent = { kind: 'balance' };
export interface CreditPack { id: string; amountAtomics: string; usd: string }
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
export function isPromoEligible(
  promo: CreditPromoStatus | undefined,
  hasAccount = false,
): boolean {
  if (!promo || promo.claimed || promo.remaining <= 0) return false;
  return Boolean(promo.eligible) || !hasAccount || promo.reason === 'identity_required';
}
export interface CreditBalance {
  availableAtomics: string;
  allocatedAtomics: string;
  reservedAtomics: string;
  spentAtomics: string;
  suspendedAtomics: string;
  packs: CreditPack[];
  paypalClientId: string;
  environment: 'sandbox' | 'live';
  promo?: CreditPromoStatus;
}
export const MAINNET_MODE = isMainnet();
export const DEFAULT_PAYPAL_CLIENT_ID: string =
  MAINNET_MODE ? '' : ((typeof import.meta !== 'undefined' && import.meta.env?.VITE_PAYPAL_CLIENT_ID) || '');
export const zeroCredits: CreditBalance = {
  availableAtomics: '0',
  allocatedAtomics: '0',
  reservedAtomics: '0',
  spentAtomics: '0',
  suspendedAtomics: '0',
  packs: [],
  paypalClientId: DEFAULT_PAYPAL_CLIENT_ID,
  environment: MAINNET_MODE ? 'live' : 'sandbox',
};
export interface CreditsRequestOptions {
  userAddress?: string | null;
  authToken?: string | null;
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
    const message =
      typeof result?.message === 'string' && result.message
        ? result.message
        : typeof result?.error === 'string' && result.error
          ? result.error
          : `Credits request failed (${response.status})`;
    throw new Error(message);
  }
  return result;
}
export function creditLabel(atomics: string): string { return `${formatCredits(atomics)} ($${formatDollars(atomics)})`; }
export const purchaseCacheKey = (owner: string) => `credit-purchase:${owner.toLowerCase()}`;
