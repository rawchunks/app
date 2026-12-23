import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { sanitizeCreatorNickname } from '@/components/creator/catalog';
import {
  fetchUserProfile,
  useProfilesBatch,
  type SocialLinkRecord,
  type WalletPairProfile,
} from '@/hooks/use-profile';
import { address as formatAddress } from '@/lib/format';
import { marketCreator, marketPath, normalizeSlugKey } from '@/lib/routes';
import { groupSongs } from '@/lib/songs/meta';
import { readCachedProfile } from '@/lib/storage/catalog';
import type { Song } from '@/lib/schema';

export interface CreatorGroup {
  key: string;
  label: string;
  nicknameKey: string | null;
  avatar: string | null;
  bio: string | null;
  banner: string | null;
  socials: SocialLinkRecord[];
  isCreator: boolean;
  addresses: Set<string>;
}

const DIRECT_PROFILE_STALE_MS = 5 * 60_000;

export function creatorSlug(group: CreatorGroup): string {
  return group.nicknameKey ? group.label : group.key;
}

export function findCreatorGroup(
  groups: readonly CreatorGroup[],
  rawCreator: string | null,
): CreatorGroup | null {
  if (!rawCreator) return null;
  const lower = rawCreator.trim().replace(/^@+/, '').trim().toLowerCase();
  if (!lower) return null;
  const slugKey = normalizeSlugKey(rawCreator);
  return (
    groups.find(
      (g) =>
        g.key === lower ||
        g.addresses.has(lower) ||
        (g.nicknameKey !== null &&
          (g.nicknameKey === lower ||
            (slugKey !== '' && normalizeSlugKey(g.nicknameKey) === slugKey))),
    ) ?? null
  );
}

export function buildCreatorGroups(
  rawAddresses: readonly string[],
  pairs: readonly WalletPairProfile[],
): CreatorGroup[] {
  const pairByAddr = new Map<string, WalletPairProfile>();
  for (const p of pairs) {
    if (p.evmAddress) pairByAddr.set(p.evmAddress.toLowerCase(), p);
    if (p.svmAddress) pairByAddr.set(p.svmAddress.toLowerCase(), p);
  }

  const groups: CreatorGroup[] = [];

  for (const raw of rawAddresses) {
    const lower = raw.toLowerCase();
    const pair = pairByAddr.get(lower);
    const cached = readCachedProfile(raw);
    const rawNickname = sanitizeCreatorNickname(
      pair?.nickname?.trim() || cached?.nickname?.trim() || null,
      raw,
    );
    const rawAvatar = pair?.avatar?.trim() || cached?.avatar?.trim() || null;
    const rawBio = pair?.bio?.trim() || cached?.bio?.trim() || null;
    const rawBanner = pair?.banner?.trim() || cached?.banner?.trim() || null;
    const rawSocials = Array.isArray(pair?.socials)
      ? pair.socials
      : Array.isArray(cached?.socials)
        ? cached.socials
        : [];
    const rawIsCreator = Boolean(pair?.isCreator || cached?.isCreator);
    const nicknameKey = rawNickname ? rawNickname.toLowerCase() : null;

    const candidateAddresses = new Set<string>([lower]);
    if (pair?.evmAddress) candidateAddresses.add(pair.evmAddress.toLowerCase());
    if (pair?.svmAddress) candidateAddresses.add(pair.svmAddress.toLowerCase());

    const shortAddr = formatAddress(raw, '—');

    const existing = groups.find(
      (g) =>
        Array.from(candidateAddresses).some((addr) => g.addresses.has(addr)) ||
        (nicknameKey !== null && g.nicknameKey === nicknameKey),
    );

    if (existing) {
      for (const addr of candidateAddresses) {
        existing.addresses.add(addr);
      }
      if (rawNickname && !existing.nicknameKey) {
        existing.label = rawNickname;
        existing.nicknameKey = nicknameKey;
      }
      if (rawAvatar && !existing.avatar) {
        existing.avatar = rawAvatar;
      }
      if (rawBio && !existing.bio) {
        existing.bio = rawBio;
      }
      if (rawBanner && !existing.banner) {
        existing.banner = rawBanner;
      }
      if (rawSocials.length > 0 && existing.socials.length === 0) {
        existing.socials = rawSocials;
      }
      if (rawIsCreator) {
        existing.isCreator = true;
      }
    } else {
      const canonicalKey =
        pair?.evmAddress?.toLowerCase() || pair?.svmAddress?.toLowerCase() || lower;
      groups.push({
        key: canonicalKey,
        label: rawNickname || shortAddr,
        nicknameKey,
        avatar: rawAvatar,
        bio: rawBio,
        banner: rawBanner,
        socials: rawSocials,
        isCreator: rawIsCreator,
        addresses: candidateAddresses,
      });
    }
  }

  return groups.sort((a, b) => a.label.localeCompare(b.label));
}

