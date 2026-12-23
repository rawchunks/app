import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { canonical, isEvm, isSvm } from '@/lib/address';
import { keys } from '@/lib/api/keys';
import {
  readCachedProfile,
  writeCachedProfile,
  type SocialLinkRecord,
  type SocialPlatform,
} from '@/lib/storage/catalog';
import { api } from '@/lib/api/client';
import { toast } from 'sonner';

export type { SocialLinkRecord, SocialPlatform };

export interface UserProfile {
  nickname: string | null;
  avatar: string | null;
  bio: string | null;
  banner: string | null;
  socials: SocialLinkRecord[];
  isCreator?: boolean;
}

export interface WalletPairProfile {
  evmAddress: string;
  svmAddress: string;
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  banner?: string | null;
  socials?: SocialLinkRecord[];
  isCreator?: boolean;
}

const PROFILE_STALE_MS = 5 * 60_000;
const EMPTY_PROFILE: UserProfile = {
  nickname: null,
  avatar: null,
  bio: null,
  banner: null,
  socials: [],
  isCreator: false,
};

function toUserProfile(
  raw: {
    nickname?: string | null;
    avatar?: string | null;
    bio?: string | null;
    banner?: string | null;
    socials?: SocialLinkRecord[];
    isCreator?: boolean;
  } | null | undefined,
): UserProfile {
  if (!raw) return EMPTY_PROFILE;
  return {
    nickname: raw.nickname ?? null,
    avatar: raw.avatar ?? null,
    bio: raw.bio ?? null,
    banner: raw.banner ?? null,
    socials: Array.isArray(raw.socials) ? raw.socials : [],
    isCreator: Boolean(raw.isCreator),
  };
}

function persistWalletPair(u: WalletPairProfile, queryClient?: QueryClient): void {
  const svmClean = u.svmAddress && !u.svmAddress.startsWith('svm_pending_') ? u.svmAddress : null;
  const profile = {
    nickname: u.nickname ?? null,
    avatar: u.avatar ?? null,
    bio: u.bio ?? null,
    banner: u.banner ?? null,
    socials: Array.isArray(u.socials) ? u.socials : [],
    evmAddress: u.evmAddress || null,
    svmAddress: svmClean,
    ...(u.isCreator !== undefined ? { isCreator: Boolean(u.isCreator) } : {}),
  };
  if (u.evmAddress) {
    writeCachedProfile(u.evmAddress, profile);
    const mergedEvm = toUserProfile(readCachedProfile(u.evmAddress) ?? profile);
    queryClient?.setQueryData(keys.profile.user(u.evmAddress), mergedEvm);
  }
  if (svmClean) {
    writeCachedProfile(svmClean, profile);
    const mergedSvm = toUserProfile(readCachedProfile(svmClean) ?? profile);
    queryClient?.setQueryData(keys.profile.user(svmClean), mergedSvm);
  }
}

const inFlightProfileLookups = new Map<string, Promise<WalletPairProfile | null>>();

interface QueuedProfileWaiter {
  addr: string;
  queryClient?: QueryClient;
  resolve: (value: WalletPairProfile | null) => void;
}

let pendingBatchWaiters: QueuedProfileWaiter[] = [];
let pendingBatchAddresses = new Set<string>();
let batchFlushScheduled = false;

function indexWalletPair(map: Map<string, WalletPairProfile>, pair: WalletPairProfile): void {
  if (pair.evmAddress) map.set(pair.evmAddress.toLowerCase(), pair);
  if (pair.svmAddress && !pair.svmAddress.startsWith('svm_pending_')) {
    map.set(pair.svmAddress, pair);
  }
}

function flushQueuedProfileBatch(): void {
  batchFlushScheduled = false;
  const waiters = pendingBatchWaiters;
  const addresses = Array.from(pendingBatchAddresses);
  pendingBatchWaiters = [];
  pendingBatchAddresses = new Set<string>();
  if (addresses.length === 0) return;

  const queryClient = waiters.find((w) => w.queryClient)?.queryClient;
  void fetchUserProfilesBatch(addresses, undefined, queryClient).then((pairs) => {
    const byAddr = new Map<string, WalletPairProfile>();
    for (const pair of pairs) indexWalletPair(byAddr, pair);
    for (const waiter of waiters) {
      const hit = byAddr.get(waiter.addr) ?? byAddr.get(waiter.addr.toLowerCase()) ?? null;
      waiter.resolve(hit);
    }
  });
}

