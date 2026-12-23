import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  GripVertical,
  ListPlus,
  Lock,
  Pause,
  Play,
  Radio,
  Trash2,
  X,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Tooltip } from '@/components/ui/tooltip';
import { createPlaylistApi } from '@/hooks/use-playlists';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { duration as formatDuration } from '@/lib/format';
import { openGate } from '@/lib/gate';
import type { Song } from '@/lib/schema';
import { store, type State } from '@/lib/store';

export interface QueueProps {
  state: Pick<
    State,
    'activeSong' | 'isPlaying' | 'queue' | 'userQueue' | 'contextQueue' | 'autoplay' | 'playbackContext'
  >;
  variant?: 'popover' | 'panel';
  pageSize?: number;
  onClose?: () => void;
  onSelectSong?: (song: Song) => void;
}

export const Queue: React.FC<QueueProps> = ({
  state,
  variant = 'popover',
  pageSize = 6,
  onClose,
  onSelectSong,
}) => {
  const queryClient = useQueryClient();
  const { readAddress } = useSelectedUserAddress();

  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [playlistTitle, setPlaylistTitle] = useState('');
  const [creatingPlaylist, setCreatingPlaylist] = useState(false);
  const [page, setPage] = useState(0);
  const [computedPageSize, setComputedPageSize] = useState(pageSize);

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const dragIndexRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  const isPrivateContext = Boolean(
    state.playbackContext?.isPrivate || (state.activeSong && !state.activeSong.public),
  );
  const originLabel = state.playbackContext?.label || (isPrivateContext ? 'Private' : 'Market');
  const upcomingCount = state.userQueue.length + state.contextQueue.length;
  const headerReserve = (state.userQueue.length > 0 ? 22 : 0) + (state.contextQueue.length > 0 ? 22 : 0);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl || typeof window === 'undefined') return;

    const recalc = () => {
      const rowHeight = variant === 'panel' ? 42 : 47;
      if (variant === 'panel') {
        const h = bodyEl.clientHeight;
        if (h <= 0) return;
        const next = Math.max(3, Math.min(20, Math.floor((h - headerReserve) / rowHeight)));
        setComputedPageSize((prev) => (prev === next ? prev : next));
        return;
      }

      const drawer = bodyEl.closest<HTMLElement>('.player-queue-drawer');
      const isSheet = Boolean(drawer?.classList.contains('popover-sheet'));
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const computedMax = drawer ? parseFloat(window.getComputedStyle(drawer).maxHeight) : NaN;
      const budgetH =
        Number.isFinite(computedMax) && computedMax > 0
          ? computedMax
          : isSheet
            ? Math.min(Math.round(vh * 0.82), 620)
            : Math.min(460, Math.round(vh * 0.68));
      const fixedChrome =
        (isSheet ? 96 : 12) +
        38 +
        38 +
        (state.activeSong ? 66 : 0) +
        (savingPlaylist ? 44 : 0) +
        38;
      const avail = Math.max(rowHeight * 2, budgetH - fixedChrome - headerReserve);
      const next = Math.max(2, Math.min(12, Math.floor(avail / rowHeight)));
      setComputedPageSize((prev) => (prev === next ? prev : next));
    };

    recalc();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(recalc) : null;
    if (ro) {
      const target =
        variant === 'panel' ? bodyEl : (bodyEl.closest<HTMLElement>('.player-queue-drawer') ?? bodyEl);
      ro.observe(target);
    }
    window.addEventListener('resize', recalc);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', recalc);
    };
  }, [variant, pageSize, headerReserve, Boolean(state.activeSong), savingPlaylist]);

  const activePageSize = Math.max(1, computedPageSize || pageSize);

  const hasActiveAtTop = Boolean(state.activeSong && state.queue[0]?.id === state.activeSong.id);
  const indexOffset = hasActiveAtTop ? 1 : 0;

  const upcomingItems = useMemo(
    () => [
      ...state.userQueue.map((song, i) => ({
        song,
        queueIdx: indexOffset + i,
        section: 'user' as const,
      })),
      ...state.contextQueue.map((song, i) => ({
        song,
        queueIdx: indexOffset + state.userQueue.length + i,
        section: 'context' as const,
      })),
    ],
    [state.userQueue, state.contextQueue, indexOffset],
  );

  const totalPages = Math.max(1, Math.ceil(upcomingItems.length / activePageSize));
  useEffect(() => {
    setPage((prev) => Math.min(prev, Math.max(0, totalPages - 1)));
  }, [totalPages]);

  useEffect(() => {
    return () => {
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    };
  }, []);

  const visibleUpcoming = useMemo(() => {
    const start = page * activePageSize;
    return upcomingItems.slice(start, start + activePageSize);
  }, [upcomingItems, page, activePageSize]);

  const visibleUpcomingRef = useRef(visibleUpcoming);
  visibleUpcomingRef.current = visibleUpcoming;

  const handleGripPointerDown = (e: React.PointerEvent, startQueueIdx: number) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();

    dragIndexRef.current = startQueueIdx;
    setDragIndex(startQueueIdx);

    const handleMove = (moveEvent: PointerEvent) => {
      const currentQueueIdx = dragIndexRef.current;
      if (currentQueueIdx === null) return;
      const y = moveEvent.clientY;
      const items = visibleUpcomingRef.current;
      for (let i = 0; i < items.length; i++) {
        const targetQueueIdx = items[i].queueIdx;
        if (targetQueueIdx === currentQueueIdx) continue;
        const rowEl = rowRefs.current[i];
        if (!rowEl) continue;
        const rect = rowEl.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (
          (targetQueueIdx < currentQueueIdx && y < midY) ||
          (targetQueueIdx > currentQueueIdx && y > midY)
        ) {
          store.moveQueueItem(currentQueueIdx, targetQueueIdx);
          dragIndexRef.current = targetQueueIdx;
          setDragIndex(targetQueueIdx);
          break;
        }
      }
    };

    const handleUp = () => {
      dragIndexRef.current = null;
      setDragIndex(null);
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      pointerCleanupRef.current = null;
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    pointerCleanupRef.current = handleUp;
  };

  const handleSaveAsPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    let ownerAddress = readAddress;
    if (!ownerAddress) {
      const ready = await openGate({ steps: ['login'] });
      if (!ready) return;
      const live = store.getState();
      ownerAddress = live.userAddress || live.evmAddress || live.svmAddress || '';
      if (!ownerAddress) return;
    }
    const cleanTitle = playlistTitle.trim();
    if (!cleanTitle || state.queue.length === 0) return;

    setCreatingPlaylist(true);
    try {
      const songIds = state.queue.map((s) => s.id);
      const cover = state.queue.find((s) => s.image && s.image.trim())?.image || '';
      await createPlaylistApi(
        {
          title: cleanTitle,
          creator: ownerAddress,
          song_ids: songIds,
          cover,
          public: !isPrivateContext,
        },
        ownerAddress,
      );
      await queryClient.invalidateQueries({ queryKey: ['playlists'] });
      toast.success(`Saved playlist "${cleanTitle}" (${songIds.length} tracks)`);
      setPlaylistTitle('');
      setSavingPlaylist(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save playlist');
    } finally {
      setCreatingPlaylist(false);
    }
  };

  const handlePlayItem = (queueIdx: number, song: Song) => {
    void store.playQueueIndex(queueIdx);
    onSelectSong?.(song);
  };

  let renderedUserHeader = false;
  let renderedContextHeader = false;

  return (
    <div className={`queue-view is-${variant}`} role="region" aria-label="Playback queue">
      <div className="queue-head">
        <div className="queue-origin">
          {isPrivateContext && (
            <Tooltip title="Private Context" description="Never auto-advances into paid public tracks">
              <span className="queue-privacy-badge">
                <Lock size={10} />
              </span>
            </Tooltip>
          )}
          <Tooltip title={originLabel}>
            <span className="queue-origin-label">{originLabel}</span>
          </Tooltip>
          <span className="queue-count-pill">{upcomingCount}</span>
        </div>

        <div className="queue-head-actions">
          <Tooltip
            title={
              isPrivateContext
                ? 'Radio locked in private lists'
                : state.autoplay
                  ? 'Autoplay Radio: ON'
                  : 'Autoplay Radio: OFF'
            }
            description={
              isPrivateContext
                ? 'Private drafts & Studio variations never auto-play paid Market songs'
                : 'Continue with public Market tracks after this list ends'
            }
          >
            <button
              type="button"
              className={`queue-icon-btn ${!isPrivateContext && state.autoplay ? 'active' : ''}`}
              disabled={isPrivateContext}
              onClick={() => store.toggleAutoplay()}
              aria-label="Toggle autoplay radio"
              aria-pressed={!isPrivateContext && state.autoplay}
            >
              <Radio size={12} />
            </button>
          </Tooltip>

          {state.queue.length > 0 && (
            <Tooltip title="Save as Playlist" description="Save current queue as a playlist">
              <button
                type="button"
                className={`queue-icon-btn ${savingPlaylist ? 'active' : ''}`}
                onClick={() => setSavingPlaylist((p) => !p)}
                aria-label="Save queue as playlist"
              >
                <ListPlus size={12} />
              </button>
            </Tooltip>
          )}

          {upcomingCount > 0 && (
            <Tooltip title="Clear Upcoming" description="Remove all upcoming tracks">
              <button
                type="button"
                className="queue-icon-btn danger"
                onClick={() => store.clearQueue()}
                aria-label="Clear upcoming queue"
              >
                <Trash2 size={12} />
              </button>
            </Tooltip>
          )}

          {onClose && (
            <button
              type="button"
              className="queue-icon-btn queue-head-close"
              onClick={onClose}
              aria-label="Close queue"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {savingPlaylist && (
        <form className="player-save-playlist-form" onSubmit={(e) => void handleSaveAsPlaylist(e)}>
          <input
            type="text"
            className="player-save-playlist-input"
            placeholder="Playlist name..."
            value={playlistTitle}
            onChange={(e) => setPlaylistTitle(e.target.value)}
            maxLength={64}
            autoFocus
          />
          <button
            type="submit"
            className="player-save-playlist-submit"
            disabled={creatingPlaylist || !playlistTitle.trim()}
          >
            {creatingPlaylist ? '...' : 'SAVE'}
          </button>
        </form>
      )}

      {state.activeSong && (
        <div className="queue-now-strip">
          <div className="queue-section-row">
            <span className="queue-section-label">NOW PLAYING</span>
            {!state.activeSong.public && <span className="queue-tag-private">PRIVATE</span>}
          </div>
          <div className="player-queue-item current">
            <button
              type="button"
              className="player-queue-item-main"
              onClick={() => void store.setPlaying(!state.isPlaying)}
            >
              <div className="player-queue-thumb">
                {state.activeSong.image ? (
                  <img src={state.activeSong.image} alt="" />
                ) : (
                  <span>▶</span>
                )}
                <span className="player-queue-thumb-play">
                  {state.isPlaying ? <Pause size={10} /> : <Play size={10} />}
                </span>
              </div>
              <div className="player-queue-item-text">
                <span className="player-queue-item-title">{state.activeSong.title}</span>
                <span className="player-queue-item-meta">
                  {state.activeSong.duration ? formatDuration(state.activeSong.duration) : '—'}
                </span>
              </div>
            </button>
          </div>
        </div>
      )}

      <div ref={bodyRef} className="queue-items-body">
        {upcomingItems.length === 0 ? (
          <div className="player-queue-empty">
            {state.activeSong
              ? isPrivateContext
                ? 'End of private list.'
                : 'No upcoming tracks. Queue songs from Market or enable Radio.'
              : 'No tracks queued yet.'}
          </div>
        ) : (
          visibleUpcoming.map((item, slotIdx) => {
            const showUserHead = item.section === 'user' && !renderedUserHeader;
            if (showUserHead) renderedUserHeader = true;
            const showContextHead = item.section === 'context' && !renderedContextHeader;
            if (showContextHead) renderedContextHeader = true;
            const isDragging = dragIndex === item.queueIdx;
            const isCreator = store.isCreatorOfSong(item.song);

            return (
              <React.Fragment key={`${item.song.id}-${item.queueIdx}`}>
                {showUserHead && (
                  <div className="queue-section-row">
                    <span className="queue-section-label is-accent">NEXT IN QUEUE</span>
                    <button
                      type="button"
                      className="queue-section-clear"
                      onClick={() => store.clearUserQueue()}
                    >
                      CLEAR
                    </button>
                  </div>
                )}
                {showContextHead && (
                  <div className="queue-section-row">
                    <span className="queue-section-label">FROM {originLabel.toUpperCase()}</span>
                  </div>
                )}
                <div
                  ref={(el) => {
                    rowRefs.current[slotIdx] = el;
                  }}
                  className={`player-queue-item ${isDragging ? 'dragging' : ''}`}
                >
                  <Tooltip title="Reorder" description="Drag or press ↑ / ↓">
                    <span
                      className="player-queue-grip"
                      onPointerDown={(e) => handleGripPointerDown(e, item.queueIdx)}
                      onKeyDown={(e) => {
                        const minIdx = indexOffset;
                        const maxIdx = indexOffset + upcomingItems.length - 1;
                        if (e.key === 'ArrowUp' && item.queueIdx > minIdx) {
                          e.preventDefault();
                          store.moveQueueItem(item.queueIdx, item.queueIdx - 1);
                        } else if (e.key === 'ArrowDown' && item.queueIdx < maxIdx) {
                          e.preventDefault();
                          store.moveQueueItem(item.queueIdx, item.queueIdx + 1);
                        }
                      }}
                      role="button"
                      tabIndex={0}
                      aria-label={`Reorder ${item.song.title} with up or down arrows`}
                    >
                      <GripVertical size={12} />
                    </span>
                  </Tooltip>

                  <button
                    type="button"
                    className="player-queue-item-main"
                    onClick={() => handlePlayItem(item.queueIdx, item.song)}
                  >
                    <div className="player-queue-thumb">
                      {item.song.image ? (
                        <img src={item.song.image} alt="" loading="lazy" />
                      ) : (
                        <span>{item.queueIdx}</span>
                      )}
                      <span className="player-queue-thumb-play">
                        <Play size={10} />
                      </span>
                    </div>
                    <div className="player-queue-item-text">
                      <span className="player-queue-item-title">{item.song.title}</span>
                      <span className="player-queue-item-meta">
                        {item.song.duration ? formatDuration(item.song.duration) : '—'}
                        {!item.song.public
                          ? ' · Private'
                          : isCreator
                            ? ' · Yours'
                            : typeof item.song.stream_price === 'number' && item.song.stream_price > 0
                              ? ` · $${item.song.stream_price.toFixed(2)}/m`
                              : ''}
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    className="player-queue-remove-btn"
                    onClick={() => store.removeFromQueue(item.queueIdx)}
                    aria-label={`Remove ${item.song.title}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              </React.Fragment>
            );
          })
        )}
      </div>

      {totalPages > 1 && (
        <div className="queue-pager">
          <button
            type="button"
            className="queue-icon-btn"
            disabled={page <= 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            aria-label="Previous queue page"
          >
            <ChevronLeft size={13} />
          </button>
          <span className="queue-pager-info">
            {page + 1} / {totalPages}
          </span>
          <button
            type="button"
            className="queue-icon-btn"
            disabled={page >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            aria-label="Next queue page"
          >
            <ChevronRight size={13} />
          </button>
        </div>
      )}
    </div>
  );
};
