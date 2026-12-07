import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { BarChart3, Briefcase, List, User } from 'lucide-react';
import { useGuideOwner } from '@/components/guide/owners';
import { CatalogTable } from '@/components/dashboard/table';
import { Toolbar } from '@/components/dashboard/toolbar';
import {
  computePublishedVersions,
  filterAndSortReleases,
  resolveSongAlbumTitleString,
  type ChartView,
  type DateWindow,
  type ListSortKey,
  type RevenueSourceFilter,
  type StatId,
} from '@/components/dashboard/types';
import { ShareModal } from '@/components/share/modal';
import { MultiAlbumModal } from '@/components/songs/albums';
import { Report } from '@/components/songs/check';
import { Button } from '@/components/ui/button';
import { Glitch } from '@/components/ui/glitch';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { getSongAlbumIds, useCreatorAlbums } from '@/hooks/use-albums';
import { useCatalog } from '@/hooks/use-catalog';
import { useCreatorEarnings } from '@/hooks/use-earnings';
import { useCatalogLicenseSales } from '@/hooks/use-license';
import { useOptions } from '@/hooks/use-options';
import { useProfile } from '@/hooks/use-profile';
import { useCreatorSongs } from '@/hooks/use-songs';
import { canonical } from '@/lib/address';
import { computeEarnings, type NetworkFilter } from '@/lib/earnings';
import { openGate } from '@/lib/gate';
import type { Route } from '@/lib/routes';
import type { Song } from '@/lib/schema';
import { clearMintSuccessShare, songToShareData, type MintShareData } from '@/lib/share';
import { readSongs } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';