function enqueueBatchedProfileLookup(
  canon: string,
  queryClient?: QueryClient,
): Promise<WalletPairProfile | null> {
  const existing = inFlightProfileLookups.get(canon);
  if (existing) return existing;

  const promise = new Promise<WalletPairProfile | null>((resolve) => {
    pendingBatchAddresses.add(canon);
    pendingBatchWaiters.push({ addr: canon, queryClient, resolve });
    if (!batchFlushScheduled) {
      batchFlushScheduled = true;
      queueMicrotask(flushQueuedProfileBatch);
    }
  }).finally(() => {
    if (inFlightProfileLookups.get(canon) === promise) {
      inFlightProfileLookups.delete(canon);
    }
  });

  inFlightProfileLookups.set(canon, promise);
  return promise;
}

export async function fetchUserProfile(
  addressOrHandle: string,
  signal?: AbortSignal,
  queryClient?: QueryClient,
): Promise<WalletPairProfile | null> {
  const canon = canonical(addressOrHandle) || addressOrHandle.trim();
  if (!canon) return null;

  const inflight = inFlightProfileLookups.get(canon);
  if (inflight) return inflight;

  if (isEvm(canon) || isSvm(canon)) {
    return enqueueBatchedProfileLookup(canon, queryClient);
  }

  const run = (async (): Promise<WalletPairProfile | null> => {
    try {
      const res = await api.fetch(`/api/user/${encodeURIComponent(canon)}`, { signal });
      if (!res.ok) return null;
      const data = (await res.json()) as WalletPairProfile | null;
      if (data) persistWalletPair(data, queryClient);
      return data;
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        console.warn('[profile] Failed to fetch profile:', err);
      }
      return null;
    }
  })().finally(() => {
    if (inFlightProfileLookups.get(canon) === run) {
      inFlightProfileLookups.delete(canon);
    }
  });

  inFlightProfileLookups.set(canon, run);
  return run;
}

export async function fetchUserProfilesBatch(
  addresses: string[],
  signal?: AbortSignal,
  queryClient?: QueryClient,
): Promise<WalletPairProfile[]> {
  const unique = Array.from(
    new Set(
      addresses
        .filter(Boolean)
        .map((a) => canonical(a) || a.trim())
        .filter(Boolean),
    ),
  );
  if (!unique.length) return [];

  const now = Date.now();
  const cachedOut: WalletPairProfile[] = [];
  const seenPairs = new Set<string>();
  const staleOrMissing: string[] = [];

  for (const addr of unique) {
    const stored = readCachedProfile(addr);
    if (
      stored &&
      now - stored.updatedAt < PROFILE_STALE_MS &&
      (stored.evmAddress || stored.svmAddress)
    ) {
      const pair: WalletPairProfile = {
        evmAddress: stored.evmAddress || (addr.startsWith('0x') ? addr : ''),
        svmAddress: stored.svmAddress || (!addr.startsWith('0x') ? addr : ''),
        nickname: stored.nickname ?? null,
        avatar: stored.avatar ?? null,
        bio: stored.bio ?? null,
        banner: stored.banner ?? null,
        socials: Array.isArray(stored.socials) ? stored.socials : [],
        isCreator: Boolean(stored.isCreator),
      };
      queryClient?.setQueryData(keys.profile.user(addr), toUserProfile(pair));
      const pairKey = `${pair.evmAddress}:${pair.svmAddress}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        cachedOut.push(pair);
      }
      continue;
    }
    staleOrMissing.push(addr);
  }

  if (staleOrMissing.length === 0) {
    return cachedOut;
  }

  const batchPromise = (async (): Promise<Map<string, WalletPairProfile>> => {
    const resolvedMap = new Map<string, WalletPairProfile>();
    try {
      const res = await api.fetch(
        `/api/users?addresses=${encodeURIComponent(staleOrMissing.join(','))}`,
        { signal },
      );
      if (!res.ok) return resolvedMap;
      const data = await res.json();
      const users: WalletPairProfile[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.users)
          ? data.users
          : [];
      for (const u of users) {
        persistWalletPair(u, queryClient);
        indexWalletPair(resolvedMap, u);
      }
      return resolvedMap;
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        console.warn('[profile] Batch profile lookup failed:', err);
      }
      return resolvedMap;
    }
  })();

  const registered: Array<{ addr: string; promise: Promise<WalletPairProfile | null> }> = [];
  for (const addr of staleOrMissing) {
    if (!inFlightProfileLookups.has(addr)) {
      const lookup = batchPromise.then(
        (map) => map.get(addr) ?? map.get(addr.toLowerCase()) ?? null,
      );
      inFlightProfileLookups.set(addr, lookup);
      registered.push({ addr, promise: lookup });
    }
  }

  try {
    const resolvedMap = await batchPromise;
    for (const u of resolvedMap.values()) {
      const pairKey = `${u.evmAddress || ''}:${u.svmAddress || ''}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        cachedOut.push(u);
      }
    }
    return cachedOut;
  } finally {
    for (const entry of registered) {
      if (inFlightProfileLookups.get(entry.addr) === entry.promise) {
        inFlightProfileLookups.delete(entry.addr);
      }
    }
  }
}

