import React from 'react';
import { Pause, Play } from 'lucide-react';
import { Cover } from '@/components/songs/cover';
import { Queue } from '@/components/playback/queue';
import { CinemaCaptions, KaraokeStage } from './karaoke';
import type { CompanionTab, MobileStagePane } from './topbar';
import type { AlignedLine } from '@/lib/lyrics/api';
import type { Song } from '@/lib/schema';
import type { State } from '@/lib/store';
import { store } from '@/lib/store';
import { useSwipe } from '@/hooks/use-swipe';

interface HeroCoverProps {
  song: Song;
  albumCover: string | null;
  isPlaying: boolean;
  compact?: boolean;
  onPlayToggle: () => void;
}

const HeroCover: React.FC<HeroCoverProps> = ({
  song,
  albumCover,
  isPlaying,
  compact = false,
  onPlayToggle,
}) => (
  <button
    type="button"
    className={`song-hero-art ${compact ? 'is-with-lyrics' : ''} ${isPlaying ? 'is-playing' : ''}`.trim()}
    onClick={onPlayToggle}
    aria-label={isPlaying ? `Pause ${song.title}` : `Play ${song.title}`}
  >
    <Cover
      image={song.image}
      albumCover={albumCover}
      alt={song.title}
      className="song-hero-art-img"
      loading="eager"
      renderFallback={() => (
        <div className="song-hero-art-fallback">
          <img src="/branding/mark.svg" alt="" className="song-hero-art-mark" />
        </div>
      )}
    />
    <span className="song-hero-play-overlay" aria-hidden="true">
      {isPlaying ? (
        <Pause size={compact ? 24 : 28} />
      ) : (
        <Play size={compact ? 24 : 28} className="market-play-icon-offset" />
      )}
    </span>
  </button>
);

export interface SongStageProps {
  stageSectionRef: React.RefObject<HTMLElement | null>;
  song: Song;
  albumCover: string | null;
  hasSavedVideo: boolean;
  hasLyrics: boolean;
  isTranscribingLyrics: boolean;
  showVideoCaptions: boolean;
  activeRightTab: CompanionTab | null;
  videoPaneOpen: CompanionTab | null;
  mobilePane: MobileStagePane;
  isPlayingThis: boolean;
  cleanLyricLines: readonly AlignedLine[];
  activeLineIndex: number;
  currentSec: number;
  queuePageSize: number;
  queueState: Pick<
    State,
    'activeSong' | 'isPlaying' | 'queue' | 'userQueue' | 'contextQueue' | 'autoplay' | 'playbackContext'
  >;
  notesPane: React.ReactNode;
  recordPane?: React.ReactNode;
  onPlayToggle: () => void;
  onJump: (sec: number) => void;
}

export const SongStage: React.FC<SongStageProps> = ({
  stageSectionRef,
  song,
  albumCover,
  hasSavedVideo,
  hasLyrics,
  isTranscribingLyrics,
  showVideoCaptions,
  activeRightTab,
  videoPaneOpen,
  mobilePane,
  isPlayingThis,
  cleanLyricLines,
  activeLineIndex,
  currentSec,
  queuePageSize,
  queueState,
  notesPane,
  recordPane,
  onPlayToggle,
  onJump,
}) => {
  const swipe = useSwipe({
    disabled: mobilePane !== 'stage',
    threshold: 58,
    onSwipeLeft: () => void store.playNextTrack(),
    onSwipeRight: () => void store.playPreviousTrack(),
  });

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
    swipe.onTouchStart(e);
  };

  const renderLyrics = () => (
    <KaraokeStage
      lines={cleanLyricLines}
      activeLineIndex={activeLineIndex}
      currentSec={currentSec}
      isPlaying={isPlayingThis}
      isTranscribing={isTranscribingLyrics}
      windowSize={5}
      onJump={onJump}
    />
  );

  const renderCompanion = (tab: CompanionTab) => {
    if (tab === 'lyrics') return renderLyrics();
    if (tab === 'queue') return <Queue state={queueState} variant="panel" pageSize={queuePageSize} />;
    if (tab === 'record') return recordPane ?? null;
    return notesPane;
  };

  const renderVideoSurface = (className: string, showCaptions: boolean) => (
    <div
      className={className}
      role="button"
      tabIndex={0}
      aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
      onClick={onPlayToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlayToggle();
        }
      }}
    >
      {showCaptions && hasLyrics && (
        <CinemaCaptions
          lines={cleanLyricLines}
          activeLineIndex={activeLineIndex}
          currentSec={currentSec}
          isPlaying={isPlayingThis}
          onJump={onJump}
        />
      )}
    </div>
  );

  return (
    <section
      ref={stageSectionRef}
      className="song-center-stage"
      aria-label="Track stage"
      onTouchStart={handleTouchStart}
      onTouchEnd={swipe.onTouchEnd}
      onTouchCancel={swipe.onTouchCancel}
    >
      <div
        className={`song-desktop-stage ${hasSavedVideo ? 'is-video' : 'is-cover'} ${activeRightTab ? 'is-split' : ''}`}
      >
        {!hasSavedVideo ? (
          <>
            <HeroCover
              song={song}
              albumCover={albumCover}
              isPlaying={isPlayingThis}
              onPlayToggle={onPlayToggle}
            />
            {activeRightTab && (
              <div className="song-companion-open">{renderCompanion(activeRightTab)}</div>
            )}
          </>
        ) : (
          <>
            {renderVideoSurface('song-video-viewport', !videoPaneOpen && showVideoCaptions)}
            {videoPaneOpen && (
              <aside className="song-video-glass-companion">
                {renderCompanion(videoPaneOpen)}
              </aside>
            )}
          </>
        )}
      </div>

      <div className="song-mobile-stage">
        {mobilePane === 'stage' &&
          (hasSavedVideo ? (
            renderVideoSurface('song-mobile-video-tap', showVideoCaptions)
          ) : hasLyrics || isTranscribingLyrics ? (
            <div className="song-mobile-cover-lyrics">
              <HeroCover
                song={song}
                albumCover={albumCover}
                isPlaying={isPlayingThis}
                compact
                onPlayToggle={onPlayToggle}
              />
              <KaraokeStage
                lines={cleanLyricLines}
                activeLineIndex={activeLineIndex}
                currentSec={currentSec}
                isPlaying={isPlayingThis}
                isTranscribing={isTranscribingLyrics}
                windowSize={3}
                inline
                onJump={onJump}
              />
            </div>
          ) : (
            <HeroCover
              song={song}
              albumCover={albumCover}
              isPlaying={isPlayingThis}
              onPlayToggle={onPlayToggle}
            />
          ))}
        {mobilePane === 'lyrics' && (
          <div className="song-mobile-pane-body">{renderLyrics()}</div>
        )}
        {mobilePane === 'queue' && (
          <div className="song-mobile-pane-body">
            <Queue state={queueState} variant="panel" pageSize={queuePageSize} />
          </div>
        )}
        {mobilePane === 'notes' && <div className="song-mobile-pane-body">{notesPane}</div>}
        {mobilePane === 'record' && recordPane && (
          <div className="song-mobile-pane-body">{recordPane}</div>
        )}
      </div>
    </section>
  );
};
