import React, { useEffect, useMemo, useState } from 'react';
import { resolveSongAlbumSummary } from '@/hooks/use-albums';
import type { LiveSongLicenseMetrics } from '@/hooks/use-license';
import { useSelect } from '@/hooks/use-select';
import { useMobile } from '@/hooks/use-viewport';
import type { NetworkFilter } from '@/lib/earnings';
import type { Album, Song, SongEarningsItem } from '@/lib/schema';
import { Asset } from '@/components/songs/asset';
import { BatchBar } from '@/components/songs/batch';
import { Pages, type PagesRange } from '@/components/ui/pages';

export interface CatalogTableProps {
  songs: Song[];
  songMetrics: Record<string, SongEarningsItem>;
  liveLicenseSales: Record<string, LiveSongLicenseMetrics>;
  publishedVersionNumberById: Map<string, number>;
  albums: Album[];
  albumsMap: Map<string, Album>;
  creatorHandle: string | null;
  networkFilter: NetworkFilter;
  accountKey: string;
  resetKey: string;
  selectedSongId: string | null;
  onSelectSong: (songId: string) => void;
  activeSongId: string | null;
  isPlaying: boolean;
  batchBusy?: boolean;
  onPlayToggle: (song: Song) => void;
  onAddToAlbum: (song: Song) => void;
  onBatchAddToAlbum: (songs: Song[]) => void;
  onDirectVideo: (song: Song) => void;
  onCheckOriginality?: (song: Song) => void;
  onDownload: (song: Song) => void;
  onDelete: (id: string) => void;
  onBatchDelete: (ids: string[]) => void;
  onShare: (song: Song, albumCover: string | null) => void;
}

export const CatalogTable: React.FC<CatalogTableProps> = ({
  songs,
  songMetrics,
  liveLicenseSales,
  publishedVersionNumberById,
  albums,
  albumsMap,
  creatorHandle,
  networkFilter,
  accountKey,
  resetKey,
  selectedSongId,
  onSelectSong,
  activeSongId,
  isPlaying,
  batchBusy = false,
  onPlayToggle,
  onAddToAlbum,
  onBatchAddToAlbum,
  onDirectVideo,
  onCheckOriginality,
  onDownload,
  onDelete,
  onBatchDelete,
  onShare,
}) => {
  const isMobile = useMobile(768);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [visibleRange, setVisibleRange] = useState<PagesRange>({
    page: 0,
    totalPages: 1,
    perPage: 1,
    startIndex: 0,
    endIndex: 0,
  });

  useEffect(() => {
    setMenuOpenId(null);
  }, [resetKey]);

  const selectedIndex = useMemo(() => {
    if (!selectedSongId) return -1;
    return songs.findIndex((s) => s.id === selectedSongId);
  }, [songs, selectedSongId]);

  const visibleIds = useMemo(
    () => songs.slice(visibleRange.startIndex, visibleRange.endIndex).map((s) => s.id),
    [songs, visibleRange.startIndex, visibleRange.endIndex],
  );

  const allIds = useMemo(() => songs.map((s) => s.id), [songs]);

  const selection = useSelect({
    visibleIds,
    allIds,
    resetKey: `${accountKey}:${resetKey}`,
  });

  const selectedSongs = useMemo(
    () => songs.filter((s) => selection.selectedIds.has(s.id)),
    [songs, selection.selectedIds],
  );

  return (
    <div className="earn-list-table" role="table" aria-label="Published releases ledger">
      <div
        className={`earn-list-header ${selection.active ? 'is-selecting' : ''}`.trim()}
        role="row"
      >
        {selection.active ? (
          <BatchBar
            selectedCount={selection.selectedCount}
            allVisibleSelected={selection.allVisibleSelected}
            someVisibleSelected={selection.someVisibleSelected}
            busy={batchBusy}
            onToggleVisibleAll={selection.toggleVisibleAll}
            onAddToCollection={() => onBatchAddToAlbum(selectedSongs)}
            onDelete={() => onBatchDelete(Array.from(selection.selectedIds))}
            onClear={selection.clear}
          />
        ) : (
          <>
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
          </>
        )}
      </div>

      <Pages
        items={songs}
        capacity={{
          itemHeight: isMobile ? 64 : 58,
          gap: 0,
          min: 1,
          orientation: 'vertical',
        }}
        resetKey={resetKey}
        restoreIndex={selectedIndex >= 0 ? selectedIndex : null}
        restoreKey={`${accountKey}:${resetKey}`}
        label="releases"
        pageClassName="earn-list-body"
        onPageChange={() => setMenuOpenId(null)}
        onVisibleRangeChange={setVisibleRange}
        renderItem={(song) => {
          const versionNumber = publishedVersionNumberById.get(song.id) ?? null;
          const isPlayingThis = isPlaying && activeSongId === song.id;
          const albumSummary = resolveSongAlbumSummary(song, albumsMap, albums);
          const albumCover = albumSummary.primaryAlbum?.cover || null;
          const earning = songMetrics[song.id] ?? undefined;

          return (
            <Asset
              key={song.id}
              song={song}
              creatorHandle={creatorHandle || song.creator}
              versionNumber={versionNumber}
              earning={earning}
              liveLicense={liveLicenseSales[song.id] ?? null}
              networkFilter={networkFilter}
              albumTitle={albumSummary.label}
              albumCover={albumCover}
              isSelected={selectedSongId === song.id}
              onSelectRow={() => onSelectSong(song.id)}
              selectionMode={selection.active}
              isChecked={selection.isSelected(song.id)}
              onToggleSelect={(shiftKey) => selection.toggle(song.id, shiftKey)}
              rowGestures={selection.bindRow(song.id, true)}
              isPlayingThis={isPlayingThis}
              isMenuOpen={menuOpenId === song.id}
              onToggleMenu={() => {
                onSelectSong(song.id);
                setMenuOpenId((prev) => (prev === song.id ? null : song.id));
              }}
              onPlayToggle={() => {
                onSelectSong(song.id);
                onPlayToggle(song);
              }}
              onAddToAlbum={(s) => {
                onSelectSong(s.id);
                setMenuOpenId(null);
                onAddToAlbum(s);
              }}
              onDirectVideo={(s) => {
                onSelectSong(s.id);
                setMenuOpenId(null);
                onDirectVideo(s);
              }}
              onCheckOriginality={
                onCheckOriginality
                  ? (s) => {
                      onSelectSong(s.id);
                      setMenuOpenId(null);
                      onCheckOriginality(s);
                    }
                  : undefined
              }
              onDownload={(s) => {
                onSelectSong(s.id);
                setMenuOpenId(null);
                onDownload(s);
              }}
              onDelete={(id) => {
                setMenuOpenId(null);
                onDelete(id);
              }}
              onShare={(s) => {
                onSelectSong(s.id);
                setMenuOpenId(null);
                onShare(s, albumCover);
              }}
            />
          );
        }}
      />
    </div>
  );
};