export function useProfilesBatch(addresses: string[]) {
  const queryClient = useQueryClient();
  const sorted = useMemo(
    () =>
      Array.from(
        new Set(
          addresses
            .filter(Boolean)
            .map((a) => canonical(a) || a.trim())
            .filter(Boolean),
        ),
      ).sort(),
    [addresses],
  );

  return useQuery({
    queryKey: keys.profile.batch(sorted),
    enabled: sorted.length > 0,
    staleTime: PROFILE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) => fetchUserProfilesBatch(sorted, signal, queryClient),
  });
}

export function useProfile(address?: string | null) {
  const queryClient = useQueryClient();
  const canon = canonical(address) || (address?.trim() ?? '');
  const cached = useMemo(() => (canon ? readCachedProfile(canon) : null), [canon]);

  const query = useQuery<UserProfile>({
    queryKey: keys.profile.user(canon),
    enabled: Boolean(canon),
    staleTime: PROFILE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    initialData: () => (cached ? toUserProfile(cached) : undefined),
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<UserProfile> => {
      if (!canon) return EMPTY_PROFILE;
      const data = await fetchUserProfile(canon, signal, queryClient);
      return data ? toUserProfile(data) : toUserProfile(readCachedProfile(canon));
    },
  });

  const profile = canon ? (query.data ?? (cached ? toUserProfile(cached) : EMPTY_PROFILE)) : EMPTY_PROFILE;
  const loading = Boolean(canon) && query.isPending && !cached;

  const updateProfile = useCallback(
    async (next: {
      nickname?: string | null;
      avatar?: string | null;
      bio?: string | null;
      banner?: string | null;
      socials?: SocialLinkRecord[];
    }) => {
      if (!address) throw new Error('No active address to update profile');

      const queryKey = keys.profile.user(address);
      const prev = queryClient.getQueryData<UserProfile>(queryKey) ?? profile;
      const nextNick = next.nickname !== undefined ? next.nickname : prev.nickname;
      const nextAv = next.avatar !== undefined ? next.avatar : prev.avatar;
      const nextBio = next.bio !== undefined ? next.bio : prev.bio;
      const nextBanner = next.banner !== undefined ? next.banner : prev.banner;
      const nextSocials = next.socials !== undefined ? next.socials : prev.socials;

      const optimistic: UserProfile = {
        nickname: nextNick,
        avatar: nextAv,
        bio: nextBio,
        banner: nextBanner,
        socials: nextSocials,
        isCreator: Boolean(prev.isCreator),
      };

      queryClient.setQueryData(queryKey, optimistic);
      writeCachedProfile(address, optimistic);

      try {
        const res = await api.fetch('/api/user/profile', {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'x-session-user-address': address,
          },
          body: JSON.stringify({
            address,
            nickname: nextNick,
            avatar: nextAv,
            bio: nextBio,
            banner: nextBanner,
            socials: nextSocials,
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to save profile');
        }

        const data = await res.json();
        const confirmed: UserProfile = {
          nickname: data.nickname ?? nextNick,
          avatar: data.avatar ?? nextAv,
          bio: data.bio ?? nextBio,
          banner: data.banner !== undefined ? data.banner : nextBanner,
          socials: Array.isArray(data.socials) ? data.socials : nextSocials,
          isCreator: data.isCreator !== undefined ? Boolean(data.isCreator) : Boolean(prev.isCreator),
        };
        queryClient.setQueryData(queryKey, confirmed);
        writeCachedProfile(address, confirmed);
        if (typeof data?.evmAddress === 'string' && data.evmAddress) {
          queryClient.setQueryData(keys.profile.user(data.evmAddress), confirmed);
          writeCachedProfile(data.evmAddress, confirmed);
        }
        if (typeof data?.svmAddress === 'string' && data.svmAddress && !data.svmAddress.startsWith('svm_pending_')) {
          queryClient.setQueryData(keys.profile.user(data.svmAddress), confirmed);
          writeCachedProfile(data.svmAddress, confirmed);
        }
        toast.success('Profile updated');
        return data;
      } catch (err: any) {
        queryClient.setQueryData(queryKey, prev);
        writeCachedProfile(address, prev);
        toast.error(err.message || 'Failed to update profile');
        throw err;
      }
    },
    [address, profile, queryClient],
  );

  return {
    nickname: profile.nickname,
    avatar: profile.avatar,
    bio: profile.bio,
    banner: profile.banner,
    socials: profile.socials,
    isCreator: Boolean(profile.isCreator),
    loading,
    updateProfile,
  };
}
