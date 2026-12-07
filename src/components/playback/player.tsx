import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ListMusic, Repeat, Repeat1, Shuffle, Timer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { Popover } from '@/components/ui/popover';
import { Cover } from '@/components/songs/cover';
import { LikeButton } from '@/components/songs/like';
import { PlaylistAdder } from '@/components/songs/playlist';
import { Scrubber, TimeReadout } from './scrubber';
import { nextRepeatMode, repeatTitle, TransportControls, VolumeControl } from './controls';
import { SleepPanel, SleepReactivatePrompt } from './sleep';
import { Queue } from './queue';
import { useProfile } from '@/hooks/use-profile';
import { useSwipe } from '@/hooks/use-swipe';
import { address as formatAddress } from '@/lib/format';
import { navigateToCreator, navigateToSong } from '@/lib/routes';
import { readCachedProfile } from '@/lib/storage/catalog';
import { store, useStore } from '@/lib/store';

export interface Props {
  className?: string;
}

function formatCreatorName(creator?: string | null, resolvedNickname?: string | null): string {
  if (resolvedNickname && resolvedNickname.trim() !== '') return resolvedNickname.trim();
  if (!creator || creator.trim() === '') return 'RAWCHUNKS';
  const addr = creator.trim();
  const cached = readCachedProfile(addr);
  if (cached?.nickname && cached.nickname.trim() !== '') return cached.nickname.trim();
  return formatAddress(addr, addr);
}

