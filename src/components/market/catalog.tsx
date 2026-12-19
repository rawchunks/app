import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, RotateCcw } from 'lucide-react';
import { Card } from '@/components/songs/card';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { resolveAlbumSongs, useAlbumDetail, usePublicAlbums } from '@/hooks/use-albums';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { usePublicPlaylists } from '@/hooks/use-playlists';
import { useFollows, useLikes } from '@/hooks/use-social';
import { useMarketFolds, usePaginatedSongs, useSongs } from '@/hooks/use-songs';
import { useMobile } from '@/hooks/use-viewport';
import { normalizeSlugKey } from '@/lib/routes';
import { songToShareData, type MintShareData } from '@/lib/share';
import { groupSongs, normalizeTags } from '@/lib/songs/meta';
import { store, useStore } from '@/lib/store';
import type { Album, Folds, Song } from '@/lib/schema';
import type { MarketFiltersController } from './filters';
import {
  findCreatorGroup,
  resolveFollowedAddresses,
  useCreatorRoute,
  type CreatorGroup,
} from './groups';

export interface MarketFilterState {
  selectedAlbumId: string | null;
  selectedAlbumDetail: Album | null | undefined;
  albumsMap: ReadonlyMap<string, Album>;
  likedOnly: boolean;
  isLiked: (id: string) => boolean;
  followingOnly: boolean;
  followedAddressSet: ReadonlySet<string>;
  selectedGenres: readonly string[];
  search: string;
  order: 'latest' | 'oldest';
  creatorGroups: readonly CreatorGroup[];
}

export function mergePublicSongs(
  cachedPublicSongs: readonly Song[],
  foldsData: Folds | undefined,
  paginatedItems: readonly Song[] | undefined,
  selectedAlbumDetail: Album | null | undefined,
): Song[] {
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
  if (paginatedItems) {
    for (const s of paginatedItems) {
      if (s && s.id) map.set(s.id, s);
    }
  }
  if (selectedAlbumDetail?.songs) {
    for (const s of selectedAlbumDetail.songs) {
      if (s && s.id && s.public) map.set(s.id, s);
    }
  }
  return Array.from(map.values());
}

export function buildSortedFeed(
  foldSongs: readonly Song[],
  publicSongs: readonly Song[],
  mode: 'new' | 'popular',
): Song[] {
  const seen = new Set(foldSongs.map((s) => s.id));
  const rest = publicSongs.filter((s) => !seen.has(s.id));
  return [...foldSongs, ...rest].sort((a, b) => {
    if (mode === 'popular') {
      const playsDiff = (b.plays ?? 0) - (a.plays ?? 0);
      if (playsDiff !== 0) return playsDiff;
    }
    const tsA = a.published_at || a.created_at;
    const tsB = b.published_at || b.created_at;
    const tA = tsA ? new Date(tsA).getTime() : 0;
    const tB = tsB ? new Date(tsB).getTime() : 0;
    return tB - tA;
  });
}

