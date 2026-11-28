import { useState, useEffect, useCallback } from 'react';
import {
  canonicalAddress,
  readCachedProfile,
  writeCachedProfile,
  SocialLinkRecord,
  SocialPlatform,
} from '@/lib/cache';
import { api } from '@/lib/api';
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
const inFlightUsers = new Map<string, Promise<WalletPairProfile | null>>();
const inFlightBatches = new Map<string, Promise<WalletPairProfile[]>>();
const freshPairsByAddr = new Map<string, { pair: WalletPairProfile; updatedAt: number }>();

function cacheWalletPair(u: WalletPairProfile) {
  const now = Date.now();
  const profile = {
    nickname: u.nickname ?? null,
    avatar: u.avatar ?? null,
    bio: u.bio ?? null,
    banner: u.banner ?? null,
    socials: Array.isArray(u.socials) ? u.socials : [],
    evmAddress: u.evmAddress || null,
    svmAddress: u.svmAddress && !u.svmAddress.startsWith('svm_pending_') ? u.svmAddress : null,
  };
  if (u.evmAddress) {
    const key = canonicalAddress(u.evmAddress).toLowerCase();
    freshPairsByAddr.set(key, { pair: u, updatedAt: now });
    writeCachedProfile(u.evmAddress, profile);
    window.dispatchEvent(new CustomEvent('profile', { detail: { address: u.evmAddress, ...profile } }));
  }
  if (u.svmAddress && !u.svmAddress.startsWith('svm_pending_')) {
    const key = u.svmAddress.toLowerCase();
    freshPairsByAddr.set(key, { pair: u, updatedAt: now });
    writeCachedProfile(u.svmAddress, profile);
    window.dispatchEvent(new CustomEvent('profile', { detail: { address: u.svmAddress, ...profile } }));
  }
}

export function fetchUserProfile(addressOrHandle: string): Promise<WalletPairProfile | null> {
  const canon = canonicalAddress(addressOrHandle) || addressOrHandle.trim();
  const normalized = canon.toLowerCase();
  const existing = inFlightUsers.get(normalized);
  if (existing) return existing;

  const promise = api.fetch(`/api/user/${encodeURIComponent(canon)}`)
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as WalletPairProfile | null;
      if (data) cacheWalletPair(data);
      return data;
    })
    .catch(() => null)
    .finally(() => {
      inFlightUsers.delete(normalized);
    });

  inFlightUsers.set(normalized, promise);
  return promise;
}