export const Player: React.FC<Props> = ({ className = '' }) => {
  const activeSong = useStore((s) => s.activeSong);
  const isPlaying = useStore((s) => s.isPlaying);
  const volume = useStore((s) => s.volume);
  const muted = useStore((s) => s.muted);
  const queue = useStore((s) => s.queue);
  const userQueue = useStore((s) => s.userQueue);
  const contextQueue = useStore((s) => s.contextQueue);
  const repeatMode = useStore((s) => s.repeatMode);
  const shuffle = useStore((s) => s.shuffle);
  const autoplay = useStore((s) => s.autoplay);
  const activePlaylistId = useStore((s) => s.activePlaylistId);
  const playbackContext = useStore((s) => s.playbackContext);
  const sleepTimer = useStore((s) => s.sleepTimer);
  const sleepTimerPrompt = useStore((s) => s.sleepTimerPrompt);
  const isPreview = useStore((s) => s.isPreview);

  const [queueOpen, setQueueOpen] = useState(false);
  const [sleepOpen, setSleepOpen] = useState(false);
  const [isTitleOverflowing, setIsTitleOverflowing] = useState(false);

  const queueTriggerRef = useRef<HTMLDivElement>(null);
  const titleViewportRef = useRef<HTMLDivElement>(null);
  const titleMeasureRef = useRef<HTMLSpanElement>(null);
  const activeCreatorProfile = useProfile(activeSong?.creator);

  useEffect(() => {
    const checkOverflow = () => {
      const vp = titleViewportRef.current;
      const measure = titleMeasureRef.current;
      if (!vp || !measure) {
        setIsTitleOverflowing(false);
        return;
      }
      setIsTitleOverflowing(measure.scrollWidth > vp.clientWidth + 2);
    };

    checkOverflow();
    const vp = titleViewportRef.current;
    if (!vp || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(checkOverflow);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [activeSong?.title]);

  const swipeHandlers = useSwipe({
    disabled: !activeSong,
    threshold: 52,
    onSwipeLeft: () => void store.playNextTrack(),
    onSwipeRight: () => void store.playPreviousTrack(),
  });

  const queueState = useMemo(
    () => ({
      activeSong,
      isPlaying,
      queue,
      userQueue,
      contextQueue,
      autoplay,
      playbackContext,
    }),
    [activeSong, isPlaying, queue, userQueue, contextQueue, autoplay, playbackContext],
  );

  const titleText = activeSong?.title || 'STANDBY';
  const creatorText = activeSong
    ? formatCreatorName(activeSong.creator, activeCreatorProfile.nickname)
    : 'Ready to play';

  const openStage = () => {
    if (!activeSong) return;
    navigateToSong(
      activeCreatorProfile.nickname?.trim() || activeSong.creator,
      activeSong.title || activeSong.id,
      activeSong.id,
    );
  };

  const upcomingCount = userQueue.length + contextQueue.length;

  return (
    <div className={`app-player panel ${className}`.trim()} {...swipeHandlers}>
      {sleepTimerPrompt && !sleepTimer && <SleepReactivatePrompt prompt={sleepTimerPrompt} />}

      <Scrubber />

      <div className="player-transport-row">
        <div className="player-track-info">
          <button
            type="button"
            className="player-track-avatar player-track-stage-trigger"
            disabled={!activeSong}
            onClick={openStage}
            title={activeSong ? `Open ${activeSong.title}` : undefined}
            aria-label={activeSong ? `Open ${activeSong.title} stage` : 'No active track'}
          >
            <Cover
              image={activeSong?.image}
              alt={activeSong?.title || 'Rawchunks'}
              loading="eager"
            />
          </button>
          <div className="player-track-text">
            <div
              className={`player-track-title-viewport ${activeSong ? 'is-clickable' : ''}`}
              ref={titleViewportRef}
              role={activeSong ? 'button' : undefined}
              tabIndex={activeSong ? 0 : undefined}
              onClick={openStage}
              onKeyDown={(e) => {
                if (!activeSong) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openStage();
                }
              }}
              title={activeSong ? `Open ${activeSong.title}` : undefined}
            >
              <span className="player-track-title-measure" ref={titleMeasureRef} aria-hidden="true">
                {titleText}
              </span>
              {isTitleOverflowing ? (
                <div className="player-track-title is-marquee" aria-label={titleText}>
                  <div className="player-track-marquee-track">
                    <span className="player-track-marquee-item">{titleText}</span>
                    <span className="player-track-marquee-item" aria-hidden="true">
                      {titleText}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="player-track-title">{titleText}</div>
              )}
            </div>
            {activeSong?.creator ? (
              <button
                type="button"
                className="player-track-meta player-track-meta-link"
                onClick={() => navigateToCreator(activeSong.creator)}
                title={`Open ${creatorText}`}
              >
                {creatorText}
              </button>
            ) : (
              <div className="player-track-meta">{creatorText}</div>
            )}
          </div>
          {activeSong && (
            <div className="player-track-social">
              <LikeButton songId={activeSong.id} likesCount={activeSong.likes} />
              <PlaylistAdder song={activeSong} />
            </div>
          )}
        </div>

        <div className="player-controls">
          <TransportControls
            variant="player"
            isPlaying={isPlaying}
            disabled={!activeSong}
            skipDisabled={queue.length === 0 && !activeSong}
            onPlayToggle={() => void store.setPlaying(!isPlaying)}
          />

          <TimeReadout />

          {isPreview && activeSong && (
            <Tooltip title="Preview" description="Listen to the full song" position="top">
              <button
                type="button"
                className="preview-pill"
                onClick={() => store.openPreviewPrompt(false)}
                aria-label="Preview — listen to the full song"
              >
                <span className="preview-pill-dot" aria-hidden="true" />
                <span>PREVIEW</span>
              </button>
            </Tooltip>
          )}
        </div>

        <div className="player-right-cluster">
          <div className="player-queue-trigger-wrap" ref={queueTriggerRef}>
            <Tooltip
              title={sleepTimer ? `Queue · Sleep: ${sleepTimer.label}` : 'Queue'}
              description={upcomingCount > 0 ? `${upcomingCount} upcoming` : 'Manage queue & playback modes'}
              position="top"
            >
              <Button
                size="xs"
                variant={queueOpen ? 'primary' : 'ghost'}
                className={`player-queue-btn ${queueOpen ? 'active' : ''}`}
                onClick={() => {
                  setQueueOpen((prev) => {
                    const next = !prev;
                    if (!next) setSleepOpen(false);
                    return next;
                  });
                }}
                aria-label={[
                  upcomingCount > 0 ? `Queue (${upcomingCount})` : 'Queue',
                  sleepTimer ? `Sleep timer active (${sleepTimer.label})` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                aria-expanded={queueOpen}
              >
                <ListMusic size={13} />
                {upcomingCount > 0 && <span className="player-queue-count">{upcomingCount}</span>}
                {sleepTimer && <span className="player-queue-sleep-dot" aria-hidden="true" />}
              </Button>
            </Tooltip>

            <Popover
              open={queueOpen}
              onClose={() => {
                setQueueOpen(false);
                setSleepOpen(false);
              }}
              anchorRef={queueTriggerRef}
              placement="top"
              align="end"
              mobileSheet
              sheetTitle={sleepOpen ? 'SLEEP TIMER' : 'QUEUE'}
              className="player-queue-drawer"
              role="dialog"
              ariaLabel={sleepOpen ? 'Sleep Timer' : 'Queue'}
            >
              {sleepOpen ? (
                <SleepPanel
                  sleepTimer={sleepTimer}
                  hasActivePlaylist={Boolean(activePlaylistId)}
                  onBack={() => setSleepOpen(false)}
                />
              ) : (
                <>
                  <div className="player-queue-modebar">
                    <Tooltip title={shuffle ? 'Shuffle: ON' : 'Shuffle: OFF'} position="top">
                      <button
                        type="button"
                        className={`player-mode-btn ${shuffle ? 'active' : ''}`}
                        onClick={() => store.setShuffle(!shuffle)}
                        aria-label="Shuffle"
                      >
                        <Shuffle size={12} />
                      </button>
                    </Tooltip>

                    <Tooltip title={repeatTitle(repeatMode)} position="top">
                      <button
                        type="button"
                        className={`player-mode-btn ${repeatMode !== 'off' ? 'active' : ''}`}
                        onClick={() => store.setRepeatMode(nextRepeatMode(repeatMode))}
                        aria-label="Repeat"
                      >
                        {repeatMode === 'one' ? <Repeat1 size={12} /> : <Repeat size={12} />}
                      </button>
                    </Tooltip>

                    <Tooltip
                      title={sleepTimer ? `Sleep: ${sleepTimer.label}` : 'Sleep Timer'}
                      position="top"
                    >
                      <button
                        type="button"
                        className={`player-mode-btn ${sleepTimer ? 'active' : ''}`}
                        onClick={() => setSleepOpen(true)}
                        aria-label="Sleep Timer"
                      >
                        <Timer size={12} />
                      </button>
                    </Tooltip>
                  </div>

                  <Queue
                    state={queueState}
                    variant="popover"
                    pageSize={6}
                    onClose={() => setQueueOpen(false)}
                  />
                </>
              )}
            </Popover>
          </div>

          <VolumeControl variant="player" volume={volume} muted={muted} />
        </div>
      </div>
    </div>
  );
};
