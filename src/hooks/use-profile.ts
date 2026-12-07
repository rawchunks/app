import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { canonical } from '@/lib/address';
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
}

export interface WalletPairProfile {
  evmAddress: string;
  svmAddress: string;
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  banner?: string | null;
  socials?: SocialLinkRecord[];
}

const PROFILE_STALE_MS = 5 * 60_000;
const EMPTY_PROFILE: UserProfile = {
  nickname: null,
  avatar: null,
  bio: null,
  banner: null,
  socials: [],
};

function toUserProfile(
  raw: {
    nickname?: string | null;
    avatar?: string | null;
    bio?: string | null;
    banner?: string | null;
    socials?: SocialLinkRecord[];
  } | null | undefined,
): UserProfile {
  if (!raw) return EMPTY_PROFILE;
  return {
    nickname: raw.nickname ?? null,
    avatar: raw.avatar ?? null,
    bio: raw.bio ?? null,
    banner: raw.banner ?? null,
    socials: Array.isArray(raw.socials) ? raw.socials : [],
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
  };
  const userProfile = toUserProfile(profile);
  if (u.evmAddress) {
    writeCachedProfile(u.evmAddress, profile);
    queryClient?.setQueryData(keys.profile.user(u.evmAddress), userProfile);
  }
  if (svmClean) {
    writeCachedProfile(svmClean, profile);
    queryClient?.setQueryData(keys.profile.user(svmClean), userProfile);
  }
}

export async function fetchUserProfile(
  addressOrHandle: string,
  signal?: AbortSignal,
  queryClient?: QueryClient,
): Promise<WalletPairProfile | null> {
  const canon = canonical(addressOrHandle) || addressOrHandle.trim();
  if (!canon) return null;
  try {
    const res = await api.fetch(`/api/user/${encodeURIComponent(canon)}`, { signal });
    if (!res.ok) return null;
    const data = (await res.json()) as WalletPairProfile | null;
    if (data) persistWalletPair(data, queryClient);
    return data;
  } catch {
    return null;
  }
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
      };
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

  try {
    const res = await api.fetch(
      `/api/users?addresses=${encodeURIComponent(staleOrMissing.join(','))}`,
      { signal },
    );
    if (!res.ok) return cachedOut;
    const data = await res.json();
    const users: WalletPairProfile[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.users)
        ? data.users
        : [];
    for (const u of users) {
      persistWalletPair(u, queryClient);
      const pairKey = `${u.evmAddress || ''}:${u.svmAddress || ''}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        cachedOut.push(u);
      }
    }
    return cachedOut;
  } catch {
    return cachedOut;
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
    loading,
    updateProfile,
  };
}
