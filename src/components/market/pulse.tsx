import React, { useState } from 'react';
import { ChevronDown, Flame, Pause, Play, Sparkles } from 'lucide-react';
import { Row } from '@/components/songs/row';
import { Pages } from '@/components/ui/pages';
import { Tabs, type TabItem } from '@/components/ui/tabs';
import { useMobile } from '@/hooks/use-viewport';
import { useStore } from '@/lib/store';
import type { Song } from '@/lib/schema';

export interface PulseProps {
  newSongs: Song[];
  popularSongs: Song[];
  recentWindowCount: number;
  onPlaySong: (song: Song, contextSongs: Song[], contextId: string) => void;
  onPlayAll: (songs: Song[], contextId: string) => void;
  onSelectCreator: (address: string) => void;
  onSelectGenre: (genre: string) => void;
  onShare: (song: Song) => void;
  onEditSong?: (song: Song) => void;
  onNextStage: () => void;
}

type PulseTab = 'new' | 'popular';

const PULSE_TABS: readonly TabItem<PulseTab>[] = [
  { id: 'new', label: 'NEW', icon: <Sparkles size={12} /> },
  { id: 'popular', label: 'POPULAR', icon: <Flame size={12} /> },
];

interface PulseColumnProps {
  title: string;
  icon: React.ReactNode;
  badge?: React.ReactNode;
  contextId: PulseTab;
  pagerLabel: string;
  emptyText: string;
  playAllName: string;
  songs: Song[];
  isMobileActive: boolean;
  isMobile: boolean;
  onPlaySong: (song: Song, contextSongs: Song[], contextId: string) => void;
  onPlayAll: (songs: Song[], contextId: string) => void;
  onSelectCreator: (address: string) => void;
  onSelectGenre: (genre: string) => void;
  onShare: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

const PulseColumn: React.FC<PulseColumnProps> = ({
  title,
  icon,
  badge,
  contextId,
  pagerLabel,
  emptyText,
  playAllName,
  songs,
  isMobileActive,
  isMobile,
  onPlaySong,
  onPlayAll,
  onSelectCreator,
  onSelectGenre,
  onShare,
  onEditSong,
}) => {
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);
  const isPlayingColumn = isPlaying && activeContextId === contextId;

  return (
    <div className={`market-pulse-column ${isMobileActive ? 'is-mobile-active' : ''}`}>
      <div className="market-pulse-col-header">
        <div className="market-pulse-col-title-wrap">
          {icon}
          <h2 className="market-shelf-title">{title}</h2>
          {badge}
        </div>

        <div className="market-pulse-col-actions">
          {songs.length > 0 && (
            <button
              type="button"
              className={`market-shelf-playall-btn ${isPlayingColumn ? 'active' : ''}`}
              onClick={() => onPlayAll(songs, contextId)}
              aria-label={
                isPlayingColumn ? `Pause ${playAllName}` : `Play all ${playAllName}`
              }
            >
              {isPlayingColumn ? <Pause size={11} /> : <Play size={11} />}
              <span>PLAY ALL</span>
            </button>
          )}
        </div>
      </div>

      <Pages
        items={songs}
        capacity={{
          orientation: 'vertical',
          itemHeight: isMobile ? 54 : 52,
          gap: 4,
          min: 3,
          max: 6,
        }}
        label={pagerLabel}
        pageClassName="market-pulse-rows-list"
        empty={<div className="market-col-empty">{emptyText}</div>}
        renderItem={(song, globalIdx) => {
          const isPlayingThis =
            isPlaying &&
            activeSongId === song.id &&
            (activeContextId ?? 'default') === contextId;
          return (
            <Row
              key={`${contextId}-${song.id}`}
              song={song}
              index={globalIdx}
              isPlayingThis={isPlayingThis}
              onPlayToggle={() => onPlaySong(song, songs, contextId)}
              onSelectCreator={onSelectCreator}
              onSelectGenre={onSelectGenre}
              onShare={onShare}
              onEditSong={onEditSong}
            />
          );
        }}
      />
    </div>
  );
};

export const Pulse: React.FC<PulseProps> = ({
  newSongs,
  popularSongs,
  recentWindowCount,
  onPlaySong,
  onPlayAll,
  onSelectCreator,
  onSelectGenre,
  onShare,
  onEditSong,
  onNextStage,
}) => {
  const [mobileTab, setMobileTab] = useState<PulseTab>('new');
  const isMobile = useMobile();

  return (
    <>
      <Tabs
        value={mobileTab}
        onChange={setMobileTab}
        ariaLabel="Pulse lists"
        className="market-pulse-mobile-tabs"
        tabClassName="market-pulse-mobile-tab"
        items={PULSE_TABS}
      />

      <div className="market-pulse-grid">
        <PulseColumn
          title="NEW"
          icon={<Sparkles size={14} className="market-shelf-icon accent" />}
          badge={
            recentWindowCount > 0 ? (
              <span className="market-live-badge">+{recentWindowCount} NEW</span>
            ) : undefined
          }
          contextId="new"
          pagerLabel="new tracks"
          emptyText="No new tracks yet."
          playAllName="New tracks"
          songs={newSongs}
          isMobileActive={mobileTab === 'new'}
          isMobile={isMobile}
          onPlaySong={onPlaySong}
          onPlayAll={onPlayAll}
          onSelectCreator={onSelectCreator}
          onSelectGenre={onSelectGenre}
          onShare={onShare}
          onEditSong={onEditSong}
        />

        <PulseColumn
          title="POPULAR"
          icon={<Flame size={14} className="market-shelf-icon hot" />}
          contextId="popular"
          pagerLabel="popular tracks"
          emptyText="No popular tracks yet."
          playAllName="Popular tracks"
          songs={popularSongs}
          isMobileActive={mobileTab === 'popular'}
          isMobile={isMobile}
          onPlaySong={onPlaySong}
          onPlayAll={onPlayAll}
          onSelectCreator={onSelectCreator}
          onSelectGenre={onSelectGenre}
          onShare={onShare}
          onEditSong={onEditSong}
        />
      </div>

      <button
        type="button"
        className="market-stage-peek-cue"
        onClick={onNextStage}
      >
        <span>02 // DISCOVERY — GENRES &amp; CREATORS</span>
        <ChevronDown size={13} />
      </button>
    </>
  );
};
