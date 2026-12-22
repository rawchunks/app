import type { FacilitatorSupportedResponse, KeyCreateResponse } from '@compose-market/sdk';
import type { NetworkId } from '@compose-market/sdk/chains';
import { write as writeStorage } from './storage/quota';

export interface Scope {
  address: string;
  network: NetworkId;
}

export interface SessionState {
  fundingSource: 'wallet';
  active: boolean;
  userAddress: string | null;
  network: NetworkId | null;
  keyId: string | null;
  token: string | null;
  budgetLimit: string;
  budgetUsed: string;
  budgetLocked: string;
  budgetRemaining: string;
  expiresAt: number | null;
}

export const emptySession: SessionState = {
  fundingSource: 'wallet',
  active: false,
  userAddress: null,
  network: null,
  keyId: null,
  token: null,
  budgetLimit: '0',
  budgetUsed: '0',
  budgetLocked: '0',
  budgetRemaining: '0',
  expiresAt: null,
};

export function scopeKey(scope: Scope): string {
  const address = scope.network.startsWith('eip155:') ? scope.address.toLowerCase() : scope.address;
  return `${scope.network}:${address}`;
}

export function sameScope(
  value: { userAddress?: string | null; network?: string | null },
  scope: Scope,
): boolean {
  return Boolean(
    value.userAddress &&
      value.network === scope.network &&
      scopeKey({ address: value.userAddress, network: scope.network }) === scopeKey(scope),
  );
}

export function sessionCacheKey(scope: Scope): string {
  return `session:${scopeKey(scope)}`;
}

export function readSession(storage: Storage, scope: Scope): SessionState | null {
  try {
    const raw = storage.getItem(sessionCacheKey(scope));
    if (!raw) return null;
    const value = JSON.parse(raw) as SessionState;
    if (
      sameScope(value, scope) &&
      value.active &&
      value.token &&
      value.expiresAt &&
      value.expiresAt > Date.now() &&
      value.fundingSource === 'wallet'
    ) {
      return value;
    }
  } catch {
    /* Invalid or unavailable cache is ignored. */
  }
  return null;
}

export function writeSession(storage: Storage, scope: Scope, value: SessionState): void {
  try {
    if (sameScope(value, scope) && value.active && value.token) {
      writeStorage(storage, sessionCacheKey(scope), JSON.stringify(value));
    } else {
      storage.removeItem(sessionCacheKey(scope));
    }
  } catch {
    /* Persistence is optional. */
  }
}

export function sessionFromKey(scope: Scope, key: KeyCreateResponse): SessionState {
  if (key.network !== scope.network) {
    throw new Error('The session response belongs to another network');
  }
  return {
    fundingSource: 'wallet',
    active: true,
    userAddress: scope.address,
    network: scope.network,
    keyId: key.keyId,
    token: key.token,
    budgetLimit: key.budgetLimit,
    budgetUsed: key.budgetUsed,
    budgetLocked: '0',
    budgetRemaining: key.budgetRemaining,
    expiresAt: key.expiresAt,
  };
}

export function requireSessionSupport(
  support: FacilitatorSupportedResponse,
  network: NetworkId,
) {
  const kind =
    support.kinds.find(
      (k) => k.x402Version === 2 && k.network === network && k.scheme === 'batch-settlement',
    ) ??
    support.kinds.find(
      (k) => k.x402Version === 2 && k.network === network && k.scheme === 'upto',
    );
  if (!kind) throw new Error(`Session approval is unavailable for ${network}`);
  return kind;
}
