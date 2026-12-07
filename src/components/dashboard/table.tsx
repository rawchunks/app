import React, { useEffect, useRef, useState } from 'react';
import { resolveSongAlbumSummary } from '@/hooks/use-albums';
import type { LiveSongLicenseMetrics } from '@/hooks/use-license';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { useMobile } from '@/hooks/use-viewport';
import type { NetworkFilter } from '@/lib/earnings';
import type { Album, Song, SongEarningsItem } from '@/lib/schema';
import { Asset } from '@/components/songs/asset';
import { Pager } from '@/components/ui/pager';

export interface CatalogTableProps {
  songs: Song[];
  songMetrics: Record<string, SongEarningsItem>;
  liveLicenseSales: Record<string, LiveSongLicenseMetrics>;
  publishedVersionNumberById: Map<string, number>;
  albums: Album[];
  albumsMap: Map<string, Album>;
  creatorHandle: string | null;
  networkFilter: NetworkFilter;
  resetKey: string;
  activeSongId: string | null;
  isPlaying: boolean;
  onPlayToggle: (song: Song) => void;
  onAddToAlbum: (song: Song) => void;
  onDirectVideo: (song: Song) => void;
  onCheckOriginality?: (song: Song) => void;
  onDownload: (song: Song) => void;
  onDelete: (id: string) => void;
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
  resetKey,
  activeSongId,
  isPlaying,
  onPlayToggle,
  onAddToAlbum,
  onDirectVideo,
  onCheckOriginality,
  onDownload,
  onDelete,
  onShare,
}) => {
  const isMobile = useMobile(768);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);

  const pageSize = useCapacity(bodyRef, {
    itemHeight: isMobile ? 64 : 58,
    gap: 0,
    min: 1,
    orientation: 'vertical',
  });

  const pager = usePager(songs, pageSize, resetKey);

  useEffect(() => {
    setMenuOpenId(null);
  }, [pager.page, resetKey]);

  return (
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

      <div ref={bodyRef} className="earn-list-body" role="rowgroup">
        {pager.items.map((song) => {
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
              isPlayingThis={isPlayingThis}
              isMenuOpen={menuOpenId === song.id}
              onToggleMenu={() => setMenuOpenId((prev) => (prev === song.id ? null : song.id))}
              onPlayToggle={() => onPlayToggle(song)}
              onAddToAlbum={(s) => {
                setMenuOpenId(null);
                onAddToAlbum(s);
              }}
              onDirectVideo={(s) => {
                setMenuOpenId(null);
                onDirectVideo(s);
              }}
              onCheckOriginality={
                onCheckOriginality
                  ? (s) => {
                      setMenuOpenId(null);
                      onCheckOriginality(s);
                    }
                  : undefined
              }
              onDownload={(s) => {
                setMenuOpenId(null);
                onDownload(s);
              }}
              onDelete={(id) => {
                setMenuOpenId(null);
                onDelete(id);
              }}
              onShare={(s) => {
                setMenuOpenId(null);
                onShare(s, albumCover);
              }}
            />
          );
        })}
      </div>

      <Pager
        page={pager.page}
        totalPages={pager.totalPages}
        onPageChange={pager.setPage}
        label="releases"
        className="earn-feed-pager"
      />
    </div>
  );
};
