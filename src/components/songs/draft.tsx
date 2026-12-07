import React from 'react';
import { ChevronRight, Pause, Play } from 'lucide-react';
import { Cover } from './cover';
import { duration as formatDuration } from '@/lib/format';
import type { Song } from '@/lib/schema';

export interface DraftProps {
  song: Song;
  versions: Song[];
  albumTitle: string | null;
  albumCover: string | null;
  trackIndex?: number | null;
  isSelected?: boolean;
  isPublished?: boolean;
  onSelectRow?: (song: Song) => void;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  onSelectVersion: (version: Song) => void;
  onAddToAlbum?: (song: Song) => void;
  onEditDetails?: (song: Song) => void;
  onEditInStudio?: (song: Song) => void;
  onDirectVideo?: (song: Song) => void;
  onDownload?: (song: Song) => void;
  onShare?: (song: Song) => void;
  onDelete?: (id: string) => void;
  onPublishClick?: (song: Song) => void;
  onCheckOriginality?: (song: Song) => void;
  publicPending?: boolean;
  isRemixLicensed?: boolean;
  creatorHandle?: string | null;
}

export const Draft: React.FC<DraftProps> = ({
  song,
  versions,
  albumCover,
  trackIndex = null,
  isSelected = false,
  isPublished = false,
  onSelectRow,
  isPlayingThis,
  onPlayToggle,
  isRemixLicensed = false,
}) => {
  const isRemix = Boolean(isRemixLicensed || song.is_remix || song.source);

  return (
    <div
      className={`finder-col-item ${isSelected ? 'selected' : ''} ${isPlayingThis ? 'playing' : ''}`}
      onClick={() => onSelectRow?.(song)}
      role="button"
      tabIndex={0}
      aria-current={isSelected ? 'true' : undefined}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectRow?.(song);
        }
      }}
    >
      {trackIndex !== null && (
        <span className="finder-col-track-num">{String(trackIndex).padStart(2, '0')}</span>
      )}

      <button
        type="button"
        className={`finder-col-thumb-btn ${isPlayingThis ? 'active' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onPlayToggle();
        }}
        aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
      >
        <Cover
          image={song.image}
          albumCover={albumCover}
          alt={song.title}
          className="finder-col-thumb"
        />
        <span className="finder-col-thumb-play" aria-hidden="true">
          {isPlayingThis ? <Pause size={11} /> : <Play size={11} />}
        </span>
      </button>

      <div className="finder-col-row-main">
        <span className="finder-col-title" title={song.title}>
          {song.title}
        </span>
        <span className="finder-col-sub">{formatDuration(song.duration)}</span>
      </div>

      {isPublished && <span className="finder-col-live-pill">LIVE</span>}

      {!isPublished && isRemix && (
        <span className="finder-col-remix-pill">{isRemixLicensed ? 'LIC' : 'RMX'}</span>
      )}

      {versions.length > 1 && (
        <span className="finder-col-versions-pill" title={`${versions.length} versions`}>
          v{versions.length}
        </span>
      )}

      <ChevronRight size={12} className="finder-col-chevron" />
    </div>
  );
};