export async function fetchUserProfilesBatch(addresses: string[]): Promise<WalletPairProfile[]> {
  const unique = Array.from(
    new Set(
      addresses
        .filter(Boolean)
        .map((a) => canonicalAddress(a) || a.trim())
        .filter(Boolean)
    )
  );
  if (!unique.length) return [];

  const now = Date.now();
  const cachedOut: WalletPairProfile[] = [];
  const seenPairs = new Set<string>();
  const staleOrMissing: string[] = [];

  for (const addr of unique) {
    const key = addr.toLowerCase();
    const mem = freshPairsByAddr.get(key);
    if (mem && now - mem.updatedAt < PROFILE_STALE_MS) {
      const pairKey = `${mem.pair.evmAddress || ''}:${mem.pair.svmAddress || ''}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        cachedOut.push(mem.pair);
      }
      continue;
    }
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
      freshPairsByAddr.set(key, { pair, updatedAt: stored.updatedAt });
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

  const batchKey = [...staleOrMissing].sort().join(',');
  let batchPromise = inFlightBatches.get(batchKey);
  if (!batchPromise) {
    batchPromise = api
      .fetch(`/api/users?addresses=${encodeURIComponent(staleOrMissing.join(','))}`)
      .then(async (res) => {
        if (!res.ok) return [];
        const data = await res.json();
        const users: WalletPairProfile[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.users)
            ? data.users
            : [];
        for (const u of users) {
          cacheWalletPair(u);
        }
        return users;
      })
      .catch(() => [])
      .finally(() => {
        inFlightBatches.delete(batchKey);
      });
    inFlightBatches.set(batchKey, batchPromise);
  }

  const fetched = await batchPromise;
  for (const u of fetched) {
    const pairKey = `${u.evmAddress || ''}:${u.svmAddress || ''}`;
    if (!seenPairs.has(pairKey)) {
      seenPairs.add(pairKey);
      cachedOut.push(u);
    }
  }
  return cachedOut;
}

export function useProfile(address?: string | null) {
  const canon = canonicalAddress(address) || (address?.trim() ?? '');
  const [profile, setProfile] = useState<UserProfile>(() => {
    if (!canon) {
      return { nickname: null, avatar: null, bio: null, banner: null, socials: [] };
    }
    const cached = readCachedProfile(canon);
    if (cached) {
      return {
        nickname: cached.nickname ?? null,
        avatar: cached.avatar ?? null,
        bio: cached.bio ?? null,
        banner: cached.banner ?? null,
        socials: Array.isArray(cached.socials) ? cached.socials : [],
      };
    }
    return { nickname: null, avatar: null, bio: null, banner: null, socials: [] };
  });

  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!canon) {
      setProfile({ nickname: null, avatar: null, bio: null, banner: null, socials: [] });
      setLoading(false);
      return;
    }

    // Sync immediately from cache if available for this address
    const cached = readCachedProfile(canon);
    setProfile({
      nickname: cached?.nickname ?? null,
      avatar: cached?.avatar ?? null,
      bio: cached?.bio ?? null,
      banner: cached?.banner ?? null,
      socials: Array.isArray(cached?.socials) ? cached!.socials : [],
    });

    const handler = (e: Event) => {
      const custom = e as CustomEvent<{
        address: string;
        nickname?: string | null;
        avatar?: string | null;
        bio?: string | null;
        banner?: string | null;
        socials?: SocialLinkRecord[];
      }>;
      if (custom.detail?.address?.toLowerCase() === canon.toLowerCase()) {
        setProfile((prev) => ({
          nickname: custom.detail.nickname !== undefined ? (custom.detail.nickname ?? null) : prev.nickname,
          avatar: custom.detail.avatar !== undefined ? (custom.detail.avatar ?? null) : prev.avatar,
          bio: custom.detail.bio !== undefined ? (custom.detail.bio ?? null) : prev.bio,
          banner: custom.detail.banner !== undefined ? (custom.detail.banner ?? null) : prev.banner,
          socials: Array.isArray(custom.detail.socials) ? custom.detail.socials : prev.socials,
        }));
      }
    };
    window.addEventListener('profile', handler);

    // Respect 5-minute TTL on local profile cache so mounting cards/headers never causes a fetch storm.
    const isFresh = Boolean(cached && Date.now() - cached.updatedAt < PROFILE_STALE_MS);
    if (isFresh) {
      setLoading(false);
      return () => {
        window.removeEventListener('profile', handler);
      };
    }

    let active = true;
    setLoading(!cached);

    fetchUserProfile(canon)
      .then((data) => {
        if (!active || !data) return;
        const nextProfile: UserProfile = {
          nickname: data.nickname ?? null,
          avatar: data.avatar ?? null,
          bio: data.bio ?? null,
          banner: data.banner ?? null,
          socials: Array.isArray(data.socials) ? data.socials : [],
        };
        setProfile(nextProfile);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      window.removeEventListener('profile', handler);
    };
  }, [canon]);

  const updateProfile = useCallback(
    async (next: {
      nickname?: string | null;
      avatar?: string | null;
      bio?: string | null;
      banner?: string | null;
      socials?: SocialLinkRecord[];
    }) => {
      if (!address) throw new Error('No active address to update profile');

      const prev = { ...profile };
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

      // Optimistic update
      setProfile(optimistic);
      writeCachedProfile(address, optimistic);
      window.dispatchEvent(
        new CustomEvent('profile', {
          detail: { address, ...optimistic },
        })
      );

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
        setProfile(confirmed);
        writeCachedProfile(address, confirmed);
        window.dispatchEvent(
          new CustomEvent('profile', {
            detail: { address, ...confirmed },
          })
        );
        toast.success('Profile updated');
        return data;
      } catch (err: any) {
        // Rollback on failure
        setProfile(prev);
        writeCachedProfile(address, prev);
        window.dispatchEvent(
          new CustomEvent('profile', {
            detail: { address, ...prev },
          })
        );
        toast.error(err.message || 'Failed to update profile');
        throw err;
      }
    },
    [address, profile]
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