const Earn = lazy(() => import('@/components/dashboard/charts'));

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
  const { readAddress, isReconnecting } = useSelectedUserAddress();
  const checksEnabled = Boolean(useOptions().data?.checks?.enabled);
  const activeAddress = readAddress ? canonical(readAddress) : null;
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);

  const [networkFilter, setNetworkFilter] = useState<NetworkFilter>('all');
  const [sortBy, setSortBy] = useState<ListSortKey>('profit');
  const [sourceFilter, setSourceFilter] = useState<RevenueSourceFilter>('all');
  const [dateWindow, setDateWindow] = useState<DateWindow>('30d');
  const [selectedStat, setSelectedStat] = useState<StatId>('profit');
  const [chartView, setChartView] = useState<ChartView>('profit');
  const [search, setSearch] = useState('');
  const [refreshToken, setRefreshToken] = useState(0);
  const [checkReportSong, setCheckReportSong] = useState<Song | null>(null);
  const [albumTargetSong, setAlbumTargetSong] = useState<Song | null>(null);
  const [shareData, setShareData] = useState<MintShareData | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'charts'>(() => {
    try {
      return sessionStorage.getItem('dashboard:view') === 'charts' ? 'charts' : 'list';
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

  const { data: albums = [] } = useCreatorAlbums(activeAddress);
  const { nickname } = useProfile(activeAddress);
  const creatorSongsQuery = useCreatorSongs(activeAddress, 100);
  const { data: earningsData, isLoading: loadingEarnings, refetch: refetchEarnings } =
    useCreatorEarnings(activeAddress, 'all', Boolean(activeAddress));

  useGuideOwner({
    id: 'dashboard',
    scope: activeAddress ?? 'guest',
    handles: (step) => ['G1', 'G2', 'G3'].includes(step.id),
    prepare: ({ step }) => ({
      target:
        step.id === 'G1'
          ? 'dashboard.toolbar'
          : step.id === 'G2'
            ? 'dashboard.view-bar'
            : 'dashboard.content',
    }),
  });

  const songs = useMemo<Song[]>(() => {
    if (!activeAddress && !isReconnecting) return [];
    if (creatorSongsQuery.data) return creatorSongsQuery.data;
    return activeAddress ? readSongs(activeAddress) ?? [] : [];
  }, [activeAddress, isReconnecting, creatorSongsQuery.data]);

  const catalog = useCatalog({ activeAddress, albums, songs });
  const publishedSongsList = useMemo(
    () => songs.filter((s) => Boolean(s.public || s.chain_song_id)),
    [songs],
  );
  const draftsCount = useMemo(
    () => songs.filter((s) => !s.public && !s.chain_song_id && !s.is_remix && !s.source).length,
    [songs],
  );
  const publishedVersionNumberById = useMemo(
    () => computePublishedVersions(publishedSongsList),
    [publishedSongsList],
  );
  const liveLicenseSales = useCatalogLicenseSales(publishedSongsList, Boolean(activeAddress));
  const analytics = useMemo(
    () => computeEarnings(publishedSongsList, earningsData, networkFilter, liveLicenseSales),
    [publishedSongsList, earningsData, networkFilter, liveLicenseSales],
  );
  const filteredSongs = useMemo(
    () =>
      filterAndSortReleases(
        publishedSongsList,
        analytics.filteredSongs,
        analytics.allSongMetrics,
        search,
        sortBy,
        (song) => resolveSongAlbumTitleString(getSongAlbumIds(song, albums), catalog.albumsMap),
      ),
    [publishedSongsList, analytics.filteredSongs, analytics.allSongMetrics, search, sortBy, albums, catalog.albumsMap],
  );

  const handleSelectStat = useCallback((statId: StatId) => {
    setSelectedStat(statId);
    if (statId !== 'licenses') setChartView(statId);
    if (statId === 'profit' || statId === 'plays') setSortBy(statId);
    else if (statId === 'licenses') setSortBy('sold');
  }, []);

  const handleChartViewChange = useCallback((next: ChartView) => {
    setChartView(next);
    setSelectedStat(next);
  }, []);

  const handleRefresh = useCallback(() => {
    setRefreshToken((n) => n + 1);
    void refetchEarnings();
  }, [refetchEarnings]);

  const handlePlayToggle = useCallback(
    (song: Song) => {
      if (isPlaying && activeSongId === song.id) {
        void store.setPlaying(false);
        return;
      }
      void store.playSong(song, filteredSongs, null, 'dashboard:published', false, {
        domain: 'workspace',
        id: 'dashboard:published',
        label: 'Dashboard · Published',
        isPrivate: false,
      });
    },
    [isPlaying, activeSongId, filteredSongs],
  );

  const activeSongForAlbumModal = useMemo(
    () => (albumTargetSong ? songs.find((s) => s.id === albumTargetSong.id) ?? albumTargetSong : null),
    [albumTargetSong, songs],
  );
  const activeSongAlbumIds = useMemo(
    () => (activeSongForAlbumModal ? getSongAlbumIds(activeSongForAlbumModal, albums) : []),
    [activeSongForAlbumModal, albums],
  );
  const creatorHandle = nickname?.trim() || activeAddress;

  return (
    <div className={`profile-container dashboard-page ${className}`.trim()}>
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
              <Button variant="primary" size="sm" onClick={() => void openGate({ steps: ['login'], force: true })}>
                SIGN IN
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="earn-dashboard">
          {publishedSongsList.length > 0 && (
            <Toolbar
              viewMode={viewMode}
              summary={analytics.summary}
              networkFilter={networkFilter}
              onNetworkFilterChange={setNetworkFilter}
              selectedStat={selectedStat}
              onSelectStat={handleSelectStat}
              sourceFilter={sourceFilter}
              onSourceFilterChange={setSourceFilter}
              dateWindow={dateWindow}
              onDateWindowChange={setDateWindow}
              sortBy={sortBy}
              onSortByChange={setSortBy}
              search={search}
              onSearchChange={setSearch}
              isRefreshing={loadingEarnings}
              onRefresh={handleRefresh}
            />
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
                      {draftsCount > 0 ? `OPEN WORKSPACE (${draftsCount} DRAFTS)` : 'OPEN WORKSPACE'}
                    </span>
                  </Button>
                </div>
              ) : viewMode === 'charts' ? (
                <Suspense
                  fallback={
                    <div className="profile-empty">
                      <span className="profile-empty-title">LOADING CHARTS…</span>
                    </div>
                  }
                >
                  <Earn
                    songs={publishedSongsList}
                    songMetrics={analytics.allSongMetrics}
                    events={analytics.events}
                    globalNetworkFilter={networkFilter}
                    dateWindow={dateWindow}
                    onDateWindowChange={setDateWindow}
                    sourceFilter={sourceFilter}
                    onSourceFilterChange={setSourceFilter}
                    chartView={chartView}
                    onChartViewChange={handleChartViewChange}
                    refreshToken={(earningsData?.updatedAt ?? 0) + refreshToken}
                    onSelectSong={handlePlayToggle}
                  />
                </Suspense>
              ) : filteredSongs.length === 0 ? (
                <div className="profile-empty">
                  <span className="profile-empty-title">NO MATCHING RELEASES</span>
                  <span className="profile-empty-desc">
                    Try clearing your search or switching the network filter.
                  </span>
                </div>
              ) : (
                <CatalogTable
                  songs={filteredSongs}
                  songMetrics={analytics.songMetrics}
                  liveLicenseSales={liveLicenseSales}
                  publishedVersionNumberById={publishedVersionNumberById}
                  albums={albums}
                  albumsMap={catalog.albumsMap}
                  creatorHandle={creatorHandle}
                  networkFilter={networkFilter}
                  resetKey={`${networkFilter}:${sortBy}:${search}`}
                  activeSongId={activeSongId}
                  isPlaying={isPlaying}
                  onPlayToggle={handlePlayToggle}
                  onAddToAlbum={setAlbumTargetSong}
                  onDirectVideo={onDirectVideo}
                  onCheckOriginality={checksEnabled ? setCheckReportSong : undefined}
                  onDownload={(s) => void catalog.downloadTrack(s)}
                  onDelete={(id) => void catalog.removeTrack(id)}
                  onShare={(s, albumCover) =>
                    setShareData(songToShareData(s, creatorHandle || s.creator, false, albumCover))
                  }
                />
              )}
            </div>
          </div>
        </div>
      )}

      <MultiAlbumModal
        open={Boolean(activeSongForAlbumModal)}
        song={activeSongForAlbumModal}
        albums={albums}
        selectedIds={activeSongAlbumIds}
        busy={Boolean(catalog.assigningAlbumId) || catalog.creatingAlbum}
        onToggle={(albumId) => {
          const album = catalog.albumsMap.get(albumId);
          if (!album || !activeSongForAlbumModal) return;
          void catalog.toggleSongInAlbum(album, activeSongForAlbumModal).then((updates) => {
            if (updates) {
              setAlbumTargetSong((prev) =>
                prev?.id === activeSongForAlbumModal.id ? { ...prev, ...updates } : prev,
              );
            }
          });
        }}
        onCreateAlbum={async (title) => {
          if (!activeSongForAlbumModal) return;
          const created = await catalog.createAlbumAndAttach(title, activeSongForAlbumModal);
          if (created) {
            setAlbumTargetSong((prev) =>
              prev?.id === activeSongForAlbumModal.id
                ? { ...prev, album_ids: [...activeSongAlbumIds, created.id], album_title: created.title }
                : prev,
            );
          }
        }}
        onClose={() => setAlbumTargetSong(null)}
      />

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
        isOpen={Boolean(shareData)}
        onClose={() => {
          clearMintSuccessShare();
          setShareData(null);
        }}
        data={shareData}
      />
    </div>
  );
};