export function resolveCreatorLabel(
  groups: readonly CreatorGroup[],
  rawAddress?: string | null,
): string {
  if (!rawAddress) return 'ANONYMOUS';
  const lower = rawAddress.toLowerCase();
  const found = groups.find((g) => g.addresses.has(lower));
  if (found) return found.label;
  return formatAddress(rawAddress, '—');
}

export function resolveCreatorCanonicalAddress(
  selectedCreator: string | null,
  group: CreatorGroup | null,
  directProfile: WalletPairProfile | null,
): string | null {
  if (group) return group.key;
  if (directProfile?.evmAddress) return directProfile.evmAddress.toLowerCase();
  if (directProfile?.svmAddress) return directProfile.svmAddress.toLowerCase();
  return selectedCreator?.trim() || null;
}

export function resolveSelectedCreatorLabel(
  selectedCreator: string | null,
  group: CreatorGroup | null,
  directProfile: WalletPairProfile | null,
  canonicalAddr: string | null,
): string | null {
  if (!selectedCreator) return null;
  if (group) return group.label;
  const cleanDirect = sanitizeCreatorNickname(
    directProfile?.nickname,
    canonicalAddr || selectedCreator,
  );
  if (cleanDirect) return cleanDirect;
  const raw = selectedCreator.trim();
  if ((raw.startsWith('0x') && raw.length > 14) || raw.length >= 32) {
    return formatAddress(raw, '—');
  }
  return raw;
}

export function filterCreatorGroups(
  groups: readonly CreatorGroup[],
  query: string,
): CreatorGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...groups];
  const qSlug = normalizeSlugKey(q);
  return groups.filter(
    (g) =>
      g.label.toLowerCase().includes(q) ||
      (qSlug !== '' && normalizeSlugKey(g.label).includes(qSlug)) ||
      Array.from(g.addresses).some((addr) => addr.includes(q)),
  );
}

export function resolveFollowedAddresses(
  following: readonly string[],
  groups: readonly CreatorGroup[],
): Set<string> {
  const set = new Set<string>();
  for (const f of following) {
    const lower = f.toLowerCase();
    set.add(lower);
    const grp = findCreatorGroup(groups, lower);
    if (grp) {
      for (const addr of grp.addresses) set.add(addr);
    }
  }
  return set;
}

/**
 * Resolves a creator's published tracks strictly from the unfiltered public catalog,
 * isolated from `/market` album, genre, social, or search filters.
 */
export function filterCreatorSongs(
  publicSongs: readonly Song[],
  selectedCreator: string,
  groups: readonly CreatorGroup[],
  directProfile: WalletPairProfile | null,
): Song[] {
  const lower = selectedCreator.trim().replace(/^@+/, '').trim().toLowerCase();
  const group = findCreatorGroup(groups, selectedCreator);
  const targetAddresses = new Set<string>(group ? group.addresses : [lower]);
  if (directProfile?.evmAddress) {
    targetAddresses.add(directProfile.evmAddress.toLowerCase());
  }
  if (directProfile?.svmAddress) {
    targetAddresses.add(directProfile.svmAddress.toLowerCase());
  }

  return publicSongs
    .filter(
      (s) =>
        Boolean(s.creator && targetAddresses.has(s.creator.toLowerCase())) ||
        Boolean(group && s.creator && group.addresses.has(s.creator.toLowerCase())),
    )
    .sort((a, b) => {
      const tsA = a.published_at || a.created_at;
      const tsB = b.published_at || b.created_at;
      const timeA = tsA ? new Date(tsA).getTime() : 0;
      const timeB = tsB ? new Date(tsB).getTime() : 0;
      return timeB - timeA;
    });
}

