import React, { useRef, useState } from 'react';
import {
  AlignLeft,
  ArrowLeft,
  Captions,
  Disc3,
  Film,
  ListMusic,
  ListPlus,
  ListStart,
  Maximize2,
  MessageSquare,
  Minimize2,
  MoreHorizontal,
  Share2,
  ShieldCheck,
  User,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { navigateToCreator } from '@/lib/routes';
import type { Song } from '@/lib/schema';
import { store } from '@/lib/store';

export type CompanionTab = 'lyrics' | 'queue' | 'notes' | 'record';
export type MobileStagePane = 'stage' | 'lyrics' | 'queue' | 'notes' | 'record';

export interface SongTopbarProps {
  song: Song;
  creatorHandle: string;
  creatorLabel: string;
  creatorAvatar?: string | null;
  isSelfCreator: boolean;
  isFollowing: boolean;
  onToggleFollow: (e: React.MouseEvent) => void;
  hasSavedVideo: boolean;
  hasLyrics: boolean;
  isTranscribingLyrics: boolean;
  activeRightTab: CompanionTab | null;
  videoPaneOpen: CompanionTab | null;
  showVideoCaptions: boolean;
  mobilePane: MobileStagePane;
  upcomingCount: number;
  totalComments: number;
  onBack: () => void;
  onToggleDesktopTab: (tab: CompanionTab) => void;
  onToggleVideoCaptions: () => void;
  onCloseVideoPane: () => void;
  onCloseDesktopPane: () => void;
  onSelectMobilePane: (pane: MobileStagePane) => void;
  onShare: (song: Song) => void;
}

export const SongTopbar: React.FC<SongTopbarProps> = ({
  song,
  creatorHandle,
  creatorLabel,
  creatorAvatar,
  isSelfCreator,
  isFollowing,
  onToggleFollow,
  hasSavedVideo,
  hasLyrics,
  isTranscribingLyrics,
  activeRightTab,
  videoPaneOpen,
  showVideoCaptions,
  mobilePane,
  upcomingCount,
  totalComments,
  onBack,
  onToggleDesktopTab,
  onToggleVideoCaptions,
  onCloseVideoPane,
  onCloseDesktopPane,
  onSelectMobilePane,
  onShare,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <>
      <header className="song-topbar">
        <div className="song-topbar-left">
          <Tooltip title="Back">
            <button
              type="button"
              className="song-icon-pill"
              onClick={onBack}
              aria-label="Back"
            >
              <ArrowLeft size={14} />
            </button>
          </Tooltip>

          <Tooltip title={`Open ${creatorLabel}`}>
            <button
              type="button"
              className="song-creator-pill"
              onClick={() => navigateToCreator(creatorHandle)}
              aria-label={`Open ${creatorLabel}`}
            >
              {creatorAvatar ? (
                <img src={creatorAvatar} alt="" className="song-creator-avatar" />
              ) : (
                <User size={12} />
              )}
              <span>{creatorLabel}</span>
            </button>
          </Tooltip>

          {!isSelfCreator && song.creator && (
            <Tooltip title={isFollowing ? `Following ${creatorLabel}` : `Follow ${creatorLabel}`}>
              <button
                type="button"
                className={`song-icon-pill is-desktop-only ${isFollowing ? 'is-following' : ''}`}
                onClick={onToggleFollow}
                aria-label={isFollowing ? `Unfollow ${creatorLabel}` : `Follow ${creatorLabel}`}
              >
                {isFollowing ? <UserCheck size={13} /> : <UserPlus size={13} />}
              </button>
            </Tooltip>
          )}
        </div>

        <div className="song-topbar-right">
          <div className="song-desktop-switch" role="tablist" aria-label="Companion view">
            {(hasLyrics || isTranscribingLyrics) && (
              <Tooltip title="5-line synced lyrics">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeRightTab === 'lyrics'}
                  className={`song-mode-pill ${activeRightTab === 'lyrics' ? 'active' : ''}`}
                  onClick={() => onToggleDesktopTab('lyrics')}
                >
                  <AlignLeft size={13} />
                  <span>LYRICS</span>
                </button>
              </Tooltip>
            )}

            <Tooltip title={`Up Next (${upcomingCount})`}>
              <button
                type="button"
                role="tab"
                aria-selected={activeRightTab === 'queue'}
                className={`song-mode-pill ${activeRightTab === 'queue' ? 'active' : ''}`}
                onClick={() => onToggleDesktopTab('queue')}
              >
                <ListMusic size={13} />
                <span>QUEUE</span>
                {upcomingCount > 0 && <span className="song-pill-count">{upcomingCount}</span>}
              </button>
            </Tooltip>

            <Tooltip title={`Timed notes (${totalComments})`}>
              <button
                type="button"
                role="tab"
                aria-selected={activeRightTab === 'notes'}
                className={`song-mode-pill ${activeRightTab === 'notes' ? 'active' : ''}`}
                onClick={() => onToggleDesktopTab('notes')}
              >
                <MessageSquare size={13} />
                <span>NOTES</span>
                {totalComments > 0 && <span className="song-pill-count">{totalComments}</span>}
              </button>
            </Tooltip>

            {song.public && (
              <Tooltip title="Session provenance record">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeRightTab === 'record'}
                  className={`song-mode-pill ${activeRightTab === 'record' ? 'active' : ''}`}
                  onClick={() => onToggleDesktopTab('record')}
                >
                  <ShieldCheck size={13} />
                  <span>RECORD</span>
                </button>
              </Tooltip>
            )}

            {hasSavedVideo && !videoPaneOpen && hasLyrics && (
              <Tooltip title={showVideoCaptions ? 'Hide video subtitles' : 'Show video subtitles'}>
                <button
                  type="button"
                  className={`song-icon-pill ${showVideoCaptions ? 'active' : ''}`}
                  onClick={onToggleVideoCaptions}
                  aria-label="Toggle video subtitles"
                  aria-pressed={showVideoCaptions}
                >
                  <Captions size={13} />
                </button>
              </Tooltip>
            )}

            {hasSavedVideo && videoPaneOpen && (
              <Tooltip title="Cinema view">
                <button
                  type="button"
                  className="song-icon-pill"
                  onClick={onCloseVideoPane}
                  aria-label="Expand cinema video"
                >
                  <Maximize2 size={13} />
                </button>
              </Tooltip>
            )}

            {!hasSavedVideo && activeRightTab && (
              <Tooltip title="Focus cover art">
                <button
                  type="button"
                  className="song-icon-pill"
                  onClick={onCloseDesktopPane}
                  aria-label="Hide companion view"
                >
                  <Minimize2 size={13} />
                </button>
              </Tooltip>
            )}
          </div>

          <Tooltip title="Share track">
            <button
              type="button"
              className="song-icon-pill is-desktop-only"
              onClick={() => onShare(song)}
              aria-label="Share track"
            >
              <Share2 size={13} />
            </button>
          </Tooltip>

          <button
            ref={mobileMenuTriggerRef}
            type="button"
            className={`song-icon-pill song-mobile-more-btn ${mobileMenuOpen ? 'active' : ''}`}
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label="More track actions"
            aria-expanded={mobileMenuOpen}
          >
            <MoreHorizontal size={15} />
          </button>

          <Popover
            open={mobileMenuOpen}
            onClose={() => setMobileMenuOpen(false)}
            anchorRef={mobileMenuTriggerRef}
            placement="bottom"
            align="end"
            mobileSheet
            sheetTitle={song.title}
            className="song-mobile-actions-sheet"
            role="dialog"
            ariaLabel="Track actions"
          >
            <div className="song-actions-sheet-list">
              {!isSelfCreator && song.creator && (
                <button
                  type="button"
                  className={`song-actions-sheet-item ${isFollowing ? 'active' : ''}`}
                  onClick={(e) => {
                    onToggleFollow(e);
                    setMobileMenuOpen(false);
                  }}
                >
                  {isFollowing ? <UserCheck size={14} /> : <UserPlus size={14} />}
                  <span>
                    {isFollowing ? `Following ${creatorLabel}` : `Follow ${creatorLabel}`}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="song-actions-sheet-item"
                onClick={() => {
                  setMobileMenuOpen(false);
                  navigateToCreator(creatorHandle);
                }}
              >
                <User size={14} />
                <span>Open {creatorLabel}</span>
              </button>

              {hasSavedVideo && hasLyrics && (
                <button
                  type="button"
                  className={`song-actions-sheet-item ${showVideoCaptions ? 'active' : ''}`}
                  onClick={() => {
                    onToggleVideoCaptions();
                    setMobileMenuOpen(false);
                  }}
                >
                  <Captions size={14} />
                  <span>{showVideoCaptions ? 'Hide Subtitles' : 'Show Subtitles'}</span>
                </button>
              )}

              <hr className="social-popover-divider" />

              <button
                type="button"
                className="song-actions-sheet-item"
                onClick={() => {
                  store.playNext(song);
                  setMobileMenuOpen(false);
                }}
              >
                <ListStart size={14} />
                <span>Play Next</span>
              </button>

              <button
                type="button"
                className="song-actions-sheet-item"
                onClick={() => {
                  store.addToQueue(song);
                  setMobileMenuOpen(false);
                }}
              >
                <ListPlus size={14} />
                <span>Add to Queue</span>
              </button>

              <button
                type="button"
                className="song-actions-sheet-item"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onShare(song);
                }}
              >
                <Share2 size={14} />
                <span>Share Track</span>
              </button>
            </div>
          </Popover>
        </div>
      </header>

      <div className="song-mobile-switch" role="tablist" aria-label="Stage view">
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'stage'}
          className={`song-mobile-tab ${mobilePane === 'stage' ? 'active' : ''}`}
          onClick={() => onSelectMobilePane('stage')}
        >
          {hasSavedVideo ? <Film size={12} /> : <Disc3 size={12} />}
          <span>{hasSavedVideo ? 'VIDEO' : hasLyrics || isTranscribingLyrics ? 'STAGE' : 'ART'}</span>
        </button>

        {(hasLyrics || isTranscribingLyrics) && (
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'lyrics'}
            className={`song-mobile-tab ${mobilePane === 'lyrics' ? 'active' : ''}`}
            onClick={() => onSelectMobilePane('lyrics')}
          >
            <AlignLeft size={12} />
            <span>LYRICS</span>
          </button>
        )}

        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'queue'}
          className={`song-mobile-tab ${mobilePane === 'queue' ? 'active' : ''}`}
          onClick={() => onSelectMobilePane('queue')}
        >
          <ListMusic size={12} />
          <span>QUEUE</span>
          {upcomingCount > 0 && <span className="song-pill-count">{upcomingCount}</span>}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === 'notes'}
          className={`song-mobile-tab ${mobilePane === 'notes' ? 'active' : ''}`}
          onClick={() => onSelectMobilePane('notes')}
        >
          <MessageSquare size={12} />
          <span>NOTES</span>
          {totalComments > 0 && <span className="song-pill-count">{totalComments}</span>}
        </button>

        {song.public && (
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'record'}
            className={`song-mobile-tab ${mobilePane === 'record' ? 'active' : ''}`}
            onClick={() => onSelectMobilePane('record')}
          >
            <ShieldCheck size={12} />
            <span>RECORD</span>
          </button>
        )}
      </div>
    </>
  );
};