export function extractUniqueGenres(songs: readonly Song[]): string[] {
  const map = new Map<string, string>();
  for (const song of songs) {
    for (const tag of normalizeTags(song.genres)) {
      const key = tag.toLowerCase();
      if (!map.has(key)) map.set(key, tag);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
}

export function resolvePlayable(
  groups: readonly Song[][],
  selected: Readonly<Record<string, string>>,
): Song[] {
  return groups.map(
    (versions) =>
      versions.find((item) => item.id === selected[versions[0].family ?? versions[0].id]) ??
      versions[0],
  );
}

export function filterMarketSongs(
  publicSongs: readonly Song[],
  filters: MarketFilterState,
): Song[] {
  let list = [...publicSongs];
  let preserveAlbumOrder = false;

  if (filters.selectedAlbumId) {
    const targetAlbum =
      filters.selectedAlbumDetail ?? filters.albumsMap.get(filters.selectedAlbumId) ?? null;
    if (targetAlbum) {
      list = resolveAlbumSongs(targetAlbum, list).filter((s) => s.public);
      preserveAlbumOrder = true;
    } else {
      list = list.filter((s) => s.album_ids?.includes(filters.selectedAlbumId!) ?? false);
    }
  }

  if (filters.likedOnly) {
    list = list.filter((s) => filters.isLiked(s.id));
  }

  if (filters.followingOnly) {
    list = list.filter((s) =>
      Boolean(s.creator && filters.followedAddressSet.has(s.creator.toLowerCase())),
    );
  }

  if (filters.selectedGenres.length > 0) {
    const targetSet = new Set(filters.selectedGenres.map((g) => g.toLowerCase()));
    list = list.filter((s) =>
      normalizeTags(s.genres).some((t) => targetSet.has(t.toLowerCase())),
    );
  }

  if (filters.search.trim()) {
    const q = filters.search.trim().toLowerCase();
    const qSlug = normalizeSlugKey(q);
    list = list.filter((s) => {
      const group = filters.creatorGroups.find(
        (g) => s.creator && g.addresses.has(s.creator.toLowerCase()),
      );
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

  if (!preserveAlbumOrder || filters.order === 'oldest') {
    list.sort((a, b) => {
      const tsA = a.published_at || a.created_at;
      const tsB = b.published_at || b.created_at;
      const timeA = tsA ? new Date(tsA).getTime() : 0;
      const timeB = tsB ? new Date(tsB).getTime() : 0;
      return filters.order === 'latest' ? timeB - timeA : timeA - timeB;
    });
  }

  return list;
}

export interface CatalogProps {
  songs: Song[];
  groupedSongs: Song[][];
  albumsMap: ReadonlyMap<string, Album>;
  selected: Readonly<Record<string, string>>;
  selectedGenres: string[];
  error: Error | null;
  isPending: boolean;
  hasActiveFilters: boolean;
  hasMore?: boolean;
  filterResetKey: string;
  onRetry: () => void;
  onClearFilters: () => void;
  onLoadMore?: () => void;
  onPlaySong: (song: Song, contextSongs: Song[], contextId: string) => Promise<boolean> | void;
  onSelectVersion: (family: string, version: Song, versions: Song[], contextId: string) => void;
  onSelectGenre: (genre: string) => void;
  onSelectCreator: (address: string) => void;
  onShare: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const Catalog: React.FC<CatalogProps> = ({
  songs,
  groupedSongs,
  albumsMap,
  selected,
  selectedGenres,
  error,
  isPending,
  hasActiveFilters,
  hasMore = false,
  filterResetKey,
  onRetry,
  onClearFilters,
  onLoadMore,
  onPlaySong,
  onSelectVersion,
  onSelectGenre,
  onSelectCreator,
  onShare,
  onEditSong,
}) => {
  const gridRef = useRef<HTMLDivElement>(null);
  const isMobile = useMobile();

  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);

  const perPage = useCapacity(gridRef, {
    orientation: 'grid',
    itemWidth: isMobile ? 156 : 184,
    itemHeight: isMobile ? 268 : 300,
    gap: 10,
    min: isMobile ? 2 : 4,
    max: 24,
  });

  const pager = usePager(groupedSongs, perPage, filterResetKey);

  useEffect(() => {
    if (hasMore && onLoadMore && pager.page >= pager.totalPages - 1) {
      onLoadMore();
    }
  }, [hasMore, onLoadMore, pager.page, pager.totalPages]);

  return (
    <div ref={gridRef} className="market-grid panel">
      {error && (
        <div className="alert alert-error market-grid-error-alert" role="alert">
          <AlertCircle size={14} className="market-alert-icon" aria-hidden="true" />
          <span>{error.message || 'Could not refresh Market tracks.'}</span>
          <Button variant="ghost" size="xs" onClick={onRetry}>
            RETRY
          </Button>
        </div>
      )}

      {songs.length === 0 ? (
        <div className="market-empty" data-guide="market.empty">
          <span className="market-empty-title">
            {error ? 'COULD NOT LOAD TRACKS' : isPending ? 'LOADING' : 'NONE'}
          </span>
          {error ? (
            <Button variant="ghost" size="sm" onClick={onRetry} className="market-clear-btn">
              RETRY
            </Button>
          ) : hasActiveFilters ? (
            <Tooltip title="Reset">
              <Button
                variant="ghost"
                size="sm"
                onClick={onClearFilters}
                className="market-clear-btn"
              >
                <RotateCcw size={12} />
              </Button>
            </Tooltip>
          ) : null}
        </div>
      ) : (
        <>
          {pager.items.map((versions) => {
            const family = versions[0].family ?? versions[0].id;
            const song = versions.find((item) => item.id === selected[family]) ?? versions[0];
            const isPlayingThis =
              isPlaying &&
              activeSongId === song.id &&
              (activeContextId ?? 'default') === 'filtered';
            const album =
              (song.album_ids ?? []).map((id) => albumsMap.get(id)).find(Boolean) ?? null;

            return (
              <Card
                key={`filtered-${family}`}
                song={song}
                versions={versions}
                albumTitle={album?.title || song.album_title || null}
                albumCover={album?.cover || null}
                isPlayingThis={isPlayingThis}
                onPlayToggle={() => onPlaySong(song, songs, 'filtered')}
                onSelectVersion={(version) =>
                  onSelectVersion(family, version, versions, 'filtered')
                }
                selectedGenres={selectedGenres}
                onSelectGenre={onSelectGenre}
                onSelectCreator={onSelectCreator}
                onShare={onShare}
                onEditSong={onEditSong}
              />
            );
          })}

          {pager.totalPages > 1 && (
            <div className="market-load-more-row">
              <Pager
                page={pager.page}
                totalPages={pager.totalPages}
                onPageChange={pager.setPage}
                label="tracks"
              />
            </div>
          )}
        </>
      )}
    </div>
  );
};

export function useMarketCatalog(
  filters: MarketFiltersController,
  selectedCreator: string | null,
  setSelectedCreator: React.Dispatch<React.SetStateAction<string | null>>,
  readAddress?: string | null,
) {
  const [catalogLimit, setCatalogLimit] = useState(50);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [shareData, setShareData] = useState<MintShareData | null>(null);

  useEffect(() => {
    setCatalogLimit(50);
  }, [filters.filterResetKey, selectedCreator]);

  const { likedSongIds, isLiked } = useLikes(readAddress);
  const { followedCreators, isFollowing, toggleFollow } = useFollows(readAddress);
  const { data: cachedSongs = [], isPending: songsPending, error: songsError, refetch: refetchSongs } = useSongs();
  const { data: foldsData, isPending: foldsPending, error: foldsError, refetch: refetchFolds } = useMarketFolds(50, 60 * 60 * 1000, 60);
  const { data: paginatedData } = usePaginatedSongs({
    sort: 'new',
    limit: catalogLimit,
    offset: 0,
    genre: selectedCreator ? undefined : filters.selectedGenres.length === 1 ? filters.selectedGenres[0] : undefined,
    creator: selectedCreator || undefined,
    search: selectedCreator ? undefined : filters.search.trim() || undefined,
    enabled: Boolean(
      selectedCreator ||
        filters.selectedGenres.length > 0 ||
        filters.selectedAlbumId ||
        filters.search.trim() ||
        filters.order === 'oldest',
    ),
  });
  const { data: publicAlbums = [] } = usePublicAlbums();
  const { data: selectedAlbumDetail } = useAlbumDetail(filters.selectedAlbumId, readAddress);
  const { data: publicPlaylists = [] } = usePublicPlaylists(50);

  const error = songsError ?? foldsError ?? null;
  const retry = useCallback(() => {
    void refetchSongs();
    void refetchFolds();
  }, [refetchSongs, refetchFolds]);

  const publicSongs = useMemo(
    () => mergePublicSongs(cachedSongs, foldsData, paginatedData?.items, selectedAlbumDetail),
    [cachedSongs, foldsData, paginatedData, selectedAlbumDetail],
  );
  const isPending = songsPending && foldsPending && publicSongs.length === 0;
  const totalPublicCount = foldsData?.newReleases?.total ?? paginatedData?.total ?? publicSongs.length;
  const albumsMap = useMemo(() => new Map<string, Album>(publicAlbums.map((a) => [a.id, a])), [publicAlbums]);
  const songsById = useMemo(() => new Map<string, Song>(publicSongs.map((s) => [s.id, s])), [publicSongs]);
  const uniqueGenres = useMemo(() => extractUniqueGenres(publicSongs), [publicSongs]);
  const selectedAlbum = filters.selectedAlbumId
    ? (selectedAlbumDetail ?? albumsMap.get(filters.selectedAlbumId) ?? null)
    : null;
  const hasMore = Boolean(paginatedData && paginatedData.items.length < paginatedData.total);
  const loadMore = useCallback(() => setCatalogLimit((prev) => prev + 48), []);

  const creator = useCreatorRoute(publicSongs, selectedCreator, setSelectedCreator);
  const followedAddressSet = useMemo(
    () => resolveFollowedAddresses(followedCreators, creator.creatorGroups),
    [followedCreators, creator.creatorGroups],
  );

  const displayedSongs = useMemo(
    () =>
      filterMarketSongs(publicSongs, {
        selectedAlbumId: filters.selectedAlbumId,
        selectedAlbumDetail,
        albumsMap,
        likedOnly: filters.likedOnly,
        isLiked,
        followingOnly: filters.followingOnly,
        followedAddressSet,
        selectedGenres: filters.selectedGenres,
        search: filters.search,
        order: filters.order,
        creatorGroups: creator.creatorGroups,
      }),
    [
      publicSongs,
      filters.selectedAlbumId,
      selectedAlbumDetail,
      albumsMap,
      filters.likedOnly,
      isLiked,
      filters.followingOnly,
      followedAddressSet,
      filters.selectedGenres,
      filters.search,
      filters.order,
      creator.creatorGroups,
    ],
  );
  const groupedDisplayed = useMemo(() => groupSongs(displayedSongs), [displayedSongs]);
  const newPlayable = useMemo(
    () =>
      resolvePlayable(
        groupSongs(buildSortedFeed(foldsData?.newReleases?.songs || [], publicSongs, 'new')),
        selected,
      ),
    [foldsData, publicSongs, selected],
  );
  const popularPlayable = useMemo(
    () =>
      resolvePlayable(
        groupSongs(buildSortedFeed(foldsData?.popular?.songs || [], publicSongs, 'popular')),
        selected,
      ),
    [foldsData, publicSongs, selected],
  );

  const displayedRef = useRef(displayedSongs);
  displayedRef.current = displayedSongs;

  const playSong = useCallback(
    (song: Song, contextSongs?: Song[], contextId = 'market:feed'): Promise<boolean> => {
      const st = store.getState();
      if (
        st.isPlaying &&
        st.activeSong?.id === song.id &&
        (st.activeContextId ?? 'market:feed') === contextId
      ) {
        return store.setPlaying(false);
      }
      return store.playSong(song, contextSongs?.length ? contextSongs : displayedRef.current, null, contextId);
    },
    [],
  );

  const playCollection = useCallback((songs: Song[], contextId: string) => {
    if (songs.length > 0) void store.playCollection(songs, contextId, null);
  }, []);

  const selectVersion = useCallback(
    (family: string, version: Song, versions: Song[], contextId: string) => {
      setSelected((current) => ({ ...current, [family]: version.id }));
      const st = store.getState();
      if (
        versions.some((item) => item.id === st.activeSong?.id) &&
        (st.activeContextId ?? 'market:feed') === contextId
      ) {
        store.setActiveSong(version, undefined, null, contextId);
      }
    },
    [],
  );

  const shareSong = useCallback(
    (song: Song) => {
      const group = findCreatorGroup(creator.creatorGroups, song.creator);
      const album = (song.album_ids ?? []).map((id) => albumsMap.get(id)).find(Boolean) ?? null;
      setShareData(
        songToShareData(song, group?.nicknameKey ? group.label : song.creator, false, album?.cover || null),
      );
    },
    [creator.creatorGroups, albumsMap],
  );

  const closeShare = useCallback(() => setShareData(null), []);

  return {
    publicSongs,
    publicAlbums,
    publicPlaylists,
    albumsMap,
    songsById,
    selectedAlbum,
    uniqueGenres,
    recentWindowCount: foldsData?.newReleases?.lastHourCount ?? 0,
    error,
    isPending,
    totalPublicCount,
    hasMore,
    loadMore,
    retry,
    creator,
    displayedSongs,
    groupedDisplayed,
    newPlayable,
    popularPlayable,
    likedCount: likedSongIds.length,
    followingCount: followedCreators.length,
    isFollowing,
    toggleFollow,
    selected,
    shareData,
    playSong,
    playCollection,
    selectVersion,
    shareSong,
    closeShare,
  };
}
