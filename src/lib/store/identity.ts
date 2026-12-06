import { compose } from '../api/compose';
import type { Song } from '../schema';

export interface IdentitySlice {
  userAddress: string;
  evmAddress?: string | null;
  svmAddress?: string | null;
}

export interface BootAccount {
  key: string;
  addresses: Set<string>;
}

export function readBootAccount(): BootAccount {
  const addresses = new Set<string>();
  let key = 'guest';
  if (typeof window === 'undefined') return { key, addresses };
  try {
    const rawAccount = localStorage.getItem('last_account');
    if (rawAccount) {
      const parsed = JSON.parse(rawAccount) as {
        address?: string;
        evmAddress?: string;
        svmAddress?: string;
      };
      for (const raw of [parsed?.address, parsed?.evmAddress, parsed?.svmAddress]) {
        const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        if (clean) addresses.add(clean);
      }
      const primary = (parsed?.address || parsed?.evmAddress || parsed?.svmAddress || '')
        .trim()
        .toLowerCase();
      if (primary) key = primary;
    }
  } catch { /* Ignore malformed account cache */ }
  return { key, addresses };
}

export function getAccountSuffix(
  identity: IdentitySlice | undefined,
  loadedAccountKey: string,
  overrideAddress?: string | null,
): string {
  const addr = (
    overrideAddress !== undefined
      ? overrideAddress
      : identity?.userAddress ||
        identity?.evmAddress ||
        identity?.svmAddress ||
        (loadedAccountKey !== 'guest' ? loadedAccountKey : '')
  )
    ?.trim()
    .toLowerCase();
  return addr || 'guest';
}

export function getViewerAddresses(identity: IdentitySlice, loadedAccountKey: string): string[] {
  const candidates = new Set<string>();
  if (identity.userAddress) candidates.add(identity.userAddress.trim());
  if (identity.evmAddress) candidates.add(identity.evmAddress.trim());
  if (identity.svmAddress) candidates.add(identity.svmAddress.trim());
  if (candidates.size === 0 && loadedAccountKey !== 'guest') {
    const currentWallet = compose.wallets.current() as { address?: string; svmAddress?: string } | null;
    if (currentWallet?.address) candidates.add(currentWallet.address.trim());
    if (currentWallet?.svmAddress) candidates.add(currentWallet.svmAddress.trim());
  }
  return Array.from(candidates).filter(Boolean);
}

export function isCreatorOfSong(
  identity: IdentitySlice,
  loadedAccountKey: string,
  song: Song | null | undefined,
  additionalAddresses?: (string | null | undefined)[],
): boolean {
  if (!song || !song.creator) return false;
  const songCreator = song.creator.trim();
  const songCreatorLower = songCreator.toLowerCase();
  const candidates = new Set<string>(getViewerAddresses(identity, loadedAccountKey));

  if (additionalAddresses) {
    for (const addr of additionalAddresses) {
      if (addr && typeof addr === 'string') {
        candidates.add(addr.trim());
      }
    }
  }

  if (candidates.size === 0) return false;
  for (const cand of candidates) {
    if (!cand) continue;
    if (cand.toLowerCase() === songCreatorLower || cand === songCreator) {
      return true;
    }
  }
  return false;
}

export function isSongAllowedForAccount(
  identity: IdentitySlice,
  loadedAccountKey: string,
  song: Song | null | undefined,
  additionalAddresses?: (string | null | undefined)[],
  strictExplicit = false,
): boolean {
  if (!song || typeof song.id !== 'string') return false;
  if (song.public === true) return true;

  if (strictExplicit) {
    const allowed = new Set(
      (additionalAddresses ?? [])
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        .map((a) => a.trim().toLowerCase()),
    );
    if (allowed.size === 0) return false;
    const creator = typeof song.creator === 'string' ? song.creator.trim().toLowerCase() : '';
    return Boolean(creator && allowed.has(creator));
  }

  const suffix = getAccountSuffix(identity, loadedAccountKey, additionalAddresses?.[0]);
  if (suffix === 'guest' && (!additionalAddresses || additionalAddresses.every((a) => !a))) {
    return false;
  }
  return isCreatorOfSong(identity, loadedAccountKey, song, additionalAddresses);
}
