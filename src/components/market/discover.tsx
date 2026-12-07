import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Headphones,
  Music,
  Pause,
  Play,
  User,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { Pager } from '@/components/ui/pager';
import { Tabs } from '@/components/ui/tabs';
import { Tooltip } from '@/components/ui/tooltip';
import { useGenreCovers } from '@/hooks/use-genres';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { useMobile } from '@/hooks/use-viewport';
import { getGenreCoverImage, normalizeGenreSlug, normalizeTags } from '@/lib/songs/meta';
import { useStore } from '@/lib/store';
import type { Song } from '@/lib/schema';
import { creatorSlug, type CreatorGroup } from './groups';

export interface DiscoverProps {
  songs: readonly Song[];
  creatorGroups: readonly CreatorGroup[];
  readAddress?: string | null;
  isFollowing: (address: string) => boolean;
  onToggleFollow: (address: string, e: React.MouseEvent) => void;
  onPlayCollection: (songs: Song[], contextId: string) => void;
  onSelectGenre: (genre: string) => void;
  onSelectCreator: (slug: string) => void;
  onNextStage: () => void;
}

type DiscoveryTab = 'genres' | 'creators';

const GENRES_PER_PAGE = 6;
const DESKTOP_CREATORS_PER_PAGE = 6;

export const Discover: React.FC<DiscoverProps> = ({
  songs,
  creatorGroups,
  readAddress,
  isFollowing,
  onToggleFollow,
  onPlayCollection,
  onSelectGenre,
  onSelectCreator,
  onNextStage,
}) => {
  const [mobileTab, setMobileTab] = useState<DiscoveryTab>('genres');
  const creatorsGridRef = useRef<HTMLDivElement>(null);
  const isMobile = useMobile();

  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);

  const genreItems = useMemo(() => {
    const map = new Map<string, { label: string; songs: Song[] }>();
    for (const song of songs) {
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
  }, [songs]);

  const creatorItems = useMemo(() => {
    return creatorGroups
      .map((group) => {
        const groupSongs = songs.filter(
          (s) => s.creator && group.addresses.has(s.creator.toLowerCase()),
        );
        const totalPlays = groupSongs.reduce((sum, s) => sum + (s.plays ?? 0), 0);
        return { group, songs: groupSongs, totalPlays };
      })
      .filter((item) => item.songs.length > 0)
      .sort((a, b) => b.totalPlays - a.totalPlays || b.songs.length - a.songs.length);
  }, [creatorGroups, songs]);

  const genreLabels = useMemo(() => genreItems.map((g) => g.label), [genreItems]);
  const { data: genreCovers } = useGenreCovers(genreLabels);

  const mobileCreatorsCapacity = useCapacity(creatorsGridRef, {
    orientation: 'vertical',
    itemHeight: 56,
    gap: 8,
    min: 3,
    max: 6,
  });

  const genrePager = usePager(genreItems, GENRES_PER_PAGE);
  const creatorPager = usePager(
    creatorItems,
    isMobile ? mobileCreatorsCapacity : DESKTOP_CREATORS_PER_PAGE,
  );

  return (
    <>
      <Tabs
        value={mobileTab}
        onChange={setMobileTab}
        ariaLabel="Discovery view"
        className="market-pulse-mobile-tabs market-stage-mobile-tabs"
        tabClassName="market-pulse-mobile-tab"
        items={[
          {
            id: 'genres',
            label: 'GENRES',
            icon: <Music size={12} />,
            badge: <span className="market-quick-count">{genreItems.length}</span>,
          },
          {
            id: 'creators',
            label: 'CREATORS',
            icon: <Users size={12} />,
            badge: <span className="market-quick-count">{creatorItems.length}</span>,
          },
        ]}
      />

      <div className="market-discovery-stack">
        {/* Top Half: GENRES Wide Sonic Banners */}
        <div
          className={`market-discovery-block ${mobileTab === 'genres' ? 'is-mobile-active' : ''}`}
        >
          <div className="market-pulse-col-header">
            <div className="market-pulse-col-title-wrap">
              <Music size={14} className="market-shelf-icon" />
              <h2 className="market-shelf-title">GENRES</h2>
              <span className="market-block-count">{genreItems.length}</span>
            </div>
            <div className="market-pulse-col-actions">
              <Pager
                page={genrePager.page}
                totalPages={genrePager.totalPages}
                onPageChange={genrePager.setPage}
                label="genres"
              />
            </div>
          </div>

          <div className="market-genre-banners-grid">
            {genrePager.items.map((genreFold) => {
              const slug = normalizeGenreSlug(genreFold.label);
              const dynamicCover = slug ? genreCovers?.[slug]?.imageUrl : null;
              const pairedGenreCover =
                getGenreCoverImage(genreFold.label) || dynamicCover;
              const fallbackCover = genreFold.songs[0]?.image || '/branding/mark.svg';
              const cover = pairedGenreCover || fallbackCover;
              const genreCtx = `genre:${genreFold.key}`;
              const isPlayingGenre = isPlaying && activeContextId === genreCtx;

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
                      onClick={() => onSelectGenre(genreFold.label)}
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
                      onClick={() => onPlayCollection(genreFold.songs, genreCtx)}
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
        <div
          className={`market-discovery-block ${mobileTab === 'creators' ? 'is-mobile-active' : ''}`}
        >
          <div className="market-pulse-col-header">
            <div className="market-pulse-col-title-wrap">
              <User size={14} className="market-shelf-icon" />
              <h2 className="market-shelf-title">CREATORS</h2>
              <span className="market-block-count">{creatorItems.length}</span>
            </div>
            <div className="market-pulse-col-actions">
              <Pager
                page={creatorPager.page}
                totalPages={creatorPager.totalPages}
                onPageChange={creatorPager.setPage}
                label="creators"
              />
            </div>
          </div>

          <div ref={creatorsGridRef} className="market-creators-medallion-grid">
            {creatorPager.items.map(({ group, songs: creatorSongs, totalPlays }) => {
              const cover = group.avatar || '/branding/mark.svg';
              const creatorCtx = `creator:${group.key}`;
              const isPlayingCreator = isPlaying && activeContextId === creatorCtx;
              const slug = creatorSlug(group);
              const followed =
                isFollowing(group.key) ||
                Array.from(group.addresses).some((a) => isFollowing(a));
              const isSelf = Boolean(
                readAddress && group.addresses.has(readAddress.toLowerCase()),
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
                      onClick={() => onPlayCollection(creatorSongs, creatorCtx)}
                      aria-label={`Play ${group.label}`}
                    >
                      {isPlayingCreator ? <Pause size={12} /> : <Play size={12} />}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="market-creator-card-info market-card-primary-hit"
                    onClick={() => onSelectCreator(slug)}
                    aria-label={`Open ${group.label} studio`}
                  >
                    <span className="market-creator-card-name">{group.label}</span>
                    <div className="market-creator-card-stats">
                      <span className="market-creator-stat-pill">
                        <Music size={10} />
                        <span>{creatorSongs.length}</span>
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
                    <Tooltip
                      title={followed ? `Following ${group.label}` : `Follow ${group.label}`}
                    >
                      <button
                        type="button"
                        className={`market-creator-follow-pill ${followed ? 'is-following' : ''}`}
                        onClick={(e) => onToggleFollow(group.key, e)}
                        aria-label={
                          followed ? `Unfollow ${group.label}` : `Follow ${group.label}`
                        }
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
        onClick={onNextStage}
      >
        <span>03 // COLLECTIONS — ALBUMS &amp; PLAYLISTS</span>
        <ChevronDown size={13} />
      </button>
    </>
  );
};