export function useCreatorGroups(songs: readonly Song[]): CreatorGroup[] {
  const rawAddresses = useMemo(() => {
    const set = new Set<string>();
    for (const song of songs) {
      if (song.creator) set.add(song.creator);
    }
    return Array.from(set);
  }, [songs]);

  const { data: pairs = [] } = useProfilesBatch(rawAddresses);

  return useMemo(
    () => buildCreatorGroups(rawAddresses, pairs),
    [rawAddresses, pairs],
  );
}

export function useDirectCreatorProfile(
  selectedCreator: string | null,
): WalletPairProfile | null {
  const queryClient = useQueryClient();
  const slug = selectedCreator?.trim().replace(/^@+/, '').trim() || '';

  const { data } = useQuery<WalletPairProfile | null>({
    queryKey: ['profile', 'direct', slug.toLowerCase()],
    enabled: Boolean(slug),
    staleTime: DIRECT_PROFILE_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) => fetchUserProfile(slug, signal, queryClient),
  });

  return slug ? (data ?? null) : null;
}

export function useCreatorSlug() {
  const [selectedCreator, setSelectedCreator] = useState<string | null>(() =>
    marketCreator(window.location.pathname),
  );

  useEffect(() => {
    const onPopState = () => setSelectedCreator(marketCreator(window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  return [selectedCreator, setSelectedCreator] as const;
}

export function useCreatorRoute(
  publicSongs: readonly Song[],
  selectedCreator: string | null,
  setSelectedCreator: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const creatorGroups = useCreatorGroups(publicSongs);
  const directProfile = useDirectCreatorProfile(selectedCreator);
  const selectedGroup = useMemo(
    () => findCreatorGroup(creatorGroups, selectedCreator),
    [creatorGroups, selectedCreator],
  );
  const canonicalAddr = useMemo(
    () => resolveCreatorCanonicalAddress(selectedCreator, selectedGroup, directProfile),
    [selectedCreator, selectedGroup, directProfile],
  );
  const selectedLabel = useMemo(
    () => resolveSelectedCreatorLabel(selectedCreator, selectedGroup, directProfile, canonicalAddr),
    [selectedCreator, selectedGroup, directProfile, canonicalAddr],
  );

  useEffect(() => {
    const slug = selectedGroup ? creatorSlug(selectedGroup) : selectedCreator;
    const nextPath = marketPath(slug);
    if (window.location.pathname !== nextPath) {
      window.history.replaceState(null, '', nextPath);
    }
  }, [selectedCreator, selectedGroup]);

  const toggleCreatorAddress = useCallback(
    (rawAddress: string) => {
      const group = findCreatorGroup(creatorGroups, rawAddress);
      const targetSlug = group ? creatorSlug(group) : rawAddress;
      setSelectedCreator((prev) => {
        if (!prev) return targetSlug;
        const prevGroup = findCreatorGroup(creatorGroups, prev);
        if (group && prevGroup && group.key === prevGroup.key) return null;
        return prev.toLowerCase() === targetSlug.toLowerCase() ? null : targetSlug;
      });
    },
    [creatorGroups, setSelectedCreator],
  );

  const creatorSongs = useMemo(
    () =>
      selectedCreator
        ? filterCreatorSongs(publicSongs, selectedCreator, creatorGroups, directProfile)
        : [],
    [publicSongs, selectedCreator, creatorGroups, directProfile],
  );
  const groupedCreatorSongs = useMemo(() => groupSongs(creatorSongs), [creatorSongs]);

  return {
    creatorGroups,
    directProfile,
    selectedGroup,
    selectedLabel,
    toggleCreatorAddress,
    creatorSongs,
    groupedCreatorSongs,
  };
}
