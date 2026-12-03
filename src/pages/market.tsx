import { useGuideOwner, prepareViews } from '../components/guide/owners';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { toast } from 'sonner';
import {
  User,
  Users,
  UserPlus,
  UserCheck,
  Search,
  X,
  Music,
  Headphones,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  RotateCcw,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Check,
  Sparkles,
  Flame,
  ListMusic,
  Disc3,
  Play,
  Pause,
  Plus,
  Heart,
  Share2,
  ArrowLeft,
  SlidersHorizontal,
  Trash2,
  Activity,
  Compass,
  AlertCircle,
} from 'lucide-react';
import { Glitch } from '../components/glitch';
import { Button } from '../components/button';
import { Modal } from '../components/modal';
import { Popover } from '../components/popover';
import { Tooltip } from '../components/daw/tooltip';
import { Card, formatDuration, normalizeTags, getGenreCoverImage, normalizeGenreSlug } from '../components/songs/card';
import { Row } from '../components/songs/row';
import { Timeline } from '../components/songs/timeline';
import { api } from '../lib/api';
import { store } from '../lib/store';
import { useSnapDeck } from '../hooks/use-snap';
import { useSongs, useMarketFolds, usePaginatedSongs } from '../hooks/use-songs';
import { useGenreCovers } from '../hooks/use-genres';
import { usePublicAlbums, useAlbumDetail, resolveAlbumSongs } from '../hooks/use-albums';
import {
  usePublicPlaylists,
  useCreatorPlaylists,
  createPlaylistApi,
  removeSongFromPlaylistApi,
  deletePlaylistApi,
  recordPlaylistPlayApi,
} from '../hooks/use-playlists';
import { useLikes, useFollows, useCreatorSocial } from '../hooks/use-social';
import { useSelectedUserAddress } from '../hooks/use-address';
import {
  fetchUserProfile,
  fetchUserProfilesBatch,
  type WalletPairProfile,
  type SocialLinkRecord,
} from '../hooks/use-profile';
import {
  CreatorProfileCard,
  sanitizeCreatorNickname,
} from '../components/profile';
import { readCachedProfile } from '../lib/cache';
import { groupSongs } from '../lib/versions';
import { openGate } from '../lib/gate';
import { marketCreator, marketPath, normalizeSlugKey } from '../lib/routes';
import { songToShareData, type MintShareData } from '../lib/share';
import { ShareModal, ShareUrlModal } from '../components/share';
import { useQueryClient } from '@tanstack/react-query';
import type { Song, Album, Playlist } from '../lib/schema';

export interface Props {
  className?: string;
}

interface CreatorGroup {
  key: string;
  label: string;
  nicknameKey: string | null;
  avatar: string | null;
  bio: string | null;
  banner: string | null;
  socials: SocialLinkRecord[];
  addresses: Set<string>;
}

type SnapStageId = 'pulse' | 'discovery' | 'collections';
const MARKET_STAGES: readonly SnapStageId[] = ['pulse', 'discovery', 'collections'];
const MARKET_FILTER_BATCH = 24;

function findCreatorGroup(groups: CreatorGroup[], rawCreator: string | null): CreatorGroup | null {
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
          (g.nicknameKey === lower || (slugKey !== '' && normalizeSlugKey(g.nicknameKey) === slugKey)))
    ) ?? null
  );
}

const formatShortAddr = (addr?: string | null): string => {
  if (!addr) return '—';
  return addr.startsWith('0x')
    ? `${addr.slice(0, 6)}…${addr.slice(-4)}`
    : `${addr.slice(0, 4)}…${addr.slice(-4)}`;
};

