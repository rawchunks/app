import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Activity,
  BarChart3,
  Briefcase,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Disc3,
  DollarSign,
  Globe,
  Headphones,
  KeyRound,
  Layers,
  List,
  Lock,
  Plus,
  RotateCcw,
  Search,
  User,
  X,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { openGate } from '@/lib/gate';
import { store, type State } from '@/lib/store';
import type { Album, Song } from '@/lib/schema';
import { canonicalAddress, readSongs, writeSongs } from '@/lib/cache';
import {
  clearMintSuccessShare,
  songToShareData,
  type MintShareData,
} from '@/lib/share';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useOptions } from '@/hooks/use-options';
import { useProfile } from '@/hooks/use-profile';
import { inferAudioExtension, useCreatorSongs } from '@/hooks/use-songs';
import { useCatalogLicenseSales } from '@/hooks/use-license';
import {
  addSongToAlbumApi,
  createAlbumApi,
  getSongAlbumIds,
  invalidateAlbumRelatedCaches,
  removeSongFromAlbumApi,
  resolveAlbumSongs,
  resolveSongAlbumSummary,
  songInAlbum,
  useCreatorAlbums,
} from '@/hooks/use-albums';
import {
  activeNetworkFilters,
  computeAggregatedEarnings,
  formatUsd,
  getNetworkLogo,
  useCreatorEarnings,
  type NetworkFilter,
} from '@/hooks/use-earnings';
import { useChain } from '@/contexts/network';
import { useGuideOwner } from '@/components/guide/owners';
import { Glitch } from '@/components/glitch';
import { Button } from '@/components/button';
import { Modal } from '@/components/modal';
import { Popover } from '@/components/popover';
import { Tooltip } from '@/components/daw/tooltip';
import { Asset } from '@/components/songs/asset';
import { Report } from '@/components/songs/check';
import { ShareModal } from '@/components/share';
import { Earn } from '@/components/dashboard';
import {
  DATE_WINDOW_OPTIONS,
  SOURCE_OPTIONS,
  formatMs,
  type ChartView,
  type DateWindow,
  type RevenueSourceFilter,
  type StatId,
} from '@/components/dashboard/utils';
import type { Route } from '@/components/layout';

export interface DashboardProps {
  onEditSong?: (song: Song, initialSelection?: { start: number; end: number }) => void;
  onDirectVideo: (song: Song) => void;
  onNavigate: (route: Route) => void;
  className?: string;
}

