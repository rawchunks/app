import type { FacilitatorSupportedResponse, KeyCreateResponse } from '@compose-market/sdk';
import type { NetworkId } from '@compose-market/sdk/chains';
import { isHex, size } from 'viem';
import { isMainnet } from './chain/registry';
import { write as writeStorage } from './storage/quota';

export interface Scope {
  address: string;
  network: NetworkId;
}

export interface Credit {
  active: boolean;
  userAddress: string | null;
  network: NetworkId | null;
  keyId: string | null;
  channelId: string | null;
  token: string | null;
  budgetLimit: string;
  budgetUsed: string;
  budgetReserved: string;
  budgetRemaining: string;
  fundingMode?: 'evm-batch' | 'svm-batch';
}

export const emptyCredit: Credit = {
  active: false,
  userAddress: null,
  network: null,
  keyId: null,
  channelId: null,
  token: null,
  budgetLimit: '0',
  budgetUsed: '0',
  budgetReserved: '0',
  budgetRemaining: '0',
};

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

export function creditCacheKey(scope: Scope): string {
  return `credit:${scopeKey(scope)}`;
}

const BASE58_CHARS = new Set('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz');

function isEvmAddr(value: string | null | undefined): value is string {
  return typeof value === 'string' && isHex(value) && size(value) === 20;
}

function isSvmAddr(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!BASE58_CHARS.has(value[i])) return false;
  }
  return true;
}

export function resolveCardRail(input: {
  chains?: ReadonlyArray<{ network: string }>;
  evmAddress?: string | null;
  svmAddress?: string | null;
  userAddress?: string | null;
  readAddress?: string | null;
  creditOwner?: string | null;
}): Scope | null {
  const mainnet = isMainnet();
  const evm = isEvmAddr(input.evmAddress)
    ? input.evmAddress
    : isEvmAddr(input.userAddress)
      ? input.userAddress
      : isEvmAddr(input.readAddress)
        ? input.readAddress
        : isEvmAddr(input.creditOwner)
          ? input.creditOwner
          : null;
  if (evm) {
    const preferredBase = mainnet ? 'eip155:8453' : 'eip155:84532';
    const baseNet = (input.chains?.find(
      (c) => c.network === 'eip155:8453' || c.network === 'eip155:84532',
    )?.network ?? preferredBase) as NetworkId;
    return { address: evm, network: baseNet };
  }
  const svm = isSvmAddr(input.svmAddress)
    ? input.svmAddress
    : isSvmAddr(input.userAddress)
      ? input.userAddress
      : isSvmAddr(input.readAddress)
        ? input.readAddress
        : null;
  if (svm) {
    const preferredSol = mainnet
      ? 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
      : 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
    const solNet = (input.chains?.find(
      (c) =>
        c.network === 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' ||
        c.network === 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    )?.network ?? preferredSol) as NetworkId;
    return { address: svm, network: solNet };
  }
  return null;
}

export function readCredit(storage: Storage, scope: Scope): Credit | null {
  try {
    const raw = storage.getItem(creditCacheKey(scope));
    if (!raw) return null;
    const value = JSON.parse(raw) as Credit;
    if (sameScope(value, scope) && value.active && value.token) {
      return value;
    }
  } catch {
    /* Invalid or unavailable cache is ignored. */
  }
  return null;
}

export function writeCredit(storage: Storage, scope: Scope, value: Credit): void {
  try {
    if (sameScope(value, scope) && value.active && value.token) {
      writeStorage(storage, creditCacheKey(scope), JSON.stringify(value));
    } else {
      storage.removeItem(creditCacheKey(scope));
    }
  } catch {
    /* Persistence is optional. */
  }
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