export const Market: React.FC<Props> = ({ className = '' }) => {
  const { readAddress } = useSelectedUserAddress();
  const queryClient = useQueryClient();

  const [playing, setPlaying] = useState(() => ({
    id: store.getState().activeSong?.id,
    active: store.getState().isPlaying,
    playlistId: store.getState().activePlaylistId,
    contextId: store.getState().activeContextId,
  }));
  const [selectedCreator, setSelectedCreator] = useState<string | null>(() =>
    marketCreator(window.location.pathname)
  );
  const [shareData, setShareData] = useState<MintShareData | null>(null);
  const [creatorShareOpen, setCreatorShareOpen] = useState(false);
  const [selectedGenres, setSelectedGenres] = useState<string[]>([]);
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);
  const [likedOnly, setLikedOnly] = useState(false);
  const [followingOnly, setFollowingOnly] = useState(false);
  const [order, setOrder] = useState<'latest' | 'oldest'>('latest');
  const [search, setSearch] = useState<string>('');
  const marketSearchInputRef = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});

  // Vertical Snap-Deck Stage & In-Stage Pagination
  const [activeStage, setActiveStage] = useState<SnapStageId>('pulse');
  const [pulseMobileTab, setPulseMobileTab] = useState<'new' | 'popular'>('new');
  const [discoveryMobileTab, setDiscoveryMobileTab] = useState<'genres' | 'creators'>('genres');
  const [collectionsMobileTab, setCollectionsMobileTab] = useState<'albums' | 'playlists'>('albums');
  const [pulseRowsPerPage, setPulseRowsPerPage] = useState<number>(6);
  const [creatorsPerPage, setCreatorsPerPage] = useState<number>(6);
  const [albumsPerPage, setAlbumsPerPage] = useState<number>(6);
  const [playlistsPerPage, setPlaylistsPerPage] = useState<number>(5);
  const [newPage, setNewPage] = useState(0);
  const [popularPage, setPopularPage] = useState(0);
  const [genrePage, setGenrePage] = useState(0);
  const [creatorPage, setCreatorPage] = useState(0);
  const [albumPage, setAlbumPage] = useState(0);
  const [playlistPage, setPlaylistPage] = useState(0);

  const [visibleCount, setVisibleCount] = useState<number>(MARKET_FILTER_BATCH);

  const [creatorOpen, setCreatorOpen] = useState(false);
  const [creatorQuery, setCreatorQuery] = useState('');
  const [genreOpen, setGenreOpen] = useState(false);
  const [genreQuery, setGenreQuery] = useState('');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<Playlist | null>(null);
  const [deletingPlaylist, setDeletingPlaylist] = useState(false);

  // Playlist creation & modal tracklist state
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [expandedPlaylistId, setExpandedPlaylistId] = useState<string | null>(null);
  const [showShelfPlaylistCreate, setShowShelfPlaylistCreate] = useState(false);
  const [shelfPlaylistTitle, setShelfPlaylistTitle] = useState('');

  const snapDeckRef = useRef<HTMLDivElement>(null);
  const stagePulseRef = useRef<HTMLElement>(null);
  const stageDiscoveryRef = useRef<HTMLElement>(null);
  const stageCollectionsRef = useRef<HTMLElement>(null);
  const pulseNewListRef = useRef<HTMLDivElement>(null);
  const pulsePopularListRef = useRef<HTMLDivElement>(null);
  const creatorsGridRef = useRef<HTMLDivElement>(null);
  const albumsGridRef = useRef<HTMLDivElement>(null);
  const playlistsGridRef = useRef<HTMLDivElement>(null);
  const creatorTriggerRef = useRef<HTMLButtonElement>(null);
  const genreTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileFiltersTriggerRef = useRef<HTMLButtonElement>(null);

  // Social Hooks (Likes, Follows)
  const { likedSongIds: likedIds, isLiked } = useLikes(readAddress);
  const { followedCreators: following, isFollowing, toggleFollow } = useFollows(readAddress);

  const {
    data: cachedPublicSongs = [],
    isPending: isSongsPending,
    error: songsError,
    refetch: refetchSongs,
  } = useSongs();
  const {
    data: foldsData,
    isPending: isFoldsPending,
    error: foldsError,
    refetch: refetchFolds,
  } = useMarketFolds(50, 60 * 60 * 1000, 60);
  const { data: paginatedData } = usePaginatedSongs({
    sort: 'new',
    limit: Math.max(visibleCount * 2, 50),
    offset: 0,
    genre: selectedGenres.length === 1 ? selectedGenres[0] : undefined,
    creator: selectedCreator || undefined,
    search: search.trim() || undefined,
    enabled: Boolean(
      selectedCreator || selectedGenres.length > 0 || selectedAlbumId || search.trim() || order === 'oldest'
    ),
  });
  const { data: publicAlbums = [] } = usePublicAlbums();
  const { data: selectedAlbumDetail } = useAlbumDetail(selectedAlbumId, readAddress);
  const { data: publicPlaylists = [] } = usePublicPlaylists(50);
  useCreatorPlaylists(readAddress);

  const error = songsError ?? foldsError ?? null;
  const handleRetryMarket = useCallback(() => {
    void refetchSongs();
    void refetchFolds();
  }, [refetchSongs, refetchFolds]);

  const publicSongs = useMemo<Song[]>(() => {
    const map = new Map<string, Song>();
    for (const s of cachedPublicSongs) {
      if (s && s.id) map.set(s.id, s);
    }
    if (foldsData) {
      for (const s of foldsData.newReleases?.songs || []) {
        if (s && s.id) map.set(s.id, s);
      }
      for (const s of foldsData.popular?.songs || []) {
        if (s && s.id) map.set(s.id, s);
      }
      for (const g of foldsData.genres || []) {
        for (const s of g.songs || []) {
          if (s && s.id) map.set(s.id, s);
        }
      }
      for (const c of foldsData.creators || []) {
        for (const s of c.songs || []) {
          if (s && s.id) map.set(s.id, s);
        }
      }
    }
    if (paginatedData?.items) {
      for (const s of paginatedData.items) {
        if (s && s.id) map.set(s.id, s);
      }
    }
    if (selectedAlbumDetail?.songs) {
      for (const s of selectedAlbumDetail.songs) {
        if (s && s.id && s.public) map.set(s.id, s);
      }
    }
    return Array.from(map.values());
  }, [cachedPublicSongs, foldsData, paginatedData, selectedAlbumDetail]);

  const isPending = isSongsPending && isFoldsPending && publicSongs.length === 0;
  const totalPublicCount = foldsData?.newReleases?.total ?? paginatedData?.total ?? publicSongs.length;

  useEffect(() => {
    setVisibleCount(MARKET_FILTER_BATCH);
  }, [selectedCreator, selectedGenres, selectedAlbumId, search, likedOnly, followingOnly]);

  useEffect(() => {
    return store.subscribe((state) => {
      setPlaying((current) =>
        current.id === state.activeSong?.id &&
          current.active === state.isPlaying &&
          current.playlistId === state.activePlaylistId &&
          current.contextId === state.activeContextId
          ? current
          : {
            id: state.activeSong?.id,
            active: state.isPlaying,
            playlistId: state.activePlaylistId,
            contextId: state.activeContextId,
          }
      );
    });
  }, []);

  const albumsMap = useMemo(() => {
    const map = new Map<string, Album>();
    for (const album of publicAlbums) {
      map.set(album.id, album);
    }
    return map;
  }, [publicAlbums]);

  const songsById = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of publicSongs) {
      map.set(s.id, s);
    }
    return map;
  }, [publicSongs]);

  // Extract unique creators & batch-resolve paired identities + nicknames + bios
  const rawCreatorAddresses = useMemo(() => {
    const set = new Set<string>();
    for (const song of publicSongs) {
      if (song.creator) set.add(song.creator);
    }
    return Array.from(set);
  }, [publicSongs]);

  const creatorAddressesKey = useMemo(
    () =>
      Array.from(new Set(rawCreatorAddresses.map((a) => (a.startsWith('0x') ? a.toLowerCase() : a))))
        .sort()
        .join(','),
    [rawCreatorAddresses]
  );

  const [creatorPairs, setCreatorPairs] = useState<WalletPairProfile[]>([]);

  useEffect(() => {
    if (!creatorAddressesKey) return;
    const addresses = creatorAddressesKey.split(',').filter(Boolean);
    let active = true;
    fetchUserProfilesBatch(addresses).then((users) => {
      if (active) setCreatorPairs(users);
    });
    return () => {
      active = false;
    };
  }, [creatorAddressesKey]);

  const creatorGroups = useMemo<CreatorGroup[]>(() => {
    const pairByAddr = new Map<string, WalletPairProfile>();
    for (const p of creatorPairs) {
      if (p.evmAddress) pairByAddr.set(p.evmAddress.toLowerCase(), p);
      if (p.svmAddress) pairByAddr.set(p.svmAddress.toLowerCase(), p);
    }

    const groups: CreatorGroup[] = [];

    for (const raw of rawCreatorAddresses) {
      const lower = raw.toLowerCase();
      const pair = pairByAddr.get(lower);
      const cached = readCachedProfile(raw);
      const rawNickname = sanitizeCreatorNickname(
        pair?.nickname?.trim() || cached?.nickname?.trim() || null,
        raw
      );
      const rawAvatar = pair?.avatar?.trim() || cached?.avatar?.trim() || null;
      const rawBio = pair?.bio?.trim() || cached?.bio?.trim() || null;
      const rawBanner = pair?.banner?.trim() || cached?.banner?.trim() || null;
      const rawSocials = Array.isArray(pair?.socials)
        ? pair!.socials
        : Array.isArray(cached?.socials)
          ? cached!.socials
          : [];
      const nicknameKey = rawNickname ? rawNickname.toLowerCase() : null;

      const candidateAddresses = new Set<string>([lower]);
      if (pair?.evmAddress) candidateAddresses.add(pair.evmAddress.toLowerCase());
      if (pair?.svmAddress) candidateAddresses.add(pair.svmAddress.toLowerCase());

      const shortAddr = formatShortAddr(raw);

      const existing = groups.find(
        (g) =>
          Array.from(candidateAddresses).some((addr) => g.addresses.has(addr)) ||
          (nicknameKey !== null && g.nicknameKey === nicknameKey)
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
          addresses: candidateAddresses,
        });
      }
    }

    return groups.sort((a, b) => a.label.localeCompare(b.label));
  }, [rawCreatorAddresses, creatorPairs]);

  const resolveCreatorLabel = (address: string) => {
    if (!address) return 'ANONYMOUS';
    const lower = address.toLowerCase();
    const found = creatorGroups.find((g) => g.addresses.has(lower));
    if (found) return found.label;
    return formatShortAddr(address);
  };

  const handleSelectCreatorAddress = (rawAddress: string) => {
    const group = findCreatorGroup(creatorGroups, rawAddress);
    const targetSlug = group ? (group.nicknameKey ? group.label : group.key) : rawAddress;
    setSelectedCreator((prev) => {
      if (!prev) return targetSlug;
      const prevGroup = findCreatorGroup(creatorGroups, prev);
      if (group && prevGroup && group.key === prevGroup.key) return null;
      return prev.toLowerCase() === targetSlug.toLowerCase() ? null : targetSlug;
    });
  };

  const uniqueGenres = useMemo(() => {
    const map = new Map<string, string>();
    for (const song of publicSongs) {
      for (const tag of normalizeTags(song.genres)) {
        const key = tag.toLowerCase();
        if (!map.has(key)) {
          map.set(key, tag);
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [publicSongs]);

  const filteredCreatorGroups = useMemo(() => {
    const q = creatorQuery.trim().toLowerCase();
    if (!q) return creatorGroups;
    const qSlug = normalizeSlugKey(q);
    return creatorGroups.filter(
      (g) =>
        g.label.toLowerCase().includes(q) ||
        (qSlug !== '' && normalizeSlugKey(g.label).includes(qSlug)) ||
        Array.from(g.addresses).some((addr) => addr.includes(q))
    );
  }, [creatorGroups, creatorQuery]);

  const filteredGenres = useMemo(() => {
    const q = genreQuery.trim().toLowerCase();
    if (!q) return uniqueGenres;
    return uniqueGenres.filter((g) => g.toLowerCase().includes(q));
  }, [uniqueGenres, genreQuery]);

  const toggleGenre = (genre: string) => {
    setSelectedGenres((prev) => {
      const lower = genre.toLowerCase();
      const exists = prev.some((g) => g.toLowerCase() === lower);
      if (exists) {
        return prev.filter((g) => g.toLowerCase() !== lower);
      }
      return [...prev, genre];
    });
  };

  // All followed creator addresses (expanded via creatorGroups wallet pairs)
  const followedAddressSet = useMemo(() => {
    const set = new Set<string>();
    for (const f of following) {
      const lower = f.toLowerCase();
      set.add(lower);
      const grp = findCreatorGroup(creatorGroups, lower);
      if (grp) {
        for (const addr of grp.addresses) set.add(addr);
      }
    }
    return set;
  }, [following, creatorGroups]);

  const [directCreatorProfile, setDirectCreatorProfile] = useState<WalletPairProfile | null>(null);

  useEffect(() => {
    const slug = selectedCreator?.trim().replace(/^@+/, '').trim();
    if (!slug) {
      setDirectCreatorProfile(null);
      return;
    }
    let active = true;
    fetchUserProfile(slug).then((prof) => {
      if (active) setDirectCreatorProfile(prof);
    });
    return () => {
      active = false;
    };
  }, [selectedCreator]);

  // Apply filters and ordering
  const displayedSongs = useMemo(() => {
    let list = [...publicSongs];
    let preserveAlbumOrder = false;

    if (selectedAlbumId) {
      const targetAlbum = selectedAlbumDetail ?? albumsMap.get(selectedAlbumId) ?? null;
      if (targetAlbum) {
        const ordered = resolveAlbumSongs(targetAlbum, publicSongs).filter((s) => s.public);
        list = ordered;
        preserveAlbumOrder = true;
      } else {
        list = list.filter((s) => s.album_ids?.includes(selectedAlbumId) ?? false);
      }
    }

    if (selectedCreator) {
      const lower = selectedCreator.trim().replace(/^@+/, '').trim().toLowerCase();
      const group = findCreatorGroup(creatorGroups, selectedCreator);
      const targetAddresses = new Set<string>(group ? group.addresses : [lower]);
      if (directCreatorProfile?.evmAddress) {
        targetAddresses.add(directCreatorProfile.evmAddress.toLowerCase());
      }
      if (directCreatorProfile?.svmAddress) {
        targetAddresses.add(directCreatorProfile.svmAddress.toLowerCase());
      }
      list = list.filter(
        (s) =>
          Boolean(s.creator && targetAddresses.has(s.creator.toLowerCase())) ||
          Boolean(group && s.creator && group.addresses.has(s.creator.toLowerCase()))
      );
      list.sort((a, b) => {
        const tsA = a.published_at || a.created_at;
        const tsB = b.published_at || b.created_at;
        const timeA = tsA ? new Date(tsA).getTime() : 0;
        const timeB = tsB ? new Date(tsB).getTime() : 0;
        return timeB - timeA;
      });
      return list;
    }

    if (likedOnly) {
      list = list.filter((s) => isLiked(s.id));
    }

    if (followingOnly) {
      list = list.filter((s) => Boolean(s.creator && followedAddressSet.has(s.creator.toLowerCase())));
    }

    if (selectedGenres.length > 0) {
      const targetSet = new Set(selectedGenres.map((g) => g.toLowerCase()));
      list = list.filter((s) =>
        normalizeTags(s.genres).some((t) => targetSet.has(t.toLowerCase()))
      );
    }

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const qSlug = normalizeSlugKey(q);
      list = list.filter((s) => {
        const group = creatorGroups.find((g) => s.creator && g.addresses.has(s.creator.toLowerCase()));
        return (
          s.title.toLowerCase().includes(q) ||
          (qSlug !== '' && normalizeSlugKey(s.title).includes(qSlug)) ||
          normalizeTags(s.tags).some((t) => t.toLowerCase().includes(q)) ||
          s.creator.toLowerCase().includes(q) ||
          Boolean(group?.label.toLowerCase().includes(q)) ||
          Boolean(qSlug !== '' && group && normalizeSlugKey(group.label).includes(qSlug))
        );
      });
    }

    if (!preserveAlbumOrder || order === 'oldest') {
      list.sort((a, b) => {
        const tsA = a.published_at || a.created_at;
        const tsB = b.published_at || b.created_at;
        const timeA = tsA ? new Date(tsA).getTime() : 0;
        const timeB = tsB ? new Date(tsB).getTime() : 0;
        return order === 'latest' ? timeB - timeA : timeA - timeB;
      });
    }

    return list;
  }, [
    publicSongs,
    albumsMap,
    selectedAlbumId,
    selectedAlbumDetail,
    selectedCreator,
    directCreatorProfile,
    likedOnly,
    followingOnly,
    followedAddressSet,
    isLiked,
    selectedGenres,
    search,
    order,
    creatorGroups,
  ]);

  const newReleasesAll = useMemo<Song[]>(() => {
    const foldSongs = foldsData?.newReleases?.songs || [];
    const seen = new Set(foldSongs.map((s) => s.id));
    const rest = publicSongs.filter((s) => !seen.has(s.id));
    return [...foldSongs, ...rest].sort((a, b) => {
      const tsA = a.published_at || a.created_at;
      const tsB = b.published_at || b.created_at;
      const tA = tsA ? new Date(tsA).getTime() : 0;
      const tB = tsB ? new Date(tsB).getTime() : 0;
      return tB - tA;
    });
  }, [foldsData, publicSongs]);

  const popularAll = useMemo<Song[]>(() => {
    const foldSongs = foldsData?.popular?.songs || [];
    const seen = new Set(foldSongs.map((s) => s.id));
    const rest = publicSongs.filter((s) => !seen.has(s.id));
    return [...foldSongs, ...rest].sort((a, b) => {
      const playsDiff = (b.plays ?? 0) - (a.plays ?? 0);
      if (playsDiff !== 0) return playsDiff;
      const tsA = a.published_at || a.created_at;
      const tsB = b.published_at || b.created_at;
      const tA = tsA ? new Date(tsA).getTime() : 0;
      const tB = tsB ? new Date(tsB).getTime() : 0;
      return tB - tA;
    });
  }, [foldsData, publicSongs]);

  const newReleaseGroups = useMemo(() => groupSongs(newReleasesAll), [newReleasesAll]);
  const popularGroups = useMemo(() => groupSongs(popularAll), [popularAll]);

  const newReleasePlayable = useMemo<Song[]>(() => {
    return newReleaseGroups.map(
      (versions) =>
        versions.find((item) => item.id === selected[versions[0].family ?? versions[0].id]) ??
        versions[0]
    );
  }, [newReleaseGroups, selected]);

  const popularPlayable = useMemo<Song[]>(() => {
    return popularGroups.map(
      (versions) =>
        versions.find((item) => item.id === selected[versions[0].family ?? versions[0].id]) ??
        versions[0]
    );
  }, [popularGroups, selected]);

  const creatorItems = useMemo(() => {
    return creatorGroups
      .map((group) => {
        const songs = popularPlayable.filter(
          (s) => s.creator && group.addresses.has(s.creator.toLowerCase())
        );
        const totalPlays = songs.reduce((sum, s) => sum + (s.plays ?? 0), 0);
        return { group, songs, totalPlays };
      })
      .filter((item) => item.songs.length > 0)
      .sort((a, b) => b.totalPlays - a.totalPlays || b.songs.length - a.songs.length);
  }, [creatorGroups, popularPlayable]);

  const genreItems = useMemo(() => {
    const map = new Map<string, { label: string; songs: Song[] }>();
    for (const song of popularPlayable) {
      for (const tag of normalizeTags(song.genres)) {
        const key = tag.toLowerCase();
        const existing = map.get(key);
        if (existing) {
          existing.songs.push(song);
        } else {
          map.set(key, { label: tag.toUpperCase(), songs: [song] });
        }
      }
    }
    return Array.from(map.entries())
      .map(([key, v]) => ({
        key,
        label: v.label,
        total: v.songs.length,
        songs: v.songs,
      }))
      .sort((a, b) => b.total - a.total);
  }, [popularPlayable]);

  const genreLabelsForCovers = useMemo(() => genreItems.map((g) => g.label), [genreItems]);
  const { data: genreCovers } = useGenreCovers(genreLabelsForCovers);

  const selectedCreatorGroup = useMemo(
    () => findCreatorGroup(creatorGroups, selectedCreator),
    [creatorGroups, selectedCreator]
  );

  const selectedCreatorCanonicalAddr = useMemo(() => {
    if (selectedCreatorGroup) return selectedCreatorGroup.key;
    if (directCreatorProfile?.evmAddress) return directCreatorProfile.evmAddress.toLowerCase();
    if (directCreatorProfile?.svmAddress) return directCreatorProfile.svmAddress.toLowerCase();
    return selectedCreator?.trim() || null;
  }, [selectedCreatorGroup, directCreatorProfile, selectedCreator]);

  const {
    stats: selectedCreatorSocial,
    toggleFollow: toggleFollowSelectedCreator,
  } = useCreatorSocial(selectedCreatorCanonicalAddr, readAddress);
  const isFollowingSelectedCreator = Boolean(selectedCreatorSocial?.isFollowed);

  const selectedCreatorLabel = useMemo(() => {
    if (!selectedCreator) return null;
    if (selectedCreatorGroup) return selectedCreatorGroup.label;
    const cleanDirect = sanitizeCreatorNickname(
      directCreatorProfile?.nickname,
      selectedCreatorCanonicalAddr || selectedCreator
    );
    if (cleanDirect) return cleanDirect;
    const raw = selectedCreator.trim();
    if ((raw.startsWith('0x') && raw.length > 14) || raw.length >= 32) {
      return formatShortAddr(raw);
    }
    return raw;
  }, [selectedCreator, selectedCreatorGroup, directCreatorProfile, selectedCreatorCanonicalAddr]);

  useEffect(() => {
    const handlePopState = () => {
      setSelectedCreator(marketCreator(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const slug = selectedCreatorGroup
      ? selectedCreatorGroup.nicknameKey
        ? selectedCreatorGroup.label
        : selectedCreatorGroup.key
      : selectedCreator;
    const nextPath = marketPath(slug);
    if (window.location.pathname !== nextPath) {
      window.history.replaceState(null, '', nextPath);
    }
  }, [selectedCreator, selectedCreatorGroup]);

  const selectedAlbum = useMemo(
    () => (selectedAlbumId ? selectedAlbumDetail ?? albumsMap.get(selectedAlbumId) ?? null : null),
    [albumsMap, selectedAlbumDetail, selectedAlbumId]
  );

  const hasFilterPills = Boolean(
    selectedGenres.length > 0 ||
    selectedAlbumId ||
    likedOnly ||
    followingOnly ||
    search.trim()
  );

  const hasActiveFilters = Boolean(selectedCreator || hasFilterPills || order === 'oldest');
  const isCreatorStudioView = Boolean(selectedCreator);
  const isMatrixView = !isCreatorStudioView && !hasFilterPills && order === 'latest';

  const clearAllFilters = () => {
    setSelectedCreator(null);
    setSelectedGenres([]);
    setSelectedAlbumId(null);
    setLikedOnly(false);
    setFollowingOnly(false);
    setSearch('');
    setOrder('latest');
  };

  const activeStageIndex = Math.max(0, MARKET_STAGES.indexOf(activeStage));
  const { scrollToStage: snapScrollToIndex } = useSnapDeck({
    deckRef: snapDeckRef,
    stageCount: MARKET_STAGES.length,
    activeIndex: activeStageIndex,
    onStep: (idx) => {
      const next = MARKET_STAGES[idx] ?? 'pulse';
      setActiveStage((prev) => (prev === next ? prev : next));
    },
    disabled: !isMatrixView,
  });

  const scrollToStage = useCallback(
    (stage: SnapStageId) => {
      const idx = MARKET_STAGES.indexOf(stage);
      snapScrollToIndex(idx < 0 ? 0 : idx);
    },
    [snapScrollToIndex],
  );

  const handleSnapScroll = useCallback(() => {
    const container = snapDeckRef.current;
    if (!container) return;
    const scrollTop = container.scrollTop;
    const stageH = container.clientHeight || 1;
    const idx = Math.max(0, Math.min(MARKET_STAGES.length - 1, Math.round(scrollTop / stageH)));
    const nextStage: SnapStageId = MARKET_STAGES[idx] ?? 'pulse';
    setActiveStage((prev) => (prev === nextStage ? prev : nextStage));
  }, []);

  // Viewport-aware ResizeObserver adaptive page sizes across all 3 snap stages (zero bottom clipping!)
  useEffect(() => {
    if (!isMatrixView || typeof window === 'undefined') return;

    const recalc = () => {
      const isMobile = window.innerWidth <= 768;

      const pulseEl =
        (pulseNewListRef.current && pulseNewListRef.current.clientHeight > 0
          ? pulseNewListRef.current
          : pulsePopularListRef.current) ?? null;
      if (pulseEl && pulseEl.clientHeight > 0) {
        const rowPitch = isMobile ? 58 : 56;
        const safeH = Math.max(0, pulseEl.clientHeight - 8);
        const fit = Math.floor((safeH + 4) / rowPitch);
        const nextPulse = Math.max(3, Math.min(6, fit));
        setPulseRowsPerPage((prev) => (prev === nextPulse ? prev : nextPulse));
      }

      if (!isMobile) {
        setCreatorsPerPage((prev) => (prev === 6 ? prev : 6));
        setAlbumsPerPage((prev) => (prev === 6 ? prev : 6));
      } else {
        const cEl = creatorsGridRef.current;
        if (cEl && cEl.clientHeight > 0) {
          const fit = Math.floor((Math.max(0, cEl.clientHeight - 6) + 8) / 64);
          const next = Math.max(3, Math.min(6, fit));
          setCreatorsPerPage((prev) => (prev === next ? prev : next));
        }
        const aEl = albumsGridRef.current;
        if (aEl && aEl.clientHeight > 0) {
          const fit = Math.floor((Math.max(0, aEl.clientHeight - 6) + 8) / 68);
          const next = Math.max(3, Math.min(6, fit));
          setAlbumsPerPage((prev) => (prev === next ? prev : next));
        }
      }

      const pEl = playlistsGridRef.current;
      if (pEl && pEl.clientHeight > 0) {
        const fit = Math.floor((Math.max(0, pEl.clientHeight - 6) + 6) / 60);
        const next = Math.max(3, Math.min(6, fit));
        setPlaylistsPerPage((prev) => (prev === next ? prev : next));
      }
    };

    recalc();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(recalc) : null;
    if (ro) {
      if (pulseNewListRef.current) ro.observe(pulseNewListRef.current);
      if (pulsePopularListRef.current) ro.observe(pulsePopularListRef.current);
      if (creatorsGridRef.current) ro.observe(creatorsGridRef.current);
      if (albumsGridRef.current) ro.observe(albumsGridRef.current);
      if (playlistsGridRef.current) ro.observe(playlistsGridRef.current);
    }
    window.addEventListener('resize', recalc);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', recalc);
    };
  }, [isMatrixView, pulseMobileTab, discoveryMobileTab, collectionsMobileTab, publicSongs.length]);

  const handlePlaySong = (
    song: Song,
    contextSongs?: Song[],
    contextId: string = 'market:feed',
  ): Promise<boolean> => {
    const isPlayingThis =
      playing.active &&
      playing.id === song.id &&
      (playing.contextId ?? 'market:feed') === contextId;
    if (isPlayingThis) {
      void store.setPlaying(false);
      return Promise.resolve(false);
    }
    const queueList = contextSongs && contextSongs.length > 0 ? contextSongs : displayedSongs;
    return store.playSong(song, queueList, null, contextId);
  };

  const handlePlayCollection = (songs: Song[], contextId: string, playlistId?: string | null, label?: string) => {
    if (!songs || songs.length === 0) return;
    void store.playCollection(songs, contextId, playlistId ?? null, label ? { label } : undefined);
  };

  const handlePlayPlaylist = (playlist: Playlist) => {
    const resolved = (playlist.song_ids || [])
      .map((id) => songsById.get(id))
      .filter((s): s is Song => Boolean(s));
    if (resolved.length === 0) {
      toast.error('This playlist has no playable public tracks yet.');
      return;
    }
    const wasPlayingThis = playing.active && playing.playlistId === playlist.id;
    void store.playCollection(resolved, `playlist:${playlist.id}`, playlist.id, {
      domain: 'playlist',
      id: `playlist:${playlist.id}`,
      label: playlist.title,
      isPrivate: !playlist.public,
    });
    if (!wasPlayingThis) {
      recordPlaylistPlayApi(playlist.id);
    }
  };

  const handlePlayAlbum = async (album: Album) => {
    let albumSongs = resolveAlbumSongs(album, publicSongs).filter((s) => s.public);
    const expectedCount = album.public_song_count ?? album.song_ids?.length ?? album.song_count ?? 0;

    if (albumSongs.length === 0 || (expectedCount > 0 && albumSongs.length < expectedCount)) {
      try {
        const res = await api.fetch(`/api/albums/${encodeURIComponent(album.id)}`);
        if (res.ok) {
          const detail = (await res.json()) as Album;
          const resolved = resolveAlbumSongs(detail, publicSongs).filter((s) => s.public);
          if (resolved.length > 0) {
            albumSongs = resolved;
          }
        }
      } catch {
        // Fall through to locally resolved songs if detail fetch fails
      }
    }

    if (albumSongs.length === 0) {
      toast.error('No public tracks in this album.');
      return;
    }
    void store.playCollection(albumSongs, `album:${album.id}`, null, {
      domain: 'album',
      id: `album:${album.id}`,
      label: album.title,
      isPrivate: false,
    });
  };

  const handleRemoveSongFromExpandedPlaylist = async (
    playlist: Playlist,
    songId: string,
    songTitle: string
  ) => {
    if (!readAddress) return;
    try {
      await removeSongFromPlaylistApi(playlist.id, songId, readAddress);
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Removed "${songTitle}" from "${playlist.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to remove track');
    }
  };

  const handleDeletePlaylistInMarket = async (playlist: Playlist) => {
    if (!readAddress) return;
    setDeletingPlaylist(true);
    try {
      await deletePlaylistApi(playlist.id, readAddress);
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      if (expandedPlaylistId === playlist.id) setExpandedPlaylistId(null);
      setDeletePlaylistTarget(null);
      toast.success(`Deleted playlist "${playlist.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete playlist');
    } finally {
      setDeletingPlaylist(false);
    }
  };

  const handleCreateShelfPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!readAddress) {
      openGate();
      return;
    }
    const title = shelfPlaylistTitle.trim();
    if (!title) return;
    setCreatingPlaylist(true);
    try {
      await createPlaylistApi(
        {
          title,
          creator: readAddress,
          song_ids: [],
          cover: '',
          public: true,
        },
        readAddress
      );
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Created playlist "${title}"`);
      setShelfPlaylistTitle('');
      setShowShelfPlaylistCreate(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create playlist');
    } finally {
      setCreatingPlaylist(false);
    }
  };

  const handleShareSong = (s: Song) => {
    const group = findCreatorGroup(creatorGroups, s.creator);
    const creatorSlug = group?.nicknameKey ? group.label : s.creator;
    const album = (s.album_ids ?? []).map((id) => albumsMap.get(id)).find(Boolean) ?? null;
    setShareData(songToShareData(s, creatorSlug, false, album?.cover || null));
  };

  const renderSongCard = (versions: Song[], contextSongs: Song[], contextId: string) => {
    const family = versions[0].family ?? versions[0].id;
    const song = versions.find((item) => item.id === selected[family]) ?? versions[0];
    const isPlayingThis =
      playing.active &&
      playing.id === song.id &&
      (playing.contextId ?? 'default') === contextId;

    const album = (song.album_ids ?? []).map((id) => albumsMap.get(id)).find(Boolean) ?? null;
    const albumTitle = album?.title || song.album_title || null;
    const albumCover = album?.cover || null;

    return (
      <Card
        key={`${contextId}-${family}`}
        variant="market"
        song={song}
        versions={versions}
        albumTitle={albumTitle}
        albumCover={albumCover}
        isPlayingThis={isPlayingThis}
        onPlayToggle={() => handlePlaySong(song, contextSongs, contextId)}
        onSelectVersion={(version) => {
          setSelected((current) => ({ ...current, [family]: version.id }));
          if (
            versions.some((item) => item.id === playing.id) &&
            (playing.contextId ?? 'market:feed') === contextId
          ) {
            store.setActiveSong(version, undefined, null, contextId);
          }
        }}
        selectedGenres={selectedGenres}
        onSelectGenre={toggleGenre}
        onSelectCreator={handleSelectCreatorAddress}
        onShare={handleShareSong}
      />
    );
  };

  const groupedDisplayed = useMemo(() => groupSongs(displayedSongs), [displayedSongs]);
  const visibleGroups = useMemo(
    () => groupedDisplayed.slice(0, visibleCount),
    [groupedDisplayed, visibleCount]
  );

  const guideView = { creatorOpen, genreOpen };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;
  useGuideOwner({
    id: 'market',
    scope: 'market',
    handles: (step) => step.owner === 'market' || step.id === 'K5',
    prepare: ({ step, bind }) => {
      const displayed = groupedDisplayed.map(
        (versions) =>
          versions.find((song) => song.id === selected[versions[0].family ?? versions[0].id]) ??
          versions[0]
      );
      const songId = ['M4', 'M5', 'K5'].includes(step.id) ? bind('song', displayed[0]?.id) : undefined;
      const view = prepareViews(
        guideView,
        () => guideViewRef.current,
        { creatorOpen: setCreatorOpen, genreOpen: setGenreOpen },
        { creatorOpen: step.id === 'M2', genreOpen: step.id === 'M3' }
      );
      if (['M4', 'M5', 'K5'].includes(step.id) && !displayed.some((song) => song.id === songId))
        return {
          ...view,
          target: 'market.empty',
          description: isPending ? 'Tracks are loading.' : 'Change or clear your filters to find a track.',
        };
      return { ...view, entity: songId, focus: ['M2', 'M3'].includes(step.id) ? 'input' : undefined };
    },
  });

  // ---------------------------------------------------------------------------
  // 1. DEDICATED CREATOR STUDIO VIEW (`/:creator`)
  // ---------------------------------------------------------------------------
  if (isCreatorStudioView) {
    const creatorPlayableSongs = groupedDisplayed.map(
      (versions) =>
        versions.find((item) => item.id === selected[versions[0].family ?? versions[0].id]) ??
        versions[0]
    );
    const totalCreatorStreams = creatorPlayableSongs.reduce((acc, s) => acc + (s.plays ?? 0), 0);
    const creatorCtx = `creator:${selectedCreatorCanonicalAddr || selectedCreator}`;
    const isPlayingCreatorAll = playing.active && playing.contextId === creatorCtx;
    const isSelfCreator = Boolean(
      readAddress &&
      ((selectedCreatorCanonicalAddr &&
        selectedCreatorCanonicalAddr.toLowerCase() === readAddress.toLowerCase()) ||
        selectedCreatorGroup?.addresses.has(readAddress.toLowerCase()))
    );
    const creatorAvatar =
      selectedCreatorGroup?.avatar || directCreatorProfile?.avatar?.trim() || null;
    const creatorBio =
      selectedCreatorGroup?.bio || directCreatorProfile?.bio?.trim() || null;
    const creatorBanner =
      selectedCreatorGroup?.banner || directCreatorProfile?.banner?.trim() || null;
    const creatorSocials =
      (selectedCreatorGroup?.socials && selectedCreatorGroup.socials.length > 0
        ? selectedCreatorGroup.socials
        : directCreatorProfile?.socials) || [];
    const creatorCustomNickname =
      sanitizeCreatorNickname(
        selectedCreatorGroup?.nicknameKey
          ? selectedCreatorGroup.label
          : directCreatorProfile?.nickname,
        selectedCreatorCanonicalAddr
      ) || sanitizeCreatorNickname(selectedCreator, selectedCreatorCanonicalAddr);

    return (
      <div className={`market-container creator-studio-container ${className}`}>
        {/* Creator Studio Header */}
        <header className="creator-studio-header">
          <div className="creator-studio-top-row">
            <button
              type="button"
              className="creator-back-btn"
              onClick={() => setSelectedCreator(null)}
            >
              <ArrowLeft size={13} />
              <span>MARKET</span>
            </button>

            <div className="creator-studio-actions">
              {!isSelfCreator && selectedCreatorCanonicalAddr && (
                <button
                  type="button"
                  className={`creator-follow-btn ${isFollowingSelectedCreator ? 'is-following' : ''}`}
                  onClick={(e) => toggleFollowSelectedCreator(e)}
                >
                  {isFollowingSelectedCreator ? (
                    <>
                      <UserCheck size={13} />
                      <span>FOLLOWING</span>
                    </>
                  ) : (
                    <>
                      <UserPlus size={13} />
                      <span>FOLLOW</span>
                    </>
                  )}
                </button>
              )}

              {creatorPlayableSongs.length > 0 && (
                <button
                  type="button"
                  className={`creator-playall-btn ${isPlayingCreatorAll ? 'active' : ''}`}
                  onClick={() => handlePlayCollection(creatorPlayableSongs, creatorCtx)}
                >
                  {isPlayingCreatorAll ? <Pause size={13} /> : <Play size={13} />}
                  <span>{isPlayingCreatorAll ? 'PAUSE' : 'PLAY ALL'}</span>
                </button>
              )}

              <Tooltip title="Share">
                <button
                  type="button"
                  className="creator-share-btn"
                  onClick={() => setCreatorShareOpen(true)}
                  aria-label="Share creator link"
                >
                  <Share2 size={13} />
                </button>
              </Tooltip>
            </div>
          </div>

          <CreatorProfileCard
            variant="creator"
            address={selectedCreatorCanonicalAddr}
            addresses={selectedCreatorGroup?.addresses}
            songs={creatorPlayableSongs}
            nickname={creatorCustomNickname}
            avatar={creatorAvatar}
            bio={creatorBio}
            banner={creatorBanner}
            socials={creatorSocials}
            statsSlot={
              <div className="creator-studio-stats">
                <Tooltip title="Published tracks">
                  <div className="creator-stat-chip">
                    <Music size={10} className="creator-stat-icon" />
                    <span className="creator-stat-value">{creatorPlayableSongs.length}</span>
                    <span className="creator-stat-label">TRACKS</span>
                  </div>
                </Tooltip>
                <Tooltip title="Total streams">
                  <div className="creator-stat-chip">
                    <Headphones size={10} className="creator-stat-icon" />
                    <span className="creator-stat-value">{totalCreatorStreams}</span>
                    <span className="creator-stat-label">STREAMS</span>
                  </div>
                </Tooltip>
                <Tooltip title="Followers">
                  <div className="creator-stat-chip">
                    <Users size={10} className="creator-stat-icon" />
                    <span className="creator-stat-value">{selectedCreatorSocial?.followers ?? 0}</span>
                    <span className="creator-stat-label">FOLLOWERS</span>
                  </div>
                </Tooltip>
                <Tooltip title="Following">
                  <div className="creator-stat-chip">
                    <UserCheck size={10} className="creator-stat-icon" />
                    <span className="creator-stat-value">{selectedCreatorSocial?.following ?? 0}</span>
                    <span className="creator-stat-label">FOLLOWING</span>
                  </div>
                </Tooltip>
              </div>
            }
          />
        </header>

        {/* Published Songs Timeline List (Base Waveform + Timed Comments) */}
        <div className="creator-studio-tracks panel scrollable">
          {groupedDisplayed.length === 0 ? (
            <div className="market-empty" data-guide="market.empty">
              <span className="market-empty-title">{isPending ? 'LOADING' : 'NO PUBLISHED TRACKS'}</span>
            </div>
          ) : (
            groupedDisplayed.map((versions) => {
              const family = versions[0].family ?? versions[0].id;
              const song = versions.find((item) => item.id === selected[family]) ?? versions[0];
              const isPlayingThis =
                playing.active &&
                playing.id === song.id &&
                (playing.contextId ?? 'default') === creatorCtx;

              return (
                <Timeline
                  key={family}
                  song={song}
                  creatorSlug={creatorCustomNickname || selectedCreatorCanonicalAddr || selectedCreator}
                  versions={versions}
                  isPlayingThis={isPlayingThis}
                  onPlayToggle={() => handlePlaySong(song, creatorPlayableSongs, creatorCtx)}
                  onSelectVersion={(version) => {
                    setSelected((current) => ({ ...current, [family]: version.id }));
                    if (
                      versions.some((item) => item.id === playing.id) &&
                      (playing.contextId ?? 'market:feed') === creatorCtx
                    ) {
                      store.setActiveSong(version, undefined, null, creatorCtx);
                    }
                  }}
                  onSelectGenre={(genre) => {
                    setSelectedCreator(null);
                    toggleGenre(genre);
                  }}
                  onShare={handleShareSong}
                />
              );
            })
          )}
        </div>

        <ShareModal
          isOpen={Boolean(shareData)}
          onClose={() => setShareData(null)}
          data={shareData}
        />

        <ShareUrlModal
          isOpen={creatorShareOpen}
          onClose={() => setCreatorShareOpen(false)}
          creator={creatorCustomNickname || selectedCreatorCanonicalAddr || selectedCreator || ''}
        />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // 2. MAIN `/market` VIEW — OPTION A: "THE VERTICAL SNAP-DECK"
  // ---------------------------------------------------------------------------
  const GENRES_PER_PAGE = 6;

  const activeFilterCount =
    (likedOnly ? 1 : 0) +
    (followingOnly ? 1 : 0) +
    (selectedCreator ? 1 : 0) +
    selectedGenres.length +
    (selectedAlbumId ? 1 : 0) +
    (order === 'oldest' ? 1 : 0);

  const newTotalPages = Math.max(1, Math.ceil(newReleasePlayable.length / pulseRowsPerPage));
  const clampedNewPage = Math.min(newPage, newTotalPages - 1);
  const visibleNewRows = newReleasePlayable.slice(
    clampedNewPage * pulseRowsPerPage,
    (clampedNewPage + 1) * pulseRowsPerPage
  );

  const popularTotalPages = Math.max(1, Math.ceil(popularPlayable.length / pulseRowsPerPage));
  const clampedPopularPage = Math.min(popularPage, popularTotalPages - 1);
  const visiblePopularRows = popularPlayable.slice(
    clampedPopularPage * pulseRowsPerPage,
    (clampedPopularPage + 1) * pulseRowsPerPage
  );

  const genreTotalPages = Math.max(1, Math.ceil(genreItems.length / GENRES_PER_PAGE));
  const clampedGenrePage = Math.min(genrePage, genreTotalPages - 1);
  const visibleGenres = genreItems.slice(
    clampedGenrePage * GENRES_PER_PAGE,
    (clampedGenrePage + 1) * GENRES_PER_PAGE
  );

  const creatorTotalPages = Math.max(1, Math.ceil(creatorItems.length / creatorsPerPage));
  const clampedCreatorPage = Math.min(creatorPage, creatorTotalPages - 1);
  const visibleCreators = creatorItems.slice(
    clampedCreatorPage * creatorsPerPage,
    (clampedCreatorPage + 1) * creatorsPerPage
  );

  const albumTotalPages = Math.max(1, Math.ceil(publicAlbums.length / albumsPerPage));
  const clampedAlbumPage = Math.min(albumPage, albumTotalPages - 1);
  const visibleAlbums = publicAlbums.slice(
    clampedAlbumPage * albumsPerPage,
    (clampedAlbumPage + 1) * albumsPerPage
  );

  const playlistTotalPages = Math.max(1, Math.ceil(publicPlaylists.length / playlistsPerPage));
  const clampedPlaylistPage = Math.min(playlistPage, playlistTotalPages - 1);
  const visiblePlaylists = publicPlaylists.slice(
    clampedPlaylistPage * playlistsPerPage,
    (clampedPlaylistPage + 1) * playlistsPerPage
  );

  const expandedPlaylist = useMemo(
    () => (expandedPlaylistId ? publicPlaylists.find((p) => p.id === expandedPlaylistId) ?? null : null),
    [publicPlaylists, expandedPlaylistId]
  );
  const expandedPlaylistSongs = useMemo(
    () =>
      expandedPlaylist
        ? (expandedPlaylist.song_ids || [])
          .map((id) => songsById.get(id))
          .filter((s): s is Song => Boolean(s))
        : [],
    [expandedPlaylist, songsById]
  );

  const recentWindowCount = foldsData?.newReleases?.lastHourCount ?? 0;

  return (
    <div className={`market-container ${className}`}>
      {/* Marketplace Header + Stage Indicator Pills */}
      <div className="market-header">
        <div className="market-header-left">
          <Glitch text="AUDIO_MARKET" className="market-title-text" />
          <div className="market-subtitle">
            {totalPublicCount} TRACKS
            {hasActiveFilters && (
              <span className="market-subtitle-filter">• {displayedSongs.length} SHOWN</span>
            )}
          </div>
        </div>

        {/* Snap-Deck Stage Quick-Jump Pills */}
        {isMatrixView && (
          <nav className="market-stage-nav" aria-label="Market stages">
            <button
              type="button"
              className={`market-stage-pill ${activeStage === 'pulse' ? 'active' : ''}`}
              onClick={() => scrollToStage('pulse')}
              aria-label="01 Pulse"
            >
              <span className="market-stage-num">01</span>
              <Activity size={11} className="market-stage-icon" />
              <span className="market-stage-label">PULSE</span>
            </button>
            <button
              type="button"
              className={`market-stage-pill ${activeStage === 'discovery' ? 'active' : ''}`}
              onClick={() => scrollToStage('discovery')}
              aria-label="02 Discovery"
            >
              <span className="market-stage-num">02</span>
              <Compass size={11} className="market-stage-icon" />
              <span className="market-stage-label">DISCOVERY</span>
            </button>
            <button
              type="button"
              className={`market-stage-pill ${activeStage === 'collections' ? 'active' : ''}`}
              onClick={() => scrollToStage('collections')}
              aria-label="03 Collections"
            >
              <span className="market-stage-num">03</span>
              <Disc3 size={11} className="market-stage-icon" />
              <span className="market-stage-label">COLLECTIONS</span>
            </button>
          </nav>
        )}
      </div>

      {/* Filter & Command Bar */}
      <div
        className={`market-filter-bar ${Boolean(search) ? 'search-open' : ''}`}
        data-guide="market-toolbar"
      >
        {/* Search Input */}
        <div className={`market-filter-search ${Boolean(search) ? 'expanded' : ''}`}>
          <button
            type="button"
            className="profile-header-search-toggle market-search-toggle-btn"
            onClick={() => marketSearchInputRef.current?.focus()}
            aria-label="Focus search"
          >
            <Search size={13} className="market-search-icon" />
          </button>
          <input
            ref={marketSearchInputRef}
            type="text"
            placeholder="SEARCH TRACKS, TAGS, CREATORS..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-guide="market.search"
            className="market-search-input"
          />
          {search && (
            <Tooltip title="Clear Search">
              <button
                type="button"
                className="market-filter-clear-btn"
                onClick={() => setSearch('')}
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            </Tooltip>
          )}
        </div>

        {/* Mobile Unified Filters Sheet Trigger */}
        <button
          ref={mobileFiltersTriggerRef}
          type="button"
          className={`market-mobile-filters-btn ${activeFilterCount > 0 ? 'has-selection' : ''}`}
          onClick={() => setMobileFiltersOpen((prev) => !prev)}
          aria-expanded={mobileFiltersOpen}
          aria-label={activeFilterCount > 0 ? `Filters (${activeFilterCount} active)` : 'Filters'}
        >
          <SlidersHorizontal size={13} />
          <span>FILTERS</span>
          {activeFilterCount > 0 && (
            <span className="market-mobile-filters-count">{activeFilterCount}</span>
          )}
        </button>

        <Popover
          open={mobileFiltersOpen}
          onClose={() => setMobileFiltersOpen(false)}
          anchorRef={mobileFiltersTriggerRef}
          placement="bottom"
          align="end"
          mobileSheet
          sheetTitle="MARKET FILTERS"
          className="market-mobile-filters-sheet"
          role="dialog"
          ariaLabel="Market filters"
        >
          <div className="market-sheet-section">
            <span className="market-config-label">QUICK FILTERS</span>
            <div className="market-sheet-row">
              <button
                type="button"
                className={`market-quick-filter-btn liked ${likedOnly ? 'active' : ''}`}
                onClick={() => setLikedOnly((prev) => !prev)}
                aria-pressed={likedOnly}
              >
                <Heart size={13} fill={likedOnly ? 'currentColor' : 'none'} />
                <span>LIKED ({likedIds.length})</span>
              </button>
              <button
                type="button"
                className={`market-quick-filter-btn following ${followingOnly ? 'active' : ''}`}
                onClick={() => setFollowingOnly((prev) => !prev)}
                aria-pressed={followingOnly}
              >
                {followingOnly ? <UserCheck size={13} /> : <UserPlus size={13} />}
                <span>FOLLOWING ({following.length})</span>
              </button>
            </div>
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">SORT ORDER</span>
            <div className="market-sheet-row">
              <button
                type="button"
                className={`market-config-pill ${order === 'latest' ? 'active' : ''}`}
                onClick={() => setOrder('latest')}
              >
                LATEST
              </button>
              <button
                type="button"
                className={`market-config-pill ${order === 'oldest' ? 'active' : ''}`}
                onClick={() => setOrder('oldest')}
              >
                OLDEST
              </button>
            </div>
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">CREATORS ({creatorGroups.length})</span>
            <div className="market-popover-search">
              <Search size={12} className="market-search-icon" />
              <input
                type="text"
                placeholder="FIND CREATOR STUDIO..."
                value={creatorQuery}
                onChange={(e) => setCreatorQuery(e.target.value)}
                className="market-popover-search-input"
              />
            </div>
            <div className="market-popover-list scrollable">
              {filteredCreatorGroups.length === 0 ? (
                <div className="market-popover-empty">NONE</div>
              ) : (
                filteredCreatorGroups.map((g) => {
                  const slug = g.nicknameKey ? g.label : g.key;
                  return (
                    <button
                      key={g.key}
                      type="button"
                      className="market-popover-option"
                      onClick={() => {
                        setSelectedCreator(slug);
                        setMobileFiltersOpen(false);
                        setCreatorQuery('');
                      }}
                    >
                      <span className="market-popover-option-text">{g.label}</span>
                      <ChevronRight size={12} className="market-popover-check" />
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">GENRES ({selectedGenres.length}/{uniqueGenres.length})</span>
            <div className="market-sheet-chips">
              {uniqueGenres.map((g) => {
                const isSelected = selectedGenres.some((s) => s.toLowerCase() === g.toLowerCase());
                return (
                  <button
                    key={g}
                    type="button"
                    className={`market-config-pill ${isSelected ? 'active' : ''}`}
                    onClick={() => toggleGenre(g)}
                  >
                    {g.toUpperCase()}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="market-sheet-footer">
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  clearAllFilters();
                  setMobileFiltersOpen(false);
                }}
              >
                RESET ALL
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={() => setMobileFiltersOpen(false)}>
              DONE
            </Button>
          </div>
        </Popover>

        {/* Filters cluster (Desktop) */}
        <div className="market-filter-selects">
          {/* 1-Tap LIKED Queue Filter Pill */}
          <Tooltip title={likedOnly ? 'Clear Liked Filter' : 'Filter by Liked Tracks'}>
            <button
              type="button"
              className={`market-quick-filter-btn liked ${likedOnly ? 'active' : ''}`}
              onClick={() => setLikedOnly((prev) => !prev)}
              aria-pressed={likedOnly}
            >
              <Heart size={12} fill={likedOnly ? 'currentColor' : 'none'} />
              <span>LIKED</span>
              {likedIds.length > 0 && <span className="market-quick-count">{likedIds.length}</span>}
            </button>
          </Tooltip>

          {/* 1-Tap FOLLOWING Feed Filter Pill */}
          <Tooltip title={followingOnly ? 'Clear Following Filter' : 'Filter by Followed Creators'}>
            <button
              type="button"
              className={`market-quick-filter-btn following ${followingOnly ? 'active' : ''}`}
              onClick={() => setFollowingOnly((prev) => !prev)}
              aria-pressed={followingOnly}
            >
              {followingOnly ? <UserCheck size={12} /> : <UserPlus size={12} />}
              <span>FOLLOWING</span>
              {following.length > 0 && <span className="market-quick-count">{following.length}</span>}
            </button>
          </Tooltip>

          {/* Searchable Creator Combobox Popover */}
          <div className="market-select-wrap">
            <button
              ref={creatorTriggerRef}
              type="button"
              className={`market-popover-trigger ${selectedCreator ? 'has-selection' : ''} ${creatorOpen ? 'is-open' : ''}`}
              onClick={() => {
                setCreatorOpen((prev) => !prev);
                setGenreOpen(false);
              }}
              aria-label="Open Creator Studio"
              aria-expanded={creatorOpen}
            >
              <User size={13} className="market-select-icon" />
              <span className="market-popover-trigger-label">
                {selectedCreatorLabel
                  ? selectedCreatorLabel
                  : `CREATORS (${creatorGroups.length})`}
              </span>
              <ChevronDown size={12} className="market-popover-chevron" />
            </button>
            {selectedCreator && (
              <button
                type="button"
                className="market-filter-clear-badge"
                onClick={() => setSelectedCreator(null)}
                aria-label="Remove creator filter"
              >
                <X size={8} />
              </button>
            )}

            <Popover
              open={creatorOpen}
              onClose={() => setCreatorOpen(false)}
              anchorRef={creatorTriggerRef}
              placement="bottom"
              align="start"
              matchAnchorWidth
              mobileSheet
              sheetTitle="CREATORS"
              guideAnchor="market.creator-menu"
              className="market-popover-menu"
              role="listbox"
              ariaLabel="Creators"
            >
              <div className="market-popover-search">
                <Search size={11} className="market-search-icon" />
                <input
                  type="text"
                  placeholder="FIND CREATOR STUDIO..."
                  value={creatorQuery}
                  onChange={(e) => setCreatorQuery(e.target.value)}
                  className="market-popover-search-input"
                  autoFocus
                />
                {creatorQuery && (
                  <button
                    type="button"
                    className="market-filter-clear-btn"
                    onClick={() => setCreatorQuery('')}
                    aria-label="Clear creator search"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="market-popover-list scrollable">
                {filteredCreatorGroups.length === 0 ? (
                  <div className="market-popover-empty">NONE</div>
                ) : (
                  filteredCreatorGroups.map((g) => {
                    const slug = g.nicknameKey ? g.label : g.key;
                    return (
                      <button
                        key={g.key}
                        type="button"
                        role="option"
                        aria-selected={false}
                        className="market-popover-option"
                        onClick={() => {
                          setSelectedCreator(slug);
                          setCreatorOpen(false);
                          setCreatorQuery('');
                        }}
                      >
                        <span className="market-popover-option-text">{g.label}</span>
                        <ChevronRight size={11} className="market-popover-check" />
                      </button>
                    );
                  })
                )}
              </div>
            </Popover>
          </div>

          {/* Multi-Select Genre Popover */}
          <div className="market-select-wrap">
            <button
              ref={genreTriggerRef}
              type="button"
              className={`market-popover-trigger ${selectedGenres.length > 0 ? 'has-selection' : ''} ${genreOpen ? 'is-open' : ''}`}
              onClick={() => {
                setGenreOpen((prev) => !prev);
                setCreatorOpen(false);
              }}
              aria-label="Filter by genre"
              aria-expanded={genreOpen}
            >
              <Music size={13} className="market-select-icon" />
              <span className="market-popover-trigger-label">
                {selectedGenres.length > 0
                  ? `GENRES (${selectedGenres.length})`
                  : `GENRES (${uniqueGenres.length})`}
              </span>
              <ChevronDown size={12} className="market-popover-chevron" />
            </button>
            {selectedGenres.length > 0 && (
              <button
                type="button"
                className="market-filter-clear-badge"
                onClick={() => setSelectedGenres([])}
                aria-label="Remove genre filter"
              >
                <X size={8} />
              </button>
            )}

            <Popover
              open={genreOpen}
              onClose={() => setGenreOpen(false)}
              anchorRef={genreTriggerRef}
              placement="bottom"
              align="start"
              matchAnchorWidth
              mobileSheet
              sheetTitle="GENRES"
              guideAnchor="market.genre-menu"
              className="market-popover-menu"
              role="listbox"
              ariaLabel="Genres"
            >
              <div className="market-popover-search">
                <Search size={11} className="market-search-icon" />
                <input
                  type="text"
                  placeholder="SEARCH GENRES..."
                  value={genreQuery}
                  onChange={(e) => setGenreQuery(e.target.value)}
                  className="market-popover-search-input"
                  autoFocus
                />
                {genreQuery && (
                  <button
                    type="button"
                    className="market-filter-clear-btn"
                    onClick={() => setGenreQuery('')}
                    aria-label="Clear genre search"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="market-popover-list scrollable">
                {selectedGenres.length > 0 && !genreQuery.trim() && (
                  <button
                    type="button"
                    className="market-popover-option market-popover-clear-row"
                    onClick={() => setSelectedGenres([])}
                  >
                    <span className="market-popover-option-text">
                      CLEAR ({selectedGenres.length})
                    </span>
                    <X size={11} />
                  </button>
                )}

                {filteredGenres.length === 0 ? (
                  <div className="market-popover-empty">NONE</div>
                ) : (
                  filteredGenres.map((g) => {
                    const isSelected = selectedGenres.some(
                      (s) => s.toLowerCase() === g.toLowerCase()
                    );
                    return (
                      <button
                        key={g}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`market-popover-option ${isSelected ? 'selected' : ''}`}
                        onClick={() => toggleGenre(g)}
                      >
                        <span className="market-popover-option-text">{g.toUpperCase()}</span>
                        {isSelected && <Check size={11} className="market-popover-check" />}
                      </button>
                    );
                  })
                )}
              </div>
            </Popover>
          </div>

          {/* Single Order Toggle Icon */}
          <div className="market-order-toggle">
            <Tooltip title={order === 'latest' ? 'Order: Latest' : 'Order: Oldest'}>
              <button
                type="button"
                className={`market-order-btn ${order === 'oldest' ? 'active' : ''}`}
                onClick={() => setOrder((prev) => (prev === 'latest' ? 'oldest' : 'latest'))}
                aria-label={order === 'latest' ? 'Sort by Oldest' : 'Sort by Latest'}
              >
                {order === 'latest' ? (
                  <ArrowDownWideNarrow size={13} />
                ) : (
                  <ArrowUpNarrowWide size={13} />
                )}
              </button>
            </Tooltip>
          </div>

          {hasActiveFilters && (
            <Tooltip title="Reset">
              <button
                type="button"
                className="market-reset-filters-btn market-clear-all-btn"
                onClick={clearAllFilters}
                aria-label="Reset filters"
              >
                <RotateCcw size={12} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Active Filter Pills Bar */}
      {hasFilterPills && (
        <div className="market-active-pills" role="region" aria-label="Active filters">
          {likedOnly && (
            <button
              type="button"
              className="market-filter-pill creator"
              onClick={() => setLikedOnly(false)}
            >
              <Heart size={10} fill="currentColor" />
              <span>LIKED</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {followingOnly && (
            <button
              type="button"
              className="market-filter-pill creator"
              onClick={() => setFollowingOnly(false)}
            >
              <UserCheck size={10} />
              <span>FOLLOWING</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {selectedAlbum && (
            <button
              type="button"
              className="market-filter-pill genre"
              onClick={() => setSelectedAlbumId(null)}
            >
              <Disc3 size={10} />
              <span>{selectedAlbum.title}</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {selectedGenres.map((genre) => (
            <button
              key={genre}
              type="button"
              className="market-filter-pill genre"
              onClick={() => toggleGenre(genre)}
              aria-label={`Remove genre filter ${genre}`}
            >
              <Music size={10} />
              <span>{genre.toUpperCase()}</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          ))}

          {search.trim() && (
            <button
              type="button"
              className="market-filter-pill search"
              onClick={() => setSearch('')}
              aria-label="Clear search query"
            >
              <Search size={10} />
              <span>&ldquo;{search.trim()}&rdquo;</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          <button
            type="button"
            className="market-filter-pill-clear-all"
            onClick={clearAllFilters}
          >
            ALL
          </button>
        </div>
      )}

      {/* Main Content Area: 3-Stage Vertical Snap-Deck OR Filtered Track View */}
      {isMatrixView ? (
        <div
          key="snap-deck"
          className="market-snap-deck panel"
          data-active-stage={activeStage}
          ref={snapDeckRef}
          onScroll={handleSnapScroll}
        >
          {error && publicSongs.length === 0 ? (
            <div className="market-empty">
              <div className="alert alert-error market-error-alert" role="alert">
                <AlertCircle size={14} className="market-alert-icon" aria-hidden="true" />
                <span>{error.message || 'Could not load Market tracks.'}</span>
                <Button variant="ghost" size="xs" onClick={handleRetryMarket}>
                  RETRY
                </Button>
              </div>
            </div>
          ) : publicSongs.length === 0 ? (
            <div className="market-empty">
              <span className="market-empty-title">{isPending ? 'LOADING' : 'EMPTY'}</span>
            </div>
          ) : (
            <>
              {/* =========================================================
                  STAGE 01: THE PULSE (NEW + POPULAR)
                  Compact Track Rows with ResizeObserver Adaptive Pagination
              ========================================================= */}
              <section
                ref={stagePulseRef}
                data-stage="pulse"
                className="market-snap-stage stage-pulse"
                aria-label="Pulse: New and Popular Tracks"
              >
                {/* Mobile Column Switcher */}
                <div className="market-pulse-mobile-tabs" role="tablist" aria-label="Pulse lists">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pulseMobileTab === 'new'}
                    className={`market-pulse-mobile-tab ${pulseMobileTab === 'new' ? 'active' : ''}`}
                    onClick={() => setPulseMobileTab('new')}
                  >
                    <Sparkles size={12} />
                    <span>NEW</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pulseMobileTab === 'popular'}
                    className={`market-pulse-mobile-tab ${pulseMobileTab === 'popular' ? 'active' : ''}`}
                    onClick={() => setPulseMobileTab('popular')}
                  >
                    <Flame size={12} />
                    <span>POPULAR</span>
                  </button>
                </div>

                <div className="market-pulse-grid">
                  {/* Left Deck: NEW DROPS (Compact Rows) */}
                  <div
                    className={`market-pulse-column ${pulseMobileTab === 'new' ? 'is-mobile-active' : ''}`}
                  >
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <Sparkles size={14} className="market-shelf-icon accent" />
                        <h2 className="market-shelf-title">NEW</h2>
                        {recentWindowCount > 0 && (
                          <span className="market-live-badge">
                            +{recentWindowCount} NEW
                          </span>
                        )}
                      </div>

                      <div className="market-pulse-col-actions">
                        {newTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedNewPage <= 0}
                              onClick={() => setNewPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous new tracks page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedNewPage + 1}/{newTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedNewPage >= newTotalPages - 1}
                              onClick={() => setNewPage((p) => Math.min(newTotalPages - 1, p + 1))}
                              aria-label="Next new tracks page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                        {newReleasePlayable.length > 0 && (
                          <button
                            type="button"
                            className={`market-shelf-playall-btn ${playing.active && playing.contextId === 'new' ? 'active' : ''}`}
                            onClick={() => handlePlayCollection(newReleasePlayable, 'new')}
                            aria-label={playing.active && playing.contextId === 'new' ? 'Pause New tracks' : 'Play all New tracks'}
                          >
                            {playing.active && playing.contextId === 'new' ? (
                              <Pause size={11} />
                            ) : (
                              <Play size={11} />
                            )}
                            <span>PLAY ALL</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div ref={pulseNewListRef} className="market-pulse-rows-list">
                      {visibleNewRows.length === 0 ? (
                        <div className="market-col-empty">No new tracks yet.</div>
                      ) : (
                        visibleNewRows.map((song, idx) => {
                          const globalIdx = clampedNewPage * pulseRowsPerPage + idx;
                          const isPlayingThis =
                            playing.active &&
                            playing.id === song.id &&
                            (playing.contextId ?? 'default') === 'new';
                          return (
                            <Row
                              key={`new-${song.id}`}
                              song={song}
                              index={globalIdx}
                              isPlayingThis={isPlayingThis}
                              onPlayToggle={() => void handlePlaySong(song, newReleasePlayable, 'new')}
                              onSelectCreator={handleSelectCreatorAddress}
                              onSelectGenre={toggleGenre}
                              onShare={handleShareSong}
                            />
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* Right Deck: POPULAR VELOCITY (Compact Rows) */}
                  <div
                    className={`market-pulse-column ${pulseMobileTab === 'popular' ? 'is-mobile-active' : ''}`}
                  >
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <Flame size={14} className="market-shelf-icon hot" />
                        <h2 className="market-shelf-title">POPULAR</h2>
                      </div>

                      <div className="market-pulse-col-actions">
                        {popularTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedPopularPage <= 0}
                              onClick={() => setPopularPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous popular tracks page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedPopularPage + 1}/{popularTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedPopularPage >= popularTotalPages - 1}
                              onClick={() =>
                                setPopularPage((p) => Math.min(popularTotalPages - 1, p + 1))
                              }
                              aria-label="Next popular tracks page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                        {popularPlayable.length > 0 && (
                          <button
                            type="button"
                            className={`market-shelf-playall-btn ${playing.active && playing.contextId === 'popular' ? 'active' : ''}`}
                            onClick={() => handlePlayCollection(popularPlayable, 'popular')}
                            aria-label={playing.active && playing.contextId === 'popular' ? 'Pause Popular tracks' : 'Play all Popular tracks'}
                          >
                            {playing.active && playing.contextId === 'popular' ? (
                              <Pause size={11} />
                            ) : (
                              <Play size={11} />
                            )}
                            <span>PLAY ALL</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div ref={pulsePopularListRef} className="market-pulse-rows-list">
                      {visiblePopularRows.length === 0 ? (
                        <div className="market-col-empty">No popular tracks yet.</div>
                      ) : (
                        visiblePopularRows.map((song, idx) => {
                          const globalIdx = clampedPopularPage * pulseRowsPerPage + idx;
                          const isPlayingThis =
                            playing.active &&
                            playing.id === song.id &&
                            (playing.contextId ?? 'default') === 'popular';
                          return (
                            <Row
                              key={`popular-${song.id}`}
                              song={song}
                              index={globalIdx}
                              isPlayingThis={isPlayingThis}
                              onPlayToggle={() =>
                                void handlePlaySong(song, popularPlayable, 'popular')
                              }
                              onSelectCreator={handleSelectCreatorAddress}
                              onSelectGenre={toggleGenre}
                              onShare={handleShareSong}
                            />
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                {/* Stage Peek Cue for Next Snap Stage */}
                <button
                  type="button"
                  className="market-stage-peek-cue"
                  onClick={() => scrollToStage('discovery')}
                >
                  <span>02 // DISCOVERY — GENRES &amp; CREATORS</span>
                  <ChevronDown size={13} />
                </button>
              </section>

              {/* =========================================================
                  STAGE 02: SONIC DISCOVERY (GENRES + CREATORS)
                  Wide Sonic Banners + Circular Creator Medallions
              ========================================================= */}
              <section
                ref={stageDiscoveryRef}
                data-stage="discovery"
                className="market-snap-stage stage-discovery"
                aria-label="Discovery: Genres and Creators"
              >
                {/* Mobile Segmented Switcher (GENRES | CREATORS) */}
                <div className="market-pulse-mobile-tabs market-stage-mobile-tabs" role="tablist" aria-label="Discovery view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={discoveryMobileTab === 'genres'}
                    className={`market-pulse-mobile-tab ${discoveryMobileTab === 'genres' ? 'active' : ''}`}
                    onClick={() => setDiscoveryMobileTab('genres')}
                  >
                    <Music size={12} />
                    <span>GENRES</span>
                    <span className="market-quick-count">{genreItems.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={discoveryMobileTab === 'creators'}
                    className={`market-pulse-mobile-tab ${discoveryMobileTab === 'creators' ? 'active' : ''}`}
                    onClick={() => setDiscoveryMobileTab('creators')}
                  >
                    <Users size={12} />
                    <span>CREATORS</span>
                    <span className="market-quick-count">{creatorItems.length}</span>
                  </button>
                </div>

                <div className="market-discovery-stack">
                  {/* Top Half: GENRES Wide Sonic Banners */}
                  <div className={`market-discovery-block ${discoveryMobileTab === 'genres' ? 'is-mobile-active' : ''}`}>
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <Music size={14} className="market-shelf-icon" />
                        <h2 className="market-shelf-title">GENRES</h2>
                        <span className="market-block-count">{genreItems.length}</span>
                      </div>
                      <div className="market-pulse-col-actions">
                        {genreTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedGenrePage <= 0}
                              onClick={() => setGenrePage((p) => Math.max(0, p - 1))}
                              aria-label="Previous genres page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedGenrePage + 1}/{genreTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedGenrePage >= genreTotalPages - 1}
                              onClick={() =>
                                setGenrePage((p) => Math.min(genreTotalPages - 1, p + 1))
                              }
                              aria-label="Next genres page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="market-genre-banners-grid">
                      {visibleGenres.map((genreFold) => {
                        const slug = normalizeGenreSlug(genreFold.label);
                        const dynamicCover = slug ? genreCovers?.[slug]?.imageUrl : null;
                        const pairedGenreCover =
                          getGenreCoverImage(genreFold.label) || dynamicCover;
                        const fallbackCover =
                          genreFold.songs[0]?.image || '/branding/mark.svg';
                        const cover = pairedGenreCover || fallbackCover;
                        const genreCtx = `genre:${genreFold.key}`;
                        const isPlayingGenre =
                          playing.active && playing.contextId === genreCtx;

                        return (
                          <div
                            key={genreFold.key}
                            className={`market-genre-banner ${isPlayingGenre ? 'is-playing' : ''}`}
                          >
                            <img
                              src={cover}
                              alt={genreFold.label}
                              className="market-genre-banner-bg"
                              loading="lazy"
                              onError={(e) => {
                                if (e.currentTarget.src !== fallbackCover) {
                                  e.currentTarget.src = fallbackCover;
                                }
                              }}
                            />
                            <div className="market-genre-banner-overlay" />
                            <div className="market-genre-banner-content">
                              <button
                                type="button"
                                className="market-genre-banner-info market-card-primary-hit"
                                onClick={() => toggleGenre(genreFold.label)}
                                aria-label={`Filter by ${genreFold.label}`}
                              >
                                <span className="market-genre-banner-tag">#{genreFold.label}</span>
                                <span className="market-genre-banner-count">
                                  <Music size={10} />
                                  <span>{genreFold.total}</span>
                                </span>
                              </button>
                              <button
                                type="button"
                                className={`market-genre-banner-play ${isPlayingGenre ? 'playing' : ''}`}
                                onClick={() => handlePlayCollection(genreFold.songs, genreCtx)}
                                aria-label={`Play ${genreFold.label}`}
                              >
                                {isPlayingGenre ? <Pause size={13} /> : <Play size={13} />}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Bottom Half: CREATORS Circular Identity Medallions */}
                  <div className={`market-discovery-block ${discoveryMobileTab === 'creators' ? 'is-mobile-active' : ''}`}>
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <User size={14} className="market-shelf-icon" />
                        <h2 className="market-shelf-title">CREATORS</h2>
                        <span className="market-block-count">{creatorItems.length}</span>
                      </div>
                      <div className="market-pulse-col-actions">
                        {creatorTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedCreatorPage <= 0}
                              onClick={() => setCreatorPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous creators page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedCreatorPage + 1}/{creatorTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedCreatorPage >= creatorTotalPages - 1}
                              onClick={() =>
                                setCreatorPage((p) => Math.min(creatorTotalPages - 1, p + 1))
                              }
                              aria-label="Next creators page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div ref={creatorsGridRef} className="market-creators-medallion-grid">
                      {visibleCreators.map(({ group, songs, totalPlays }) => {
                        const cover = group.avatar || '/branding/mark.svg';
                        const creatorCtx = `creator:${group.key}`;
                        const isPlayingCreator =
                          playing.active && playing.contextId === creatorCtx;
                        const creatorSlug = group.nicknameKey ? group.label : group.key;
                        const followed =
                          isFollowing(group.key) ||
                          Array.from(group.addresses).some((a) => isFollowing(a));
                        const isSelf = Boolean(
                          readAddress && group.addresses.has(readAddress.toLowerCase())
                        );

                        return (
                          <div
                            key={group.key}
                            className={`market-creator-medallion-card ${isPlayingCreator ? 'is-playing' : ''}`}
                          >
                            <div
                              className={`market-creator-avatar-ring ${!group.avatar ? 'is-logo' : ''}`}
                            >
                              <img
                                src={cover}
                                alt={group.label}
                                loading="lazy"
                                onError={(e) => {
                                  e.currentTarget.src = '/branding/mark.svg';
                                  e.currentTarget.parentElement?.classList.add('is-logo');
                                }}
                              />
                              <button
                                type="button"
                                className={`market-creator-play-badge ${isPlayingCreator ? 'playing' : ''}`}
                                onClick={() => handlePlayCollection(songs, creatorCtx)}
                                aria-label={`Play ${group.label}`}
                              >
                                {isPlayingCreator ? <Pause size={12} /> : <Play size={12} />}
                              </button>
                            </div>

                            <button
                              type="button"
                              className="market-creator-card-info market-card-primary-hit"
                              onClick={() => setSelectedCreator(creatorSlug)}
                              aria-label={`Open ${group.label} studio`}
                            >
                              <span className="market-creator-card-name">{group.label}</span>
                              <div className="market-creator-card-stats">
                                <span className="market-creator-stat-pill">
                                  <Music size={10} />
                                  <span>{songs.length}</span>
                                </span>
                                {totalPlays > 0 && (
                                  <span className="market-creator-stat-pill">
                                    <Headphones size={10} />
                                    <span>{totalPlays}</span>
                                  </span>
                                )}
                              </div>
                            </button>

                            {!isSelf && (
                              <Tooltip title={followed ? `Following ${group.label}` : `Follow ${group.label}`}>
                                <button
                                  type="button"
                                  className={`market-creator-follow-pill ${followed ? 'is-following' : ''}`}
                                  onClick={(e) => toggleFollow(group.key, e)}
                                  aria-label={followed ? `Unfollow ${group.label}` : `Follow ${group.label}`}
                                >
                                  {followed ? <UserCheck size={12} /> : <UserPlus size={12} />}
                                  <span>{followed ? 'FOLLOWING' : 'FOLLOW'}</span>
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="market-stage-peek-cue"
                  onClick={() => scrollToStage('collections')}
                >
                  <span>03 // COLLECTIONS — ALBUMS &amp; PLAYLISTS</span>
                  <ChevronDown size={13} />
                </button>
              </section>

              {/* =========================================================
                  STAGE 03: CURATED COLLECTIONS (ALBUMS + PLAYLISTS)
                  Vinyl Record Sleeves & Community Crates
              ========================================================= */}
              <section
                ref={stageCollectionsRef}
                data-stage="collections"
                className="market-snap-stage stage-collections"
                aria-label="Collections: Albums and Playlists"
              >
                {/* Mobile Segmented Switcher (ALBUMS | PLAYLISTS) */}
                <div className="market-pulse-mobile-tabs market-stage-mobile-tabs" role="tablist" aria-label="Collections view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={collectionsMobileTab === 'albums'}
                    className={`market-pulse-mobile-tab ${collectionsMobileTab === 'albums' ? 'active' : ''}`}
                    onClick={() => setCollectionsMobileTab('albums')}
                  >
                    <Disc3 size={12} />
                    <span>ALBUMS</span>
                    <span className="market-quick-count">{publicAlbums.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={collectionsMobileTab === 'playlists'}
                    className={`market-pulse-mobile-tab ${collectionsMobileTab === 'playlists' ? 'active' : ''}`}
                    onClick={() => setCollectionsMobileTab('playlists')}
                  >
                    <ListMusic size={12} />
                    <span>PLAYLISTS</span>
                    <span className="market-quick-count">{publicPlaylists.length}</span>
                  </button>
                </div>

                <div className="market-collections-grid">
                  {/* Left Block: ALBUMS (Vinyl Sleeve Cards) */}
                  <div className={`market-collections-column ${collectionsMobileTab === 'albums' ? 'is-mobile-active' : ''}`}>
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <Disc3 size={14} className="market-shelf-icon" />
                        <h2 className="market-shelf-title">ALBUMS</h2>
                        <span className="market-block-count">{publicAlbums.length}</span>
                      </div>
                      <div className="market-pulse-col-actions">
                        {albumTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedAlbumPage <= 0}
                              onClick={() => setAlbumPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous albums page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedAlbumPage + 1}/{albumTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedAlbumPage >= albumTotalPages - 1}
                              onClick={() =>
                                setAlbumPage((p) => Math.min(albumTotalPages - 1, p + 1))
                              }
                              aria-label="Next albums page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {visibleAlbums.length === 0 ? (
                      <div className="market-col-empty">No public albums yet.</div>
                    ) : (
                      <div ref={albumsGridRef} className="market-vinyl-grid">
                        {visibleAlbums.map((album) => {
                          const albumSongs = resolveAlbumSongs(album, publicSongs).filter((s) => s.public);
                          const trackCount =
                            album.public_song_count ??
                            album.song_ids?.length ??
                            album.song_count ??
                            albumSongs.length;
                          const cover =
                            album.cover && album.cover.trim() !== ''
                              ? album.cover
                              : albumSongs[0]?.image || '/branding/mark.svg';
                          const isPlayingAlbum =
                            playing.active && playing.contextId === `album:${album.id}`;

                          return (
                            <div
                              key={album.id}
                              className={`market-vinyl-card ${isPlayingAlbum ? 'is-playing' : ''}`}
                            >
                              <div className="market-vinyl-sleeve">
                                <img src={cover} alt={album.title} loading="lazy" />
                                <div className="market-vinyl-disc" />
                                <button
                                  type="button"
                                  className={`market-collection-play-btn ${isPlayingAlbum ? 'playing' : ''}`}
                                  onClick={() => void handlePlayAlbum(album)}
                                  aria-label={`Play ${album.title}`}
                                >
                                  {isPlayingAlbum ? <Pause size={13} /> : <Play size={13} />}
                                </button>
                              </div>
                              <button
                                type="button"
                                className="market-vinyl-info market-card-primary-hit"
                                onClick={() => setSelectedAlbumId(album.id)}
                                aria-label={`Open album ${album.title}`}
                              >
                                <span className="market-vinyl-title">{album.title}</span>
                                <span className="market-vinyl-meta">
                                  {resolveCreatorLabel(album.creator)} • {trackCount}
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Right Block: COMMUNITY PLAYLISTS */}
                  <div className={`market-collections-column ${collectionsMobileTab === 'playlists' ? 'is-mobile-active' : ''}`}>
                    <div className="market-pulse-col-header">
                      <div className="market-pulse-col-title-wrap">
                        <ListMusic size={14} className="market-shelf-icon" />
                        <h2 className="market-shelf-title">PLAYLISTS</h2>
                        <span className="market-block-count">{publicPlaylists.length}</span>
                      </div>
                      <div className="market-pulse-col-actions">
                        <Tooltip title="New Playlist">
                          <button
                            type="button"
                            className="market-stepper-btn"
                            onClick={() => {
                              if (!readAddress) {
                                openGate();
                                return;
                              }
                              setShowShelfPlaylistCreate((prev) => !prev);
                            }}
                            aria-label="New Playlist"
                          >
                            <Plus size={12} />
                          </button>
                        </Tooltip>
                        {playlistTotalPages > 1 && (
                          <div className="market-page-stepper">
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedPlaylistPage <= 0}
                              onClick={() => setPlaylistPage((p) => Math.max(0, p - 1))}
                              aria-label="Previous playlists page"
                            >
                              <ChevronLeft size={12} />
                            </button>
                            <span className="market-stepper-label">
                              {clampedPlaylistPage + 1}/{playlistTotalPages}
                            </span>
                            <button
                              type="button"
                              className="market-stepper-btn"
                              disabled={clampedPlaylistPage >= playlistTotalPages - 1}
                              onClick={() =>
                                setPlaylistPage((p) => Math.min(playlistTotalPages - 1, p + 1))
                              }
                              aria-label="Next playlists page"
                            >
                              <ChevronRight size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {showShelfPlaylistCreate && (
                      <form className="market-shelf-inline-form" onSubmit={handleCreateShelfPlaylist}>
                        <input
                          type="text"
                          className="market-playlist-modal-input"
                          placeholder="NEW PLAYLIST..."
                          value={shelfPlaylistTitle}
                          onChange={(e) => setShelfPlaylistTitle(e.target.value)}
                          maxLength={80}
                          autoFocus
                        />
                        <Button
                          type="submit"
                          size="xs"
                          variant="primary"
                          disabled={creatingPlaylist || !shelfPlaylistTitle.trim()}
                          aria-label="Create playlist"
                        >
                          <Check size={12} />
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setShowShelfPlaylistCreate(false)}
                          aria-label="Cancel"
                        >
                          <X size={12} />
                        </Button>
                      </form>
                    )}

                    <div ref={playlistsGridRef} className="market-playlists-crate-grid">
                      {visiblePlaylists.length === 0 ? (
                        <div className="market-col-empty">No public playlists yet.</div>
                      ) : (
                        visiblePlaylists.map((pl) => {
                          const plSongs = (pl.song_ids || [])
                            .map((id) => songsById.get(id))
                            .filter((s): s is Song => Boolean(s));
                          const plCount = Math.max(plSongs.length, pl.song_ids?.length ?? 0);
                          const cover =
                            pl.cover && pl.cover.trim() !== ''
                              ? pl.cover
                              : plSongs[0]?.image || '/branding/mark.svg';
                          const isPlayingPl =
                            playing.active && playing.playlistId === pl.id;
                          const isOwner = Boolean(
                            readAddress &&
                            pl.creator &&
                            pl.creator.toLowerCase() === readAddress.toLowerCase()
                          );

                          return (
                            <div
                              key={pl.id}
                              className={`market-crate-playlist-card ${expandedPlaylistId === pl.id ? 'is-expanded' : ''}`}
                            >
                              <div className="market-crate-playlist-top">
                                <button
                                  type="button"
                                  className="market-crate-playlist-hit"
                                  onClick={() => setExpandedPlaylistId(pl.id)}
                                  aria-label={`Open playlist ${pl.title}`}
                                >
                                  <img
                                    src={cover}
                                    alt={pl.title}
                                    className="market-crate-playlist-cover"
                                    loading="lazy"
                                  />
                                  <div className="market-crate-playlist-info">
                                    <span className="market-crate-playlist-title">{pl.title}</span>
                                    <span className="market-crate-playlist-meta">
                                      {resolveCreatorLabel(pl.creator)} • {plCount}
                                    </span>
                                  </div>
                                </button>
                                <div className="market-crate-playlist-actions">
                                  {isOwner && (
                                    <Tooltip title="Delete playlist">
                                      <button
                                        type="button"
                                        className="market-crate-delete-btn"
                                        onClick={() => setDeletePlaylistTarget(pl)}
                                        aria-label={`Delete ${pl.title}`}
                                      >
                                        <Trash2 size={11} />
                                      </button>
                                    </Tooltip>
                                  )}
                                  <button
                                    type="button"
                                    className={`market-collection-play-btn ${isPlayingPl ? 'playing' : ''}`}
                                    onClick={() => handlePlayPlaylist(pl)}
                                    aria-label={`Play ${pl.title}`}
                                  >
                                    {isPlayingPl ? <Pause size={13} /> : <Play size={13} />}
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}
        </div>
      ) : (
        /* Filtered / Search View */
        <div key="filtered-grid" className="market-grid panel scrollable">
          {error && (
            <div className="alert alert-error market-grid-error-alert" role="alert">
              <AlertCircle size={14} className="market-alert-icon" aria-hidden="true" />
              <span>{error.message || 'Could not refresh Market tracks.'}</span>
              <Button variant="ghost" size="xs" onClick={handleRetryMarket}>
                RETRY
              </Button>
            </div>
          )}

          {displayedSongs.length === 0 ? (
            <div className="market-empty" data-guide="market.empty">
              <span className="market-empty-title">
                {error ? 'COULD NOT LOAD TRACKS' : isPending ? 'LOADING' : 'NONE'}
              </span>
              {error ? (
                <Button variant="ghost" size="sm" onClick={handleRetryMarket} className="market-clear-btn">
                  RETRY
                </Button>
              ) : hasActiveFilters ? (
                <Tooltip title="Reset">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={clearAllFilters}
                    className="market-clear-btn"
                  >
                    <RotateCcw size={12} />
                  </Button>
                </Tooltip>
              ) : null}
            </div>
          ) : (
            <>
              {visibleGroups.map((versions) =>
                renderSongCard(versions, displayedSongs, 'filtered')
              )}
              {visibleCount < groupedDisplayed.length && (
                <div className="market-load-more-row">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setVisibleCount((prev) => prev + MARKET_FILTER_BATCH)}
                  >
                    +{groupedDisplayed.length - visibleCount}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <ShareModal
        isOpen={Boolean(shareData)}
        onClose={() => setShareData(null)}
        data={shareData}
      />

      {/* Playlist Tracklist Modal (replaces inline overflow inside Stage 03) */}
      <Modal
        isOpen={Boolean(expandedPlaylist)}
        onClose={() => setExpandedPlaylistId(null)}
        title={expandedPlaylist?.title.toUpperCase() || 'PLAYLIST'}
        size="sm"
      >
        {expandedPlaylist && (() => {
          const isOwner = Boolean(
            readAddress &&
            expandedPlaylist.creator &&
            expandedPlaylist.creator.toLowerCase() === readAddress.toLowerCase()
          );
          const isPlayingPl = playing.active && playing.playlistId === expandedPlaylist.id;
          const modalCover =
            expandedPlaylist.cover && expandedPlaylist.cover.trim() !== ''
              ? expandedPlaylist.cover
              : expandedPlaylistSongs[0]?.image || '/branding/mark.svg';
          return (
            <div className="market-playlist-detail-modal">
              <div className="market-playlist-focus-top">
                <img
                  src={modalCover}
                  alt={expandedPlaylist.title}
                  className="market-playlist-focus-cover"
                />
                <div className="market-playlist-focus-info">
                  <span className="market-playlist-focus-title">{expandedPlaylist.title}</span>
                  <span className="market-playlist-focus-meta">
                    {resolveCreatorLabel(expandedPlaylist.creator)} • {expandedPlaylistSongs.length}{' '}
                    {expandedPlaylistSongs.length === 1 ? 'track' : 'tracks'}
                  </span>
                  <div className="market-playlist-focus-btns">
                    <Button
                      variant="primary"
                      size="xs"
                      className="btn-solid"
                      disabled={expandedPlaylistSongs.length === 0}
                      onClick={() => handlePlayPlaylist(expandedPlaylist)}
                    >
                      {isPlayingPl ? <Pause size={11} /> : <Play size={11} />}
                      <span>{isPlayingPl ? 'PAUSE' : 'PLAY ALL'}</span>
                    </Button>
                    {isOwner && (
                      <Button
                        variant="danger"
                        size="xs"
                        onClick={() => {
                          setExpandedPlaylistId(null);
                          setDeletePlaylistTarget(expandedPlaylist);
                        }}
                      >
                        <Trash2 size={11} />
                        <span>DELETE</span>
                      </Button>
                    )}
                  </div>
                </div>
              </div>

              {expandedPlaylistSongs.length === 0 ? (
                <div className="market-playlist-modal-empty">No playable public tracks yet.</div>
              ) : (
                <div className="market-playlist-tracklist">
                  {expandedPlaylistSongs.map((s, i) => (
                    <div
                      key={`${s.id}-${i}`}
                      className="market-playlist-track-row-wrap"
                    >
                      <button
                        type="button"
                        className={`market-playlist-track-row ${playing.id === s.id && playing.playlistId === expandedPlaylist.id
                            ? 'active'
                            : ''
                          }`}
                        onClick={() =>
                          void store.playSong(
                            s,
                            expandedPlaylistSongs,
                            expandedPlaylist.id,
                            `playlist:${expandedPlaylist.id}`
                          )
                        }
                      >
                        <span className="market-playlist-track-idx">{i + 1}</span>
                        <span className="market-playlist-track-name">{s.title}</span>
                        {s.duration && s.duration > 0 ? (
                          <span className="market-playlist-track-artist">
                            {formatDuration(s.duration)}
                          </span>
                        ) : null}
                      </button>
                      {isOwner && (
                        <button
                          type="button"
                          className="market-playlist-track-remove-btn"
                          onClick={() =>
                            void handleRemoveSongFromExpandedPlaylist(
                              expandedPlaylist,
                              s.id,
                              s.title
                            )
                          }
                          aria-label={`Remove ${s.title}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
      </Modal>

      <Modal
        isOpen={Boolean(deletePlaylistTarget)}
        onClose={() => {
          if (!deletingPlaylist) setDeletePlaylistTarget(null);
        }}
        title="DELETE PLAYLIST"
        size="sm"
        role="alertdialog"
      >
        <div className="modal-confirm-body">
          <p className="modal-confirm-copy">
            Delete playlist <strong>{deletePlaylistTarget?.title}</strong>? This cannot be undone.
          </p>
          <div className="modal-footer-row">
            <Button
              variant="ghost"
              size="sm"
              disabled={deletingPlaylist}
              onClick={() => setDeletePlaylistTarget(null)}
            >
              CANCEL
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={deletingPlaylist}
              onClick={() => {
                if (deletePlaylistTarget) void handleDeletePlaylistInMarket(deletePlaylistTarget);
              }}
            >
              {deletingPlaylist ? 'DELETING…' : 'DELETE'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