export const Dashboard: React.FC<DashboardProps> = ({
  onEditSong,
  onDirectVideo,
  onNavigate,
  className = '',
}) => {
  const { chains: activeChains } = useChain();
  const { readAddress, isReconnecting } = useSelectedUserAddress();
  const options = useOptions();
  const checksEnabled = Boolean(options.data?.checks?.enabled);
  const activeAddress = readAddress ? canonicalAddress(readAddress) : null;
  const queryClient = useQueryClient();

  const [state, setState] = useState<State>(() => ({
    ...store.getState(),
    songs: readAddress ? readSongs(readAddress) ?? store.getState().songs : store.getState().songs,
  }));
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [checkReportSong, setCheckReportSong] = useState<Song | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const downloadRef = useRef<{ link: HTMLAnchorElement; url: string } | null>(null);

  const [networkFilter, setNetworkFilter] = useState<NetworkFilter>('all');
  const [netDropdownOpen, setNetDropdownOpen] = useState(false);
  const netRef = useRef<HTMLButtonElement | null>(null);

  const [sortBy, setSortBy] = useState<'profit' | 'sold' | 'plays' | 'recent'>('profit');
  const [sortDropdownOpen, setSortDropdownOpen] = useState(false);
  const sortRef = useRef<HTMLButtonElement | null>(null);

  const [viewMode, setViewMode] = useState<'list' | 'charts'>(() => {
    try {
      const saved = sessionStorage.getItem('dashboard:view');
      return saved === 'charts' ? 'charts' : 'list';
    } catch {
      return 'list';
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem('dashboard:view', viewMode);
    } catch {
      // Ignore storage errors
    }
  }, [viewMode]);

  const [sourceFilter, setSourceFilter] = useState<RevenueSourceFilter>('all');
  const [sourceDropdownOpen, setSourceDropdownOpen] = useState(false);
  const sourceRef = useRef<HTMLButtonElement | null>(null);

  const [dateWindow, setDateWindow] = useState<DateWindow>('30d');
  const [dateDropdownOpen, setDateDropdownOpen] = useState(false);
  const dateRef = useRef<HTMLButtonElement | null>(null);

  const [selectedStat, setSelectedStat] = useState<StatId>('profit');
  const [chartView, setChartView] = useState<ChartView>('profit');
  const [overflowStatOpen, setOverflowStatOpen] = useState(false);
  const overflowStatRef = useRef<HTMLButtonElement | null>(null);
  const [mobileStatOpen, setMobileStatOpen] = useState(false);
  const mobileStatRef = useRef<HTMLButtonElement | null>(null);

  const [search, setSearch] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Multi-album picker & share modal
  const [albumTargetSong, setAlbumTargetSong] = useState<Song | null>(null);
  const [newAlbumTitle, setNewAlbumTitle] = useState('');
  const [creatingAlbum, setCreatingAlbum] = useState(false);
  const [assigningAlbumId, setAssigningAlbumId] = useState<string | null>(null);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [shareData, setShareData] = useState<MintShareData | null>(null);

  const { data: albums = [] } = useCreatorAlbums(activeAddress);
  const { nickname } = useProfile(activeAddress);
  const creatorSongsQuery = useCreatorSongs(activeAddress, 100);
  const {
    data: earningsData,
    isLoading: loadingEarnings,
    refetch: refetchEarnings,
  } = useCreatorEarnings(activeAddress, 'all', Boolean(activeAddress));

  useGuideOwner({
    id: 'dashboard',
    scope: activeAddress ?? 'guest',
    handles: (step) => ['G1', 'G2', 'G3'].includes(step.id),
    prepare: ({ step }) => {
      if (step.id === 'G1') return { target: 'dashboard.toolbar' };
      if (step.id === 'G2') return { target: 'dashboard.view-bar' };
      return { target: 'dashboard.content' };
    },
  });

  useEffect(
    () => () => {
      if (downloadRef.current) {
        downloadRef.current.link.remove();
        URL.revokeObjectURL(downloadRef.current.url);
      }
    },
    [],
  );

  useEffect(() => {
    if (!activeAddress && !isReconnecting) {
      store.setSongs([]);
      setState(store.getState());
      return;
    }
    const cached = activeAddress ? readSongs(activeAddress) : null;
    if (cached && store.getState().songs.length === 0) store.setSongs(cached);
    let prevSongs = store.getState().songs;
    return store.subscribe((next) => {
      setState(next);
      if (next.songs !== prevSongs) {
        prevSongs = next.songs;
        if (activeAddress) {
          writeSongs(prevSongs, activeAddress);
          queryClient.setQueriesData<Song[]>(
            { queryKey: ['songs', 'creator', activeAddress] },
            (prev) => (prev === prevSongs ? prev : prevSongs),
          );
        }
      }
    });
  }, [activeAddress, isReconnecting, queryClient]);

  useEffect(() => {
    if (!activeAddress || !creatorSongsQuery.data) return;
    const incoming = creatorSongsQuery.data;
    const current = store.getState().songs;
    if (
      current.length <= incoming.length ||
      current.slice(0, incoming.length).some((s, i) => s.id !== incoming[i]?.id)
    ) {
      store.setSongs(incoming);
    }
  }, [activeAddress, creatorSongsQuery.data]);

  const albumsMap = useMemo(() => {
    const map = new Map<string, Album>();
    albums.forEach((a) => map.set(a.id, a));
    return map;
  }, [albums]);

  const publishedSongsList = useMemo(
    () => state.songs.filter((s) => Boolean(s.public || s.chain_song_id)),
    [state.songs],
  );

  const draftsCount = useMemo(
    () => state.songs.filter((s) => !s.public && !s.chain_song_id && !s.is_remix && !s.source).length,
    [state.songs],
  );

  const publishedVersionNumberById = useMemo(() => {
    const groups = new Map<string, Song[]>();
    const titleToGroupKey = new Map<string, string>();
    for (const s of publishedSongsList) {
      const famKey = s.family ? `fam:${s.family}` : null;
      const normTitle = (s.title || '').trim().toLowerCase();
      const titleKey = normTitle ? `title:${normTitle}` : null;
      let groupKey = famKey || titleKey || `id:${s.id}`;
      if (famKey && groups.has(famKey)) groupKey = famKey;
      else if (titleKey && titleToGroupKey.has(titleKey)) groupKey = titleToGroupKey.get(titleKey)!;
      if (titleKey) titleToGroupKey.set(titleKey, groupKey);
      if (famKey) titleToGroupKey.set(famKey, groupKey);
      const list = groups.get(groupKey);
      if (list) list.push(s);
      else groups.set(groupKey, [s]);
    }
    const versionMap = new Map<string, number>();
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      const sorted = [...list].sort((a, b) => {
        const vDiff = (a.version ?? 1) - (b.version ?? 1);
        if (vDiff !== 0) return vDiff;
        const tA = Date.parse(a.created_at || '') || 0;
        const tB = Date.parse(b.created_at || '') || 0;
        if (tA !== tB) return tA - tB;
        return a.id.localeCompare(b.id);
      });
      sorted.forEach((song, idx) => versionMap.set(song.id, idx + 1));
    }
    return versionMap;
  }, [publishedSongsList]);

  const liveLicenseSales = useCatalogLicenseSales(publishedSongsList, Boolean(activeAddress));

  const analytics = useMemo(
    () =>
      computeAggregatedEarnings(
        publishedSongsList,
        earningsData,
        networkFilter,
        liveLicenseSales,
      ),
    [publishedSongsList, earningsData, networkFilter, liveLicenseSales],
  );

  const filteredSongs = useMemo(() => {
    const allowedIds = new Set(analytics.filteredSongs.map((s) => s.id));
    const q = search.trim().toLowerCase();
    const matched = publishedSongsList.filter((song) => {
      if (!allowedIds.has(song.id)) return false;
      if (!q) return true;
      const albumNames = getSongAlbumIds(song, albums)
        .map((id) => albumsMap.get(id)?.title || '')
        .join(' ')
        .toLowerCase();
      return (
        song.title.toLowerCase().includes(q) ||
        (song.tags || []).some((t) => t.toLowerCase().includes(q)) ||
        albumNames.includes(q)
      );
    });

    return [...matched].sort((a, b) => {
      const mA = analytics.allSongMetrics[a.id];
      const mB = analytics.allSongMetrics[b.id];
      if (sortBy === 'profit') {
        const diff = (mB?.totalProfitUsd ?? 0) - (mA?.totalProfitUsd ?? 0);
        if (diff !== 0) return diff;
      } else if (sortBy === 'sold') {
        const diff = (mB?.licensesSold ?? 0) - (mA?.licensesSold ?? 0);
        if (diff !== 0) return diff;
      } else if (sortBy === 'plays') {
        const diff = (mB?.plays ?? b.plays ?? 0) - (mA?.plays ?? a.plays ?? 0);
        if (diff !== 0) return diff;
      }
      return (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0);
    });
  }, [publishedSongsList, analytics.filteredSongs, analytics.allSongMetrics, search, sortBy, albums, albumsMap]);

  const kpiItems = useMemo<
    Array<{
      id: StatId;
      label: string;
      value: string;
      icon: React.ComponentType<{ size?: number; className?: string }>;
      tooltip: string;
    }>
  >(
    () => [
      {
        id: 'profit',
        label: 'PROFIT',
        value: formatUsd(analytics.summary.totalProfitUsd),
        icon: DollarSign,
        tooltip: `Creator Profit (80%): Licenses ${formatUsd(analytics.summary.licenseProfitUsd)} • Streams ${formatUsd(analytics.summary.streamProfitUsd)}`,
      },
      {
        id: 'plays',
        label: 'PLAYS',
        value: analytics.summary.totalPlays.toLocaleString(),
        icon: Headphones,
        tooltip: `${analytics.summary.totalPlays.toLocaleString()} public streams across ${analytics.summary.publishedCount} releases`,
      },
      {
        id: 'streamed',
        label: 'STREAMED',
        value: formatMs(analytics.summary.totalStreamedMs),
        icon: Clock,
        tooltip: 'Total recorded listening duration across published releases',
      },
      {
        id: 'ratio',
        label: 'AVG RATIO',
        value: `${analytics.summary.avgRatioPct.toFixed(1)}%`,
        icon: Activity,
        tooltip: 'Average % of track duration streamed per play',
      },
      {
        id: 'licenses',
        label: 'LICENSES',
        value: `${analytics.summary.licensesSold} / ${analytics.summary.licensesMinted}`,
        icon: Disc3,
        tooltip: `${analytics.summary.licensesSold} sold • ${analytics.summary.licensesRemaining} remaining of ${analytics.summary.licensesMinted} minted`,
      },
    ],
    [analytics.summary],
  );

  const activeKpi = useMemo(
    () => kpiItems.find((k) => k.id === selectedStat) ?? kpiItems[0],
    [kpiItems, selectedStat],
  );

  const secondaryKpis = useMemo(
    () => kpiItems.filter((k) => k.id === 'ratio' || k.id === 'licenses'),
    [kpiItems],
  );

  const closeAllDropdowns = () => {
    setNetDropdownOpen(false);
    setSortDropdownOpen(false);
    setSourceDropdownOpen(false);
    setDateDropdownOpen(false);
    setOverflowStatOpen(false);
    setMobileStatOpen(false);
  };

  const handleSelectStat = (statId: StatId) => {
    setSelectedStat(statId);
    setOverflowStatOpen(false);
    setMobileStatOpen(false);
    if (statId === 'profit' || statId === 'plays' || statId === 'streamed' || statId === 'ratio') {
      setChartView(statId);
    }
    if (statId === 'profit' || statId === 'plays') {
      setSortBy(statId);
    } else if (statId === 'licenses') {
      setSortBy('sold');
    }
  };

  const handleChartViewChange = (next: ChartView) => {
    setChartView(next);
    setSelectedStat(next);
  };

  const handleDownload = async (song: Song) => {
    if (downloading) return;
    setMenuOpenId(null);
    if (!song.url) {
      toast.error('No audio file available for this song.');
      return;
    }
    setDownloading(song.id);
    try {
      const res = await fetch(song.url);
      if (!res.ok) throw new Error('Could not download the audio');
      const blob = await res.blob();
      const ext = inferAudioExtension(res.headers.get('content-type') || blob.type, song.url);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${song.title.replace(/\s+/g, '_').toLowerCase()}.${ext}`;
      if (downloadRef.current) {
        downloadRef.current.link.remove();
        URL.revokeObjectURL(downloadRef.current.url);
      }
      downloadRef.current = { link: a, url };
      document.body.appendChild(a);
      a.click();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not download the audio');
    } finally {
      setDownloading(null);
    }
  };

  const handleDelete = async (id: string) => {
    setMenuOpenId(null);
    try {
      const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!response.ok) throw new Error('Could not delete the song');
      store.deleteSong(id);
      await invalidateAlbumRelatedCaches(queryClient);
      toast.success('Song deleted');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the song');
    }
  };

  const handleToggleSongInAlbum = async (album: Album, song: Song) => {
    if (!activeAddress || assigningAlbumId) return;
    setAssigningAlbumId(album.id);
    try {
      const currentIds = getSongAlbumIds(song, albums);
      const alreadyIn = songInAlbum(song, album);
      if (alreadyIn) {
        await removeSongFromAlbumApi(album.id, song.id, activeAddress);
        const nextIds = currentIds.filter((id) => id !== album.id);
        const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? null;
        store.updateSong(song.id, {
          album_ids: nextIds,
          album_title: nextPrimary?.title ?? null,
        });
        setAlbumTargetSong((prev) =>
          prev?.id === song.id ? { ...prev, album_ids: nextIds, album_title: nextPrimary?.title ?? null } : prev,
        );
        toast.success(`Removed from "${album.title}"`);
      } else {
        await addSongToAlbumApi(album.id, song.id, activeAddress);
        const nextIds = currentIds.includes(album.id) ? currentIds : [...currentIds, album.id];
        const nextPrimary = nextIds.map((id) => albumsMap.get(id)).find(Boolean) ?? album;
        store.updateSong(song.id, {
          album_ids: nextIds,
          album_title: nextPrimary.title,
        });
        setAlbumTargetSong((prev) =>
          prev?.id === song.id ? { ...prev, album_ids: nextIds, album_title: nextPrimary.title } : prev,
        );
        toast.success(`Added to "${album.title}"`);
      }
      await invalidateAlbumRelatedCaches(queryClient);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update album');
    } finally {
      setAssigningAlbumId(null);
    }
  };

  const handleCreateAlbumAndAttach = async (e: React.FormEvent, songToAttach: Song) => {
    e.preventDefault();
    if (!activeAddress || !newAlbumTitle.trim()) return;
    setCreatingAlbum(true);
    try {
      const created = await createAlbumApi(
        {
          title: newAlbumTitle.trim(),
          creator: activeAddress,
          public: false,
        },
        activeAddress,
      );
      await addSongToAlbumApi(created.id, songToAttach.id, activeAddress);
      const currentIds = getSongAlbumIds(songToAttach, albums);
      const nextIds = [...currentIds, created.id];
      store.updateSong(songToAttach.id, {
        album_ids: nextIds,
        album_title: created.title,
      });
      setAlbumTargetSong((prev) =>
        prev?.id === songToAttach.id ? { ...prev, album_ids: nextIds, album_title: created.title } : prev,
      );
      await invalidateAlbumRelatedCaches(queryClient);
      setNewAlbumTitle('');
      toast.success(`Added to "${created.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create album');
    } finally {
      setCreatingAlbum(false);
    }
  };

  const handleCloseShareDialog = (open: boolean) => {
    setShowShareDialog(open);
    if (!open) {
      clearMintSuccessShare();
      setShareData(null);
    }
  };

  const activeSongForAlbumModal = useMemo(() => {
    if (!albumTargetSong) return null;
    return state.songs.find((s) => s.id === albumTargetSong.id) ?? albumTargetSong;
  }, [albumTargetSong, state.songs]);

  return (
    <div className={`profile-container dashboard-page ${className}`.trim()}>
      {/* Compact Page Header with LISTS | CHARTS switcher */}
      <div className="profile-header">
        <div className="profile-header-left">
          <div className="profile-title-cluster">
            <Glitch text="DASHBOARD" className="profile-title-text" />
          </div>
          <div className="profile-subtitle">PUBLISHED RELEASES &amp; EARNINGS</div>
        </div>

        {activeAddress && publishedSongsList.length > 0 && (
          <div
            className="earn-view-bar dashboard-header-view-bar"
            role="tablist"
            aria-label="Dashboard view mode"
            data-guide="dashboard.view-bar"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'list'}
              className={`earn-view-bar-tab ${viewMode === 'list' ? 'active' : ''}`}
              onClick={() => setViewMode('list')}
            >
              <List size={11} />
              <span>LISTS ({filteredSongs.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'charts'}
              className={`earn-view-bar-tab ${viewMode === 'charts' ? 'active' : ''}`}
              onClick={() => setViewMode('charts')}
            >
              <BarChart3 size={11} />
              <span>CHARTS</span>
            </button>
          </div>
        )}
      </div>

      {!activeAddress ? (
        <div className="profile-section earn-catalog-section">
          <div className="profile-empty">
            <div className="profile-profile-avatar-placeholder">
              <User size={20} />
            </div>
            <span className="profile-empty-title">
              {isReconnecting ? 'RECONNECTING…' : 'SIGN IN TO VIEW DASHBOARD'}
            </span>
            <span className="profile-empty-desc">
              Track your published releases, streaming royalties, and license sales.
            </span>
            {!isReconnecting && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => void openGate({ steps: ['login'], force: true })}
              >
                SIGN IN
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="earn-dashboard">
          {publishedSongsList.length > 0 && (
            <div
              className={`earn-toolbar ${mobileSearchOpen || Boolean(search) ? 'search-open' : ''}`}
              data-guide="dashboard.toolbar"
            >
              {/* Network Filter */}
              <div className="market-view-select-wrap">
                <Tooltip
                  title="Network Filter"
                  description={networkFilter === 'all' ? 'ALL' : networkFilter.toUpperCase()}
                >
                  <button
                    ref={netRef}
                    type="button"
                    className={`profile-header-trigger ${netDropdownOpen ? 'open' : ''}`}
                    onClick={() => {
                      const next = !netDropdownOpen;
                      closeAllDropdowns();
                      setNetDropdownOpen(next);
                    }}
                    aria-haspopup="listbox"
                    aria-expanded={netDropdownOpen}
                    aria-label="Filter revenue by network"
                  >
                    {networkFilter === 'all' ? (
                      <Globe size={12} />
                    ) : (
                      <img
                        src={getNetworkLogo(networkFilter) || ''}
                        alt=""
                        className="earn-net-logo"
                      />
                    )}
                    <span className="profile-dropdown-label">
                      {networkFilter === 'all' ? 'ALL' : networkFilter.toUpperCase()}
                    </span>
                    <ChevronDown size={11} className="market-popover-chevron" />
                  </button>
                </Tooltip>

                <Popover
                  open={netDropdownOpen}
                  onClose={() => setNetDropdownOpen(false)}
                  anchorRef={netRef}
                  placement="bottom"
                  align="start"
                  mobileSheet
                  sheetTitle="NETWORK"
                  className="market-popover-menu profile-header-popover"
                  role="listbox"
                  ariaLabel="Filter revenue by network"
                >
                  <div className="market-popover-list">
                    <button
                      type="button"
                      role="option"
                      aria-selected={networkFilter === 'all'}
                      className={`market-popover-option ${networkFilter === 'all' ? 'selected' : ''}`}
                      onClick={() => {
                        setNetworkFilter('all');
                        setNetDropdownOpen(false);
                      }}
                    >
                      <Globe size={12} />
                      <span>ALL</span>
                    </button>
                    {activeNetworkFilters(activeChains).map((item) => (
                      <button
                        key={item.family}
                        type="button"
                        role="option"
                        aria-selected={networkFilter === item.family}
                        className={`market-popover-option ${networkFilter === item.family ? 'selected' : ''}`}
                        onClick={() => {
                          setNetworkFilter(item.family);
                          setNetDropdownOpen(false);
                        }}
                      >
                        {item.logoUrl && <img src={item.logoUrl} alt="" className="earn-net-logo" />}
                        <span>{item.label.toUpperCase()}</span>
                      </button>
                    ))}
                  </div>
                </Popover>
              </div>

              {/* Desktop KPI Strip */}
              <div
                className="earn-kpi-inline-strip"
                role="group"
                aria-label="Creator earnings and streaming metrics"
              >
                {kpiItems.map((item) => {
                  const ItemIcon = item.icon;
                  const isPrimaryTier =
                    item.id === 'profit' || item.id === 'plays' || item.id === 'streamed';
                  const isActive = selectedStat === item.id;
                  return (
                    <Tooltip key={item.id} title={item.label} description={item.tooltip}>
                      <button
                        type="button"
                        className={`earn-kpi-inline-pill ${isPrimaryTier ? 'tier-primary' : 'tier-secondary'} ${isActive ? 'active' : ''}`}
                        onClick={() => handleSelectStat(item.id)}
                        aria-pressed={isActive}
                      >
                        <ItemIcon size={11} className="earn-kpi-icon" />
                        <span className="earn-kpi-label">{item.label}</span>
                        <span className="earn-kpi-value">{item.value}</span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>

              {/* Intermediate Overflow Dropdown (861px–1120px) */}
              <div className="market-view-select-wrap earn-kpi-overflow-wrap">
                {(() => {
                  const activeSecondary =
                    secondaryKpis.find((k) => k.id === selectedStat) ?? secondaryKpis[0];
                  const SecIcon = activeSecondary.icon;
                  const isSecondaryActive = selectedStat === 'ratio' || selectedStat === 'licenses';
                  return (
                    <Tooltip title={activeSecondary.label} description={activeSecondary.tooltip}>
                      <button
                        ref={overflowStatRef}
                        type="button"
                        className={`profile-header-trigger earn-kpi-trigger ${isSecondaryActive ? 'active' : ''} ${overflowStatOpen ? 'open' : ''}`}
                        onClick={() => {
                          const next = !overflowStatOpen;
                          closeAllDropdowns();
                          setOverflowStatOpen(next);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={overflowStatOpen}
                        aria-label="More earnings stats"
                      >
                        <SecIcon size={11} className="earn-kpi-icon" />
                        <span className="earn-kpi-label">{activeSecondary.label}</span>
                        <span className="earn-kpi-value">{activeSecondary.value}</span>
                        <ChevronDown size={11} className="market-popover-chevron" />
                      </button>
                    </Tooltip>
                  );
                })()}

                <Popover
                  open={overflowStatOpen}
                  onClose={() => setOverflowStatOpen(false)}
                  anchorRef={overflowStatRef}
                  placement="bottom"
                  align="start"
                  mobileSheet
                  sheetTitle="MORE STATS"
                  className="market-popover-menu profile-header-popover earn-kpi-popover"
                  role="listbox"
                  ariaLabel="More earnings stats"
                >
                  <div className="market-popover-list">
                    {secondaryKpis.map((item) => {
                      const ItemIcon = item.icon;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={selectedStat === item.id}
                          className={`market-popover-option earn-kpi-option ${selectedStat === item.id ? 'selected' : ''}`}
                          onClick={() => handleSelectStat(item.id)}
                        >
                          <span className="earn-kpi-opt-left">
                            <ItemIcon size={12} />
                            <span>{item.label}</span>
                          </span>
                          <span className="earn-kpi-opt-val">{item.value}</span>
                        </button>
                      );
                    })}
                  </div>
                </Popover>
              </div>

              {/* Mobile & Tablet KPI Selector (<= 860px — shows ALL 5 metrics in sheet!) */}
              <div className="market-view-select-wrap earn-kpi-select-wrap">
                <Tooltip title={activeKpi.label} description={activeKpi.tooltip}>
                  <button
                    ref={mobileStatRef}
                    type="button"
                    className={`profile-header-trigger earn-kpi-trigger ${mobileStatOpen ? 'open' : ''}`}
                    onClick={() => {
                      const next = !mobileStatOpen;
                      closeAllDropdowns();
                      setMobileStatOpen(next);
                    }}
                    aria-haspopup="listbox"
                    aria-expanded={mobileStatOpen}
                    aria-label={`Selected metric: ${activeKpi.label} ${activeKpi.value}`}
                  >
                    {(() => {
                      const ActiveIcon = activeKpi.icon;
                      return <ActiveIcon size={11} className="earn-kpi-icon" />;
                    })()}
                    <span className="earn-kpi-label">{activeKpi.label}</span>
                    <span className="earn-kpi-value">{activeKpi.value}</span>
                    <ChevronDown size={11} className="market-popover-chevron" />
                  </button>
                </Tooltip>

                <Popover
                  open={mobileStatOpen}
                  onClose={() => setMobileStatOpen(false)}
                  anchorRef={mobileStatRef}
                  placement="bottom"
                  align="start"
                  mobileSheet
                  sheetTitle="METRICS"
                  className="market-popover-menu profile-header-popover earn-kpi-popover"
                  role="listbox"
                  ariaLabel="Creator metrics"
                >
                  <div className="market-popover-list">
                    {kpiItems.map((item) => {
                      const ItemIcon = item.icon;
                      const isSelected = selectedStat === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`market-popover-option earn-kpi-option ${isSelected ? 'selected' : ''}`}
                          onClick={() => handleSelectStat(item.id)}
                        >
                          <span className="earn-kpi-opt-left">
                            <ItemIcon size={12} />
                            <span>{item.label}</span>
                          </span>
                          <span className="earn-kpi-opt-val">
                            {item.value}
                            {isSelected && <Check size={11} className="earn-kpi-opt-check" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </Popover>
              </div>

              {/* CHARTS Mode Filters */}
              {viewMode === 'charts' && (
                <>
                  <div className="market-view-select-wrap">
                    <Tooltip
                      title="Revenue Source"
                      description={
                        SOURCE_OPTIONS.find((o) => o.value === sourceFilter)?.label ?? 'ALL SOURCES'
                      }
                    >
                      <button
                        ref={sourceRef}
                        type="button"
                        className={`profile-header-trigger ${sourceDropdownOpen ? 'open' : ''}`}
                        onClick={() => {
                          const next = !sourceDropdownOpen;
                          closeAllDropdowns();
                          setSourceDropdownOpen(next);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={sourceDropdownOpen}
                        aria-label="Filter revenue source"
                      >
                        {sourceFilter === 'streams' ? (
                          <Headphones size={11} />
                        ) : sourceFilter === 'licenses' ? (
                          <KeyRound size={11} />
                        ) : (
                          <Layers size={11} />
                        )}
                        <span className="profile-dropdown-label">
                          {SOURCE_OPTIONS.find((o) => o.value === sourceFilter)?.label ?? 'ALL SOURCES'}
                        </span>
                        <ChevronDown size={11} className="market-popover-chevron" />
                      </button>
                    </Tooltip>

                    <Popover
                      open={sourceDropdownOpen}
                      onClose={() => setSourceDropdownOpen(false)}
                      anchorRef={sourceRef}
                      placement="bottom"
                      align="start"
                      mobileSheet
                      sheetTitle="REVENUE SOURCE"
                      className="market-popover-menu profile-header-popover"
                      role="listbox"
                      ariaLabel="Filter revenue source"
                    >
                      <div className="market-popover-list">
                        {SOURCE_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            role="option"
                            aria-selected={sourceFilter === opt.value}
                            className={`market-popover-option ${sourceFilter === opt.value ? 'selected' : ''}`}
                            onClick={() => {
                              setSourceFilter(opt.value);
                              setSourceDropdownOpen(false);
                            }}
                          >
                            {opt.value === 'streams' ? (
                              <Headphones size={12} />
                            ) : opt.value === 'licenses' ? (
                              <KeyRound size={12} />
                            ) : (
                              <Layers size={12} />
                            )}
                            <span>{opt.label}</span>
                          </button>
                        ))}
                      </div>
                    </Popover>
                  </div>

                  <div className="market-view-select-wrap">
                    <Tooltip
                      title="Time Horizon"
                      description={
                        DATE_WINDOW_OPTIONS.find((o) => o.value === dateWindow)?.label ?? 'LAST 30D'
                      }
                    >
                      <button
                        ref={dateRef}
                        type="button"
                        className={`profile-header-trigger ${dateDropdownOpen ? 'open' : ''}`}
                        onClick={() => {
                          const next = !dateDropdownOpen;
                          closeAllDropdowns();
                          setDateDropdownOpen(next);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={dateDropdownOpen}
                        aria-label="Select chart time window"
                      >
                        <Calendar size={11} />
                        <span className="profile-dropdown-label">
                          {DATE_WINDOW_OPTIONS.find((o) => o.value === dateWindow)?.label ?? 'LAST 30D'}
                        </span>
                        <ChevronDown size={11} className="market-popover-chevron" />
                      </button>
                    </Tooltip>

                    <Popover
                      open={dateDropdownOpen}
                      onClose={() => setDateDropdownOpen(false)}
                      anchorRef={dateRef}
                      placement="bottom"
                      align="start"
                      mobileSheet
                      sheetTitle="TIME HORIZON"
                      className="market-popover-menu profile-header-popover"
                      role="listbox"
                      ariaLabel="Select chart time window"
                    >
                      <div className="market-popover-list">
                        {DATE_WINDOW_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            role="option"
                            aria-selected={dateWindow === opt.value}
                            className={`market-popover-option ${dateWindow === opt.value ? 'selected' : ''}`}
                            onClick={() => {
                              setDateWindow(opt.value);
                              setDateDropdownOpen(false);
                            }}
                          >
                            <Calendar size={12} />
                            <span>{opt.label}</span>
                          </button>
                        ))}
                      </div>
                    </Popover>
                  </div>
                </>
              )}

              <div className="earn-toolbar-right">
                {viewMode === 'list' && (
                  <>
                    <div
                      className={`profile-header-search ${mobileSearchOpen || Boolean(search) ? 'expanded' : ''}`}
                    >
                      <Tooltip title="Search Releases">
                        <button
                          type="button"
                          className="profile-header-search-toggle"
                          onClick={() => {
                            setMobileSearchOpen((prev) => {
                              const next = !prev;
                              if (next) setTimeout(() => searchInputRef.current?.focus(), 0);
                              return next;
                            });
                          }}
                          aria-label="Search published tracks"
                        >
                          <Search size={12} />
                        </button>
                      </Tooltip>
                      <input
                        ref={searchInputRef}
                        type="text"
                        className="profile-header-search-input"
                        placeholder="Search releases..."
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                      {(search || mobileSearchOpen) && (
                        <button
                          type="button"
                          className="profile-header-search-clear"
                          onClick={() => {
                            setSearch('');
                            setMobileSearchOpen(false);
                          }}
                          aria-label="Clear search"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>

                    <div className="market-view-select-wrap">
                      <Tooltip
                        title="Sort Releases"
                        description={
                          sortBy === 'profit'
                            ? 'PROFIT'
                            : sortBy === 'sold'
                              ? 'LICENSES SOLD'
                              : sortBy === 'plays'
                                ? 'PLAYS'
                                : 'RECENT'
                        }
                      >
                        <button
                          ref={sortRef}
                          type="button"
                          className={`profile-header-trigger ${sortDropdownOpen ? 'open' : ''}`}
                          onClick={() => {
                            const next = !sortDropdownOpen;
                            closeAllDropdowns();
                            setSortDropdownOpen(next);
                          }}
                          aria-haspopup="listbox"
                          aria-expanded={sortDropdownOpen}
                          aria-label="Sort published releases"
                        >
                          {sortBy === 'profit' ? (
                            <DollarSign size={11} />
                          ) : sortBy === 'sold' ? (
                            <Disc3 size={11} />
                          ) : sortBy === 'plays' ? (
                            <Headphones size={11} />
                          ) : (
                            <Clock size={11} />
                          )}
                          <span className="profile-dropdown-label">
                            {sortBy === 'profit'
                              ? 'PROFIT'
                              : sortBy === 'sold'
                                ? 'SOLD'
                                : sortBy === 'plays'
                                  ? 'PLAYS'
                                  : 'RECENT'}
                          </span>
                          <ChevronDown size={11} className="market-popover-chevron" />
                        </button>
                      </Tooltip>

                      <Popover
                        open={sortDropdownOpen}
                        onClose={() => setSortDropdownOpen(false)}
                        anchorRef={sortRef}
                        placement="bottom"
                        align="end"
                        mobileSheet
                        sheetTitle="SORT RELEASES"
                        className="market-popover-menu profile-header-popover"
                        role="listbox"
                        ariaLabel="Sort published releases"
                      >
                        <div className="market-popover-list">
                          <button
                            type="button"
                            role="option"
                            aria-selected={sortBy === 'profit'}
                            className={`market-popover-option ${sortBy === 'profit' ? 'selected' : ''}`}
                            onClick={() => {
                              setSortBy('profit');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <DollarSign size={12} />
                            <span>PROFIT</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={sortBy === 'sold'}
                            className={`market-popover-option ${sortBy === 'sold' ? 'selected' : ''}`}
                            onClick={() => {
                              setSortBy('sold');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Disc3 size={12} />
                            <span>LICENSES SOLD</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={sortBy === 'plays'}
                            className={`market-popover-option ${sortBy === 'plays' ? 'selected' : ''}`}
                            onClick={() => {
                              setSortBy('plays');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Headphones size={12} />
                            <span>PLAYS</span>
                          </button>
                          <button
                            type="button"
                            role="option"
                            aria-selected={sortBy === 'recent'}
                            className={`market-popover-option ${sortBy === 'recent' ? 'selected' : ''}`}
                            onClick={() => {
                              setSortBy('recent');
                              setSortDropdownOpen(false);
                            }}
                          >
                            <Clock size={12} />
                            <span>RECENT</span>
                          </button>
                        </div>
                      </Popover>
                    </div>
                  </>
                )}

                <Tooltip title="Sync Revenue">
                  <button
                    type="button"
                    className="profile-header-icon-btn"
                    onClick={() => void refetchEarnings()}
                    aria-label="Sync revenue"
                  >
                    <RotateCcw size={12} className={loadingEarnings ? 'spin-icon' : ''} />
                  </button>
                </Tooltip>
              </div>
            </div>
          )}

          <div className="profile-section earn-catalog-section" data-guide="dashboard.content">
            <div className="profile-section-body">
              {publishedSongsList.length === 0 ? (
                <div className="profile-empty">
                  <span className="profile-empty-title">NO PUBLISHED RELEASES YET</span>
                  <span className="profile-empty-desc">
                    Publish a track from your Workspace to earn from streams and licenses.
                  </span>
                  <Button variant="secondary" size="xs" onClick={() => onNavigate('profile')}>
                    <Briefcase size={11} />
                    <span>
                      {draftsCount > 0
                        ? `OPEN WORKSPACE (${draftsCount} DRAFTS)`
                        : 'OPEN WORKSPACE'}
                    </span>
                  </Button>
                </div>
              ) : viewMode === 'charts' ? (
                <Earn
                  songs={publishedSongsList}
                  songMetrics={analytics.allSongMetrics}
                  events={analytics.events}
                  globalNetworkFilter={networkFilter}
                  onNetworkFilterChange={setNetworkFilter}
                  earnView={viewMode}
                  onEarnViewChange={setViewMode}
                  dateWindow={dateWindow}
                  onDateWindowChange={setDateWindow}
                  sourceFilter={sourceFilter}
                  onSourceFilterChange={setSourceFilter}
                  chartView={chartView}
                  onChartViewChange={handleChartViewChange}
                  hideControlRail
                  onRefresh={() => void refetchEarnings()}
                  isRefreshing={loadingEarnings}
                  onSelectSong={(song) => {
                    const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
                    if (isPlayingThis) {
                      void store.setPlaying(false);
                    } else {
                      void store.playSong(song, filteredSongs, null, 'dashboard:published', false, {
                        domain: 'workspace',
                        id: 'dashboard:published',
                        label: 'Dashboard · Published',
                        isPrivate: false,
                      });
                    }
                  }}
                />
              ) : filteredSongs.length === 0 ? (
                <div className="profile-empty">
                  <span className="profile-empty-title">NO MATCHING RELEASES</span>
                  <span className="profile-empty-desc">
                    Try clearing your search or switching the network filter.
                  </span>
                </div>
              ) : (
                <div className="earn-list-table" role="table" aria-label="Published releases ledger">
                  <div className="earn-list-header" role="row">
                    <div className="earn-list-th earn-cell-track" role="columnheader">
                      RELEASE
                    </div>
                    <div className="earn-list-th earn-cell-network" role="columnheader">
                      NETWORK
                    </div>
                    <div className="earn-list-th earn-cell-profit" role="columnheader">
                      PROFIT
                    </div>
                    <div className="earn-list-th earn-cell-licenses" role="columnheader">
                      LICENSES
                    </div>
                    <div className="earn-list-th earn-cell-metrics" role="columnheader">
                      PLAYS
                    </div>
                    <div className="earn-list-th earn-cell-actions" role="columnheader">
                      ACTIONS
                    </div>
                  </div>
                  <div className="earn-list-body" role="rowgroup">
                    {filteredSongs.map((song) => {
                      const versionNumber = publishedVersionNumberById.get(song.id) ?? null;
                      const isPlayingThis = state.isPlaying && state.activeSong?.id === song.id;
                      const albumSummary = resolveSongAlbumSummary(song, albumsMap, albums);
                      const albumCover = albumSummary.primaryAlbum?.cover || null;
                      const earning = analytics.songMetrics[song.id] ?? undefined;

                      return (
                        <Asset
                          key={song.id}
                          song={song}
                          creatorHandle={nickname?.trim() || activeAddress || song.creator}
                          versionNumber={versionNumber}
                          earning={earning}
                          networkFilter={networkFilter}
                          albumTitle={albumSummary.label}
                          albumCover={albumCover}
                          isPlayingThis={isPlayingThis}
                          isMenuOpen={menuOpenId === song.id}
                          onToggleMenu={() => {
                            closeAllDropdowns();
                            setMenuOpenId(menuOpenId === song.id ? null : song.id);
                          }}
                          onPlayToggle={() => {
                            if (isPlayingThis) {
                              void store.setPlaying(false);
                            } else {
                              void store.playSong(song, filteredSongs, null, 'dashboard:published', false, {
                                domain: 'workspace',
                                id: 'dashboard:published',
                                label: 'Dashboard · Published',
                                isPrivate: false,
                              });
                            }
                          }}
                          onAddToAlbum={(s) => {
                            setMenuOpenId(null);
                            setAlbumTargetSong(s);
                          }}
                          onDirectVideo={(s) => {
                            setMenuOpenId(null);
                            onDirectVideo(s);
                          }}
                          onCheckOriginality={
                            checksEnabled
                              ? (s) => {
                                setMenuOpenId(null);
                                setCheckReportSong(s);
                              }
                              : undefined
                          }
                          onDownload={handleDownload}
                          onDelete={handleDelete}
                          onShare={(s) => {
                            setMenuOpenId(null);
                            setShareData(
                              songToShareData(
                                s,
                                nickname?.trim() || activeAddress || s.creator,
                                false,
                                albumCover,
                              ),
                            );
                            setShowShareDialog(true);
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Multi-Album Assignment Modal */}
      <Modal
        isOpen={Boolean(activeSongForAlbumModal)}
        onClose={() => setAlbumTargetSong(null)}
        title="ALBUMS"
        size="sm"
      >
        {activeSongForAlbumModal && (
          <div className="profile-modal-body">
            <div className="market-playlist-modal-target">{activeSongForAlbumModal.title}</div>

            <div className="market-playlist-modal-list">
              {albums.length === 0 ? (
                <div className="market-playlist-modal-empty">Create an album below</div>
              ) : (
                albums.map((album) => {
                  const alreadyIn = songInAlbum(activeSongForAlbumModal, album);
                  const albumTrackCount =
                    album.song_count ?? resolveAlbumSongs(album, state.songs).length;
                  return (
                    <button
                      key={album.id}
                      type="button"
                      className={`market-playlist-modal-option ${alreadyIn ? 'in-playlist' : ''}`}
                      disabled={assigningAlbumId === album.id}
                      onClick={() => void handleToggleSongInAlbum(album, activeSongForAlbumModal)}
                    >
                      <div className="market-playlist-modal-option-left">
                        {album.public ? <Globe size={12} /> : <Lock size={12} />}
                        <span className="market-playlist-modal-option-title">{album.title}</span>
                      </div>
                      <span className="market-playlist-modal-option-meta">
                        {alreadyIn ? <Check size={12} /> : `${albumTrackCount}`}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <form
              className="market-playlist-modal-create"
              onSubmit={(e) => void handleCreateAlbumAndAttach(e, activeSongForAlbumModal)}
            >
              <input
                type="text"
                className="market-playlist-modal-input"
                placeholder="New album..."
                value={newAlbumTitle}
                onChange={(e) => setNewAlbumTitle(e.target.value)}
                maxLength={80}
              />
              <Button
                type="submit"
                size="xs"
                variant="primary"
                disabled={creatingAlbum || !newAlbumTitle.trim()}
                aria-label="Create album and add track"
              >
                <Plus size={12} />
              </Button>
            </form>
          </div>
        )}
      </Modal>

      <Report
        isOpen={Boolean(checkReportSong)}
        onClose={() => setCheckReportSong(null)}
        song={checkReportSong}
        onEditSection={
          onEditSong
            ? (target, range) => {
              setCheckReportSong(null);
              onEditSong(target, range);
            }
            : undefined
        }
      />

      <ShareModal
        isOpen={showShareDialog}
        onClose={() => handleCloseShareDialog(false)}
        data={shareData}
      />
    </div>
  );
};
