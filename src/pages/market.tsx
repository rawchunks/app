import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, AlertCircle, Compass, Disc3 } from 'lucide-react';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Catalog, resolvePlayable, useMarketCatalog } from '@/components/market/catalog';
import {
  Collections,
  deletePlaylistEntry,
  playAlbumCollection,
  playPlaylistCollection,
  removePlaylistSong,
} from '@/components/market/collections';
import { CreatorStudio } from '@/components/market/creator';
import { Discover } from '@/components/market/discover';
import { Filters, useMarketFilters } from '@/components/market/filters';
import { resolveCreatorLabel, useCreatorSlug } from '@/components/market/groups';
import { Pulse } from '@/components/market/pulse';
import { ShareModal } from '@/components/share/modal';
import { TracklistModal } from '@/components/songs/tracklist';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/confirm';
import { Deck, type DeckStage } from '@/components/ui/deck';
import { Glitch } from '@/components/ui/glitch';
import { useSelectedUserAddress } from '@/hooks/use-address';
import type { Playlist, Song } from '@/lib/schema';
import { store, useStore } from '@/lib/store';

export interface Props {
  className?: string;
  onEditSong?: (song: Song) => void;
}

type StageId = 'pulse' | 'discovery' | 'collections';

const STAGE_NAV: ReadonlyArray<{ id: StageId; num: string; label: string; aria: string; Icon: typeof Activity }> = [
  { id: 'pulse', num: '01', label: 'PULSE', aria: '01 Pulse', Icon: Activity },
  { id: 'discovery', num: '02', label: 'DISCOVERY', aria: '02 Discovery', Icon: Compass },
  { id: 'collections', num: '03', label: 'COLLECTIONS', aria: '03 Collections', Icon: Disc3 },
];

