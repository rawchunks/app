import React from 'react';
import { Headphones, Pause, Play, User } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { Cover } from './cover';
import { Licenses } from './licenses';
import { LikeButton } from './like';
import { PlaylistAdder } from './playlist';
import { address as formatAddress, duration as formatDuration } from '@/lib/format';
import { normalizeTags } from '@/lib/songs/meta';
import { useProfile } from '@/hooks/use-profile';
import { navigateToCreator, navigateToSong } from '@/lib/routes';
import type { Song } from '@/lib/schema';

export interface RowProps {
  song: Song;
  index?: number;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  onSelectCreator?: (creator: string) => void;
  onSelectGenre?: (genre: string) => void;
  onShare?: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const Row: React.FC<RowProps> = ({
  song,
  index,
  isPlayingThis,
  onPlayToggle,
  onSelectCreator,
  onSelectGenre,
  onShare,
  onEditSong,
}) => {
  const { nickname, avatar } = useProfile(song.creator);

  const displayCreator = nickname?.trim() || formatAddress(song.creator, '—');
  const tags = normalizeTags(song.tags);
  const primaryGenre = tags[0] || song.genres?.[0] || null;

  const handleCreatorClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!song.creator) return;
    if (onSelectCreator) {
      onSelectCreator(song.creator);
    } else {
      navigateToCreator(song.creator);
    }
  };

  return (
    <div
      className={`market-song-row ${isPlayingThis ? 'is-playing' : ''}`}
      data-guide-entity={song.id}
      onClick={onPlayToggle}
    >
      <button
        type="button"
        className="market-row-media"
        data-guide="card.stream"
        onClick={(e) => {
          e.stopPropagation();
          onPlayToggle();
        }}
        aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
      >
        <Cover
          image={song.image}
          alt={song.title}
          className="market-row-cover"
          renderFallback={() => (
            <div className="market-row-cover market-row-cover-fallback">
              <img src="/branding/mark.svg" alt="" className="market-row-fallback-mark" />
            </div>
          )}
        />
        <span className="market-row-play-badge">
          {isPlayingThis ? <Pause size={13} /> : <Play size={13} className="market-play-icon-offset" />}
        </span>
        {typeof index === 'number' && !isPlayingThis && (
          <span className="market-row-index">{String(index + 1).padStart(2, '0')}</span>
        )}
      </button>

      <div className="market-row-info">
        <div className="market-row-title-line">
          <Tooltip title={song.title} description="Open track page">
            <button
              type="button"
              className="market-row-title song-title-link"
              onClick={(e) => {
                e.stopPropagation();
                navigateToSong(nickname?.trim() || song.creator, song.title, song.id);
              }}
            >
              {song.title}
            </button>
          </Tooltip>
          {typeof song.plays === 'number' && song.plays > 0 && (
            <Tooltip title={`${song.plays} streams`}>
              <span className="market-row-plays">
                <Headphones size={10} />
                <span>{song.plays >= 1000 ? `${(song.plays / 1000).toFixed(1)}k` : song.plays}</span>
              </span>
            </Tooltip>
          )}
        </div>
        <div className="market-row-subline">
          <Tooltip title={displayCreator} description="Open creator studio">
            <button
              type="button"
              className="market-row-creator-btn"
              onClick={handleCreatorClick}
              aria-label={`Open ${displayCreator}`}
            >
              {avatar ? (
                <img src={avatar} alt="" className="market-row-creator-avatar" />
              ) : (
                <User size={10} className="market-row-creator-icon" />
              )}
              <span>{displayCreator}</span>
            </button>
          </Tooltip>

          {primaryGenre && (
            <button
              type="button"
              className="market-row-genre-pill"
              onClick={(e) => {
                e.stopPropagation();
                onSelectGenre?.(primaryGenre);
              }}
              aria-label={`Filter by ${primaryGenre}`}
            >
              {primaryGenre}
            </button>
          )}
        </div>
      </div>

      <div className="market-row-actions" onClick={(e) => e.stopPropagation()}>
        {song.duration && song.duration > 0 ? (
          <span className="market-row-duration">{formatDuration(song.duration)}</span>
        ) : null}

        <div className="market-row-license-slot">
          <Licenses key={song.id} song={song} onEditSong={onEditSong} placement="market" compact />
        </div>

        <LikeButton songId={song.id} likesCount={song.likes} showCount />
        <PlaylistAdder song={song} onShare={onShare} />
      </div>
    </div>
  );
};
