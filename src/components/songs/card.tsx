import React from 'react';
import { Disc3, Headphones, Tag } from 'lucide-react';
import { useCardGuide } from '@/components/guide/owners';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { CoverArt } from './cover';
import { CreatorSlot } from './creator';
import { Licenses } from './licenses';
import { LikeButton } from './like';
import { PlaylistAdder } from './playlist';
import { useProfile } from '@/hooks/use-profile';
import { navigateToSong } from '@/lib/routes';
import { normalizeTags } from '@/lib/songs/meta';
import type { Song } from '@/lib/schema';

export interface CardProps {
  song: Song;
  versions: Song[];
  albumTitle: string | null;
  albumCover: string | null;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  onSelectVersion: (version: Song) => void;
  selectedGenres?: string[];
  onSelectGenre?: (genre: string) => void;
  onSelectCreator?: (creator: string) => void;
  onShare?: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const Card: React.FC<CardProps> = ({
  song,
  versions,
  albumTitle,
  albumCover,
  isPlayingThis,
  onPlayToggle,
  onSelectVersion,
  selectedGenres,
  onSelectGenre,
  onSelectCreator,
  onShare,
  onEditSong,
}) => {
  const { nickname: creatorNickname } = useProfile(song.creator);

  useCardGuide(song.id, versions.length, 'market');

  const tags = normalizeTags(song.tags);
  const maxVisibleTags = albumTitle ? 1 : 2;
  const visibleTags = tags.slice(0, maxVisibleTags);
  const overflowCount = Math.max(0, tags.length - maxVisibleTags);
  const isRemix = Boolean(song.is_remix || song.source);

  return (
    <div
      data-guide-entity={song.id}
      className={`market-card ${isPlayingThis ? 'playing' : ''}`}
    >
      <CoverArt
        image={song.image}
        albumCover={albumCover}
        title={song.title}
        isPlayingThis={isPlayingThis}
        onPlayToggle={onPlayToggle}
        versions={versions}
        selectedId={song.id}
        onSelectVersion={onSelectVersion}
        network={song.network}
        txHash={song.tx_hash}
        txUrl={song.tx_url}
        duration={song.duration}
        plays={song.plays}
        topRightActions={
          <div className="market-card-social-actions" onClick={(e) => e.stopPropagation()}>
            <LikeButton songId={song.id} likesCount={song.likes} showCount />
            <PlaylistAdder song={song} onShare={onShare} />
          </div>
        }
      />

      <div className="market-card-body">
        <div className="market-card-identity">
          <Tooltip title={song.title} description="Open track page" className="profile-card-title-tooltip">
            <button
              type="button"
              className="market-card-row-title song-title-link"
              aria-label={`Open ${song.title}`}
              onClick={(e) => {
                e.stopPropagation();
                navigateToSong(creatorNickname?.trim() || song.creator, song.title, song.id);
              }}
            >
              {song.title}
            </button>
          </Tooltip>

          <CreatorSlot
            address={song.creator}
            network={song.network}
            onSelectCreator={onSelectCreator}
          />
        </div>

        <div className={`market-card-row-tags ${tags.length === 0 && !albumTitle ? 'empty' : ''}`}>
          {albumTitle && (
            <Tooltip title={`Album: ${albumTitle}`}>
              <Badge variant="secondary" className="card-album-tag">
                <Disc3 size={11} />
                <span>{albumTitle}</span>
              </Badge>
            </Tooltip>
          )}
          {visibleTags.length > 0 ? (
            <>
              {visibleTags.map((t) => (
                <Tooltip key={t} title="Filter by Genre / Style" description={t}>
                  <Badge
                    variant={
                      selectedGenres?.some((g) => g.toLowerCase() === t.toLowerCase())
                        ? 'primary'
                        : 'muted'
                    }
                    onClick={onSelectGenre ? () => onSelectGenre(t) : undefined}
                    clickable={Boolean(onSelectGenre)}
                  >
                    {t}
                  </Badge>
                </Tooltip>
              ))}
              {overflowCount > 0 && (
                <Tooltip title="All Genres & Styles" description={tags.join(' • ')}>
                  <Badge variant="muted" className="card-tag-overflow">
                    +{overflowCount}
                  </Badge>
                </Tooltip>
              )}
            </>
          ) : !albumTitle ? (
            <span aria-hidden="true">&nbsp;</span>
          ) : null}
        </div>

        <div className={`market-pricing-box ${isRemix ? 'is-single' : ''}`}>
          <div className="market-price-item">
            <Tooltip title="Stream">
              <span className="market-price-label" aria-label="Stream">
                <Headphones size={12} />
              </span>
            </Tooltip>
            <span className="market-price-val market-price-val-stream">
              {song.stream_price != null ? (
                <>
                  ${song.stream_price.toFixed(2)}
                  <span className="market-price-unit">/m</span>
                </>
              ) : (
                '—'
              )}
            </span>
          </div>
          {!isRemix && (
            <div className="market-price-item">
              <Tooltip title="License">
                <span className="market-price-label" aria-label="License">
                  <Tag size={12} />
                </span>
              </Tooltip>
              <span className="market-price-val market-price-val-license">
                {song.license_price != null ? `$${song.license_price.toFixed(2)}` : '—'}
              </span>
            </div>
          )}
        </div>

        <div className="market-card-actions" data-guide="market-card-license">
          <Licenses key={song.id} song={song} onEditSong={onEditSong} placement="market" compact={false} />
        </div>
      </div>
    </div>
  );
};