export const Market: React.FC<Props> = ({ className = '', onEditSong }) => {
  const { readAddress } = useSelectedUserAddress();
  const queryClient = useQueryClient();
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);
  const activePlaylistId = useStore((s) => s.activePlaylistId);

  const filters = useMarketFilters();
  const [selectedCreator, setSelectedCreator] = useCreatorSlug();
  const [activeStage, setActiveStage] = useState<StageId>('pulse');
  const [expandedPlaylistId, setExpandedPlaylistId] = useState<string | null>(null);
  const [deletePlaylistTarget, setDeletePlaylistTarget] = useState<Playlist | null>(null);

  const m = useMarketCatalog(filters, selectedCreator, setSelectedCreator, readAddress);
  const hasActiveFilters = Boolean(selectedCreator || filters.hasFilterPills || filters.order === 'oldest');
  const isCreatorStudioView = Boolean(selectedCreator);
  const isMatrixView = !isCreatorStudioView && !filters.hasFilterPills && filters.order === 'latest';

  const clearAllFilters = useCallback(() => {
    setSelectedCreator(null);
    filters.clear();
  }, [setSelectedCreator, filters.clear]);

  const guideView = { creatorOpen: filters.creatorOpen, genreOpen: filters.genreOpen };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;
  useGuideOwner({
    id: 'market',
    scope: 'market',
    handles: (step) => step.owner === 'market' || step.id === 'K5',
    prepare: ({ step, bind }) => {
      const displayed = resolvePlayable(isCreatorStudioView ? m.creator.groupedCreatorSongs : m.groupedDisplayed, m.selected);
      const songId = ['M4', 'M5', 'K5'].includes(step.id) ? bind('song', displayed[0]?.id) : undefined;
      const view = prepareViews(
        guideView,
        () => guideViewRef.current,
        { creatorOpen: filters.setCreatorOpen, genreOpen: filters.setGenreOpen },
        { creatorOpen: step.id === 'M2', genreOpen: step.id === 'M3' },
      );
      if (['M4', 'M5', 'K5'].includes(step.id) && !displayed.some((song) => song.id === songId)) {
        return { ...view, target: 'market.empty', description: m.isPending ? 'Tracks are loading.' : 'Change or clear your filters to find a track.' };
      }
      return { ...view, entity: songId, focus: ['M2', 'M3'].includes(step.id) ? 'input' : undefined };
    },
  });

  const expandedPlaylist = expandedPlaylistId ? (m.publicPlaylists.find((p) => p.id === expandedPlaylistId) ?? null) : null;
  const expandedPlaylistSongs = useMemo(
    () => (expandedPlaylist ? (expandedPlaylist.song_ids || []).map((id) => m.songsById.get(id)).filter((s): s is Song => Boolean(s)) : []),
    [expandedPlaylist, m.songsById],
  );
  const isExpandedOwner = Boolean(readAddress && expandedPlaylist?.creator && expandedPlaylist.creator.toLowerCase() === readAddress.toLowerCase());

  const stages = useMemo<readonly DeckStage<StageId>[]>(() => [
    {
      id: 'pulse',
      label: 'Pulse: New and Popular Tracks',
      className: 'stage-pulse',
      content: (
        <Pulse
          newSongs={m.newPlayable}
          popularSongs={m.popularPlayable}
          recentWindowCount={m.recentWindowCount}
          onPlaySong={m.playSong}
          onPlayAll={m.playCollection}
          onSelectCreator={m.creator.toggleCreatorAddress}
          onSelectGenre={filters.toggleGenre}
          onShare={m.shareSong}
          onEditSong={onEditSong}
          onNextStage={() => setActiveStage('discovery')}
        />
      ),
    },
    {
      id: 'discovery',
      label: 'Discovery: Genres and Creators',
      className: 'stage-discovery',
      content: (
        <Discover
          songs={m.popularPlayable}
          creatorGroups={m.creator.creatorGroups}
          readAddress={readAddress}
          isFollowing={m.isFollowing}
          onToggleFollow={m.toggleFollow}
          onPlayCollection={m.playCollection}
          onSelectGenre={filters.toggleGenre}
          onSelectCreator={setSelectedCreator}
          onNextStage={() => setActiveStage('collections')}
        />
      ),
    },
    {
      id: 'collections',
      label: 'Collections: Albums and Playlists',
      className: 'stage-collections',
      content: (
        <Collections
          albums={m.publicAlbums}
          playlists={m.publicPlaylists}
          publicSongs={m.publicSongs}
          songsById={m.songsById}
          creatorGroups={m.creator.creatorGroups}
          readAddress={readAddress}
          expandedPlaylistId={expandedPlaylistId}
          onOpenAlbum={filters.setSelectedAlbumId}
          onPlayAlbum={(album) => void playAlbumCollection(album, m.publicSongs)}
          onOpenPlaylist={setExpandedPlaylistId}
          onPlayPlaylist={(pl) => playPlaylistCollection(pl, m.songsById)}
          onDeletePlaylist={setDeletePlaylistTarget}
        />
      ),
    },
  ], [
    m.newPlayable,
    m.popularPlayable,
    m.recentWindowCount,
    m.playSong,
    m.playCollection,
    m.creator.toggleCreatorAddress,
    m.creator.creatorGroups,
    m.shareSong,
    m.isFollowing,
    m.toggleFollow,
    m.publicAlbums,
    m.publicPlaylists,
    m.publicSongs,
    m.songsById,
    filters.toggleGenre,
    filters.setSelectedAlbumId,
    readAddress,
    expandedPlaylistId,
    setSelectedCreator,
    onEditSong,
  ]);

  if (isCreatorStudioView && selectedCreator) {
    return (
      <CreatorStudio
        className={className}
        selectedCreator={selectedCreator}
        group={m.creator.selectedGroup}
        directProfile={m.creator.directProfile}
        groupedSongs={m.creator.groupedCreatorSongs}
        selected={m.selected}
        readAddress={readAddress}
        isPending={m.isPending}
        shareData={m.shareData}
        onCloseShare={m.closeShare}
        onBack={() => setSelectedCreator(null)}
        onPlaySong={m.playSong}
        onPlayCollection={m.playCollection}
        onSelectVersion={m.selectVersion}
        onSelectGenre={filters.toggleGenre}
        onShare={m.shareSong}
        onEditSong={onEditSong}
      />
    );
  }

  return (
    <div className={`market-container ${className}`}>
      <div className="market-header">
        <div className="market-header-left">
          <Glitch text="AUDIO_MARKET" className="market-title-text" />
          <div className="market-subtitle">
            {m.totalPublicCount} TRACKS
            {hasActiveFilters && <span className="market-subtitle-filter">• {m.displayedSongs.length} SHOWN</span>}
          </div>
        </div>
        {isMatrixView && (
          <nav className="market-stage-nav" aria-label="Market stages">
            {STAGE_NAV.map(({ id, num, label, aria, Icon }) => (
              <button key={id} type="button" className={`market-stage-pill ${activeStage === id ? 'active' : ''}`} onClick={() => setActiveStage(id)} aria-label={aria}>
                <span className="market-stage-num">{num}</span>
                <Icon size={11} className="market-stage-icon" />
                <span className="market-stage-label">{label}</span>
              </button>
            ))}
          </nav>
        )}
      </div>

      <Filters
        filters={filters}
        likedCount={m.likedCount}
        followingCount={m.followingCount}
        selectedCreator={selectedCreator}
        selectedCreatorLabel={m.creator.selectedLabel}
        onSelectCreator={setSelectedCreator}
        creatorGroups={m.creator.creatorGroups}
        uniqueGenres={m.uniqueGenres}
        selectedAlbum={m.selectedAlbum}
        hasActiveFilters={hasActiveFilters}
        onClearAll={clearAllFilters}
      />

      {isMatrixView ? (
        m.publicSongs.length === 0 ? (
          <div className="market-snap-deck panel">
            <div className="market-empty">
              {m.error ? (
                <div className="alert alert-error market-error-alert" role="alert">
                  <AlertCircle size={14} className="market-alert-icon" aria-hidden="true" />
                  <span>{m.error.message || 'Could not load Market tracks.'}</span>
                  <Button variant="ghost" size="xs" onClick={m.retry}>RETRY</Button>
                </div>
              ) : (
                <span className="market-empty-title">{m.isPending ? 'LOADING' : 'EMPTY'}</span>
              )}
            </div>
          </div>
        ) : (
          <Deck active={activeStage} stages={stages} onChange={setActiveStage} className="market-snap-deck panel" stageClassName="market-snap-stage" ariaLabel="Market stages" />
        )
      ) : (
        <Catalog
          songs={m.displayedSongs}
          groupedSongs={m.groupedDisplayed}
          albumsMap={m.albumsMap}
          selected={m.selected}
          selectedGenres={filters.selectedGenres}
          error={m.error}
          isPending={m.isPending}
          hasActiveFilters={hasActiveFilters}
          hasMore={m.hasMore}
          filterResetKey={filters.filterResetKey}
          onRetry={m.retry}
          onClearFilters={clearAllFilters}
          onLoadMore={m.loadMore}
          onPlaySong={m.playSong}
          onSelectVersion={m.selectVersion}
          onSelectGenre={filters.toggleGenre}
          onSelectCreator={m.creator.toggleCreatorAddress}
          onShare={m.shareSong}
          onEditSong={onEditSong}
        />
      )}

      <ShareModal isOpen={Boolean(m.shareData)} onClose={m.closeShare} data={m.shareData} />

      <TracklistModal
        open={Boolean(expandedPlaylist)}
        title={expandedPlaylist?.title || 'PLAYLIST'}
        subtitle={expandedPlaylist ? `${resolveCreatorLabel(m.creator.creatorGroups, expandedPlaylist.creator)} • ${expandedPlaylistSongs.length} ${expandedPlaylistSongs.length === 1 ? 'track' : 'tracks'}` : undefined}
        cover={expandedPlaylist?.cover?.trim() || expandedPlaylistSongs[0]?.image || '/branding/mark.svg'}
        songs={expandedPlaylistSongs}
        activeSongId={expandedPlaylist && activePlaylistId === expandedPlaylist.id ? activeSongId : null}
        isPlaying={Boolean(expandedPlaylist && isPlaying && activePlaylistId === expandedPlaylist.id)}
        onPlaySong={(song) => expandedPlaylist && void store.playSong(song, expandedPlaylistSongs, expandedPlaylist.id, `playlist:${expandedPlaylist.id}`)}
        onPlayAll={() => expandedPlaylist && playPlaylistCollection(expandedPlaylist, m.songsById)}
        onRemoveSong={isExpandedOwner && expandedPlaylist ? (song) => void removePlaylistSong(expandedPlaylist, song, readAddress, queryClient) : undefined}
        onDelete={isExpandedOwner && expandedPlaylist ? () => { setExpandedPlaylistId(null); setDeletePlaylistTarget(expandedPlaylist); } : undefined}
        onClose={() => setExpandedPlaylistId(null)}
      />

      <Confirm
        isOpen={Boolean(deletePlaylistTarget)}
        onClose={() => setDeletePlaylistTarget(null)}
        onConfirm={async () => {
          if (!deletePlaylistTarget) return;
          if (await deletePlaylistEntry(deletePlaylistTarget, readAddress, queryClient)) {
            if (expandedPlaylistId === deletePlaylistTarget.id) setExpandedPlaylistId(null);
            setDeletePlaylistTarget(null);
          }
        }}
        title="DELETE PLAYLIST"
        description={<>Delete playlist <strong>{deletePlaylistTarget?.title}</strong>? This cannot be undone.</>}
        confirmLabel="DELETE"
        busyLabel="DELETING…"
        cancelLabel="CANCEL"
        variant="danger"
      />
    </div>
  );
};
