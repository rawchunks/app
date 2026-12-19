import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Headphones, MessageSquare, Pause, Play, Trash2, User } from 'lucide-react';
import { Preview } from '@/components/wave/preview';
import { Tooltip } from '@/components/ui/tooltip';
import { Badge } from '@/components/ui/badge';
import { Cover } from './cover';
import { Versions } from './versions';
import { Licenses } from './licenses';
import { LikeButton } from './like';
import { PlaylistAdder } from './playlist';
import {
  CommentComposer,
  CommentPins,
  LiveCommentBanner,
  useLiveTimedComment,
} from './comments';
import { address as formatAddress, duration as formatDuration } from '@/lib/format';
import { normalizeTags } from '@/lib/songs/meta';
import { store, useStore } from '@/lib/store';
import { extractPreview } from '@/lib/store/player';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useProfile } from '@/hooks/use-profile';
import { useSession } from '@/hooks/use-session';
import { useSongComments } from '@/hooks/use-social';
import { navigateToCreator, navigateToSong } from '@/lib/routes';
import type { Comment, Song } from '@/lib/schema';

export interface TimelineProps {
  song: Song;
  creatorSlug?: string | null;
  versions?: Song[];
  isPlayingThis: boolean;
  onPlayToggle: () => void | Promise<boolean | void>;
  onSelectVersion?: (version: Song) => void;
  onSelectGenre?: (genre: string) => void;
  onShare?: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const Timeline: React.FC<TimelineProps> = ({
  song,
  creatorSlug,
  versions,
  isPlayingThis,
  onPlayToggle,
  onSelectVersion,
  onSelectGenre,
  onShare,
  onEditSong,
}) => {
  const { readAddress, evmAddress, svmAddress } = useSelectedUserAddress();
  const { hasStreamBudget } = useSession();
  const { nickname: creatorNickname } = useProfile(song.creator);
  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const storeIsPreview = useStore((s) => s.isPreview);
  const storePreviewWindow = useStore((s) => s.previewWindow);
  const storeDuration = useStore((s) => s.duration);
  const { comments, addComment, isPosting, deleteComment } = useSongComments(song.id, readAddress);

  const [localRatio, setLocalRatio] = useState(0);
  const [previewElapsed, setPreviewElapsed] = useState(0);
  const [lockedTimestampSec, setLockedTimestampSec] = useState<number | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [activeComment, setActiveComment] = useState<Comment | null>(null);
  const [threadOpen, setThreadOpen] = useState(false);
  const mountedRef = useRef(true);
  const seekSeqRef = useRef(0);

  const isActiveTrack = activeSongId === song.id;
  const isPreviewActive = isActiveTrack && storeIsPreview && Boolean(storePreviewWindow);
  const isSelfCreator = useMemo(() => {
    const owner = (song.creator || '').trim().toLowerCase();
    if (!owner) return false;
    return [readAddress, evmAddress, svmAddress]
      .filter((a): a is string => Boolean(a))
      .some((a) => a.trim().toLowerCase() === owner);
  }, [song.creator, readAddress, evmAddress, svmAddress]);

  const canPlayFullThis =
    isSelfCreator ||
    (song.public && typeof song.stream_price === 'number' && song.stream_price <= 0) ||
    hasStreamBudget;

  const activePreview = useMemo(
    () => (isPreviewActive ? storePreviewWindow : !canPlayFullThis ? extractPreview(song) : null),
    [isPreviewActive, storePreviewWindow, canPlayFullThis, song],
  );
  const isPreviewMode = Boolean(activePreview);

  const effectiveDuration = useMemo(() => {
    if (isPreviewMode) {
      return song.duration && song.duration > 0 ? song.duration : Math.max(120, activePreview?.end ?? 180);
    }
    if (isActiveTrack && storeDuration > 0) return storeDuration;
    return song.duration && song.duration > 0 ? song.duration : 120;
  }, [isPreviewMode, isActiveTrack, storeDuration, song.duration, activePreview?.end]);

  const previewRange = useMemo(() => {
    if (!activePreview || effectiveDuration <= 0) return null;
    const start = Math.max(0, Math.min(1, activePreview.start / effectiveDuration));
    const end = Math.max(start, Math.min(1, activePreview.end / effectiveDuration));
    return end > start ? { start, end } : null;
  }, [activePreview, effectiveDuration]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seekSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    seekSeqRef.current += 1;
  }, [song.id, song.image]);

  useEffect(() => {
    const sync = () => {
      const s = store.getState();
      if (s.activeSong?.id === song.id) {
        if (s.isPreview && s.previewWindow) {
          const trackSec = Math.min(effectiveDuration, s.previewWindow.start + s.playhead);
          setPreviewElapsed(Math.max(0, Math.min(s.previewWindow.duration, s.playhead)));
          setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, trackSec / effectiveDuration)) : 0);
        } else if (activePreview && !canPlayFullThis && !s.isPlaying) {
          setPreviewElapsed(0);
          setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, activePreview.start / effectiveDuration)) : 0);
        } else {
          const dur = s.duration > 0 ? s.duration : song.duration || 60;
          const ratio = dur > 0 ? Math.max(0, Math.min(1, s.playhead / dur)) : 0;
          setPreviewElapsed(0);
          setLocalRatio(ratio);
        }
      } else if (activePreview) {
        setPreviewElapsed(0);
        setLocalRatio(effectiveDuration > 0 ? Math.max(0, Math.min(1, activePreview.start / effectiveDuration)) : 0);
      } else {
        setPreviewElapsed(0);
        setLocalRatio(0);
      }
    };
    sync();
    return store.subscribe(sync);
  }, [song.id, song.duration, effectiveDuration, activePreview, canPlayFullThis]);

  const currentSec = useMemo(
    () => Math.max(0, Math.min(effectiveDuration, localRatio * effectiveDuration)),
    [localRatio, effectiveDuration],
  );

  const liveTimedComment = useLiveTimedComment(comments, activeComment, isPlayingThis, currentSec);
  const targetCommentSec =
    lockedTimestampSec !== null ? lockedTimestampSec : Number(currentSec.toFixed(1));

  const openPreviewDialog = (targetSec?: number) => {
    if (store.getState().activeSong?.id !== song.id) {
      store.setActiveSong(song, [song], null, `song:${song.id}`, false, {
        domain: 'song',
        id: `song:${song.id}`,
        label: creatorNickname?.trim() || formatAddress(song.creator, 'ANON'),
        isPrivate: !song.public,
      });
    }
    store.openPreviewPrompt(false, targetSec);
  };

  const seekAndPlay = (playheadSec: number) => {
    const seq = ++seekSeqRef.current;
    const s = store.getState();
    if (s.activeSong?.id !== song.id) {
      void Promise.resolve(onPlayToggle()).then((ok) => {
        if (!mountedRef.current || seekSeqRef.current !== seq) return;
        if (ok !== false && store.getState().activeSong?.id === song.id) {
          store.setPlayhead(playheadSec);
        }
      });
    } else if (!s.isPlaying) {
      void store.setPlaying(true).then((ok) => {
        if (!mountedRef.current || seekSeqRef.current !== seq) return;
        if (ok && store.getState().activeSong?.id === song.id) {
          store.setPlayhead(playheadSec);
        }
      });
    } else {
      store.setPlayhead(playheadSec);
    }
  };

  const handleWaveformSeek = (ratio: number) => {
    const clamped = Math.max(0, Math.min(1, ratio));
    const targetSec = Number((clamped * effectiveDuration).toFixed(1));

    if (isPreviewMode && activePreview) {
      const insidePreview =
        targetSec >= activePreview.start - 0.15 && targetSec <= activePreview.end + 0.15;
      if (!insidePreview) {
        openPreviewDialog(targetSec);
        return;
      }
      const offsetSec = Number(
        Math.max(0, Math.min(activePreview.duration, targetSec - activePreview.start)).toFixed(2),
      );
      setLocalRatio(clamped);
      setPreviewElapsed(offsetSec);
      setLockedTimestampSec(targetSec);
      seekAndPlay(offsetSec);
      return;
    }

    setLocalRatio(clamped);
    setLockedTimestampSec(targetSec);
    seekAndPlay(targetSec);
  };

  const handleJumpToTimestamp = (sec: number) => {
    const ratio = effectiveDuration > 0 ? Math.max(0, Math.min(1, sec / effectiveDuration)) : 0;
    handleWaveformSeek(ratio);
  };

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = commentBody.trim();
    if (!trimmed) return;
    try {
      const created = await addComment({
        timestampSec: targetCommentSec,
        body: trimmed,
      });
      setCommentBody('');
      setLockedTimestampSec(null);
      setActiveComment(created);
    } catch {
      // Handled by hook toast
    }
  };

  const tags = normalizeTags(song.tags).slice(0, 3);
  const totalComments = Math.max(comments.length, song.comments_count ?? 0);

  return (
    <article
      className={`creator-timeline-card ${isPlayingThis ? 'is-playing' : ''}`}
      data-guide-entity={song.id}
    >
      <div className="timeline-header">
        <button
          type="button"
          className={`timeline-cover-btn ${isPlayingThis ? 'active' : ''}`}
          data-guide="card.stream"
          onClick={onPlayToggle}
          aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
        >
          <Cover
            image={song.image}
            alt={song.title}
            className="timeline-cover-img"
            renderFallback={() => (
              <div className="timeline-cover-fallback">
                <img src="/branding/mark.svg" alt="" className="timeline-fallback-mark" />
              </div>
            )}
          />
          <span className="timeline-play-circle">
            {isPlayingThis ? <Pause size={15} /> : <Play size={15} className="market-play-icon-offset" />}
          </span>
        </button>

        <div className="timeline-title-cluster">
          <div className="timeline-title-row">
            <Tooltip title={song.title} description="Open track page">
              <button
                type="button"
                className="timeline-song-title song-title-link"
                onClick={() =>
                  navigateToSong(
                    creatorSlug?.trim() || creatorNickname?.trim() || song.creator,
                    song.title,
                    song.id,
                  )
                }
              >
                {song.title}
              </button>
            </Tooltip>
            {versions && versions.length > 1 && onSelectVersion && (
              <div className="timeline-versions-slot">
                <Versions songs={versions} selected={song.id} onSelect={onSelectVersion} />
              </div>
            )}
          </div>
          <div className="timeline-meta-row">
            <span className="timeline-time-readout">
              {isPreviewMode && activePreview
                ? `${formatDuration(isPreviewActive ? previewElapsed : 0)} / ${formatDuration(activePreview.duration)}`
                : `${formatDuration(currentSec)} / ${formatDuration(effectiveDuration)}`}
            </span>
            {isPreviewMode && (
              <Tooltip title="Preview" description="Listen to the full song">
                <button
                  type="button"
                  className="preview-pill"
                  onClick={() => openPreviewDialog()}
                  aria-label="Preview — listen to the full song"
                >
                  <span className="preview-pill-dot" aria-hidden="true" />
                  <span>PREVIEW</span>
                </button>
              </Tooltip>
            )}
            {typeof song.plays === 'number' && song.plays > 0 && (
              <Tooltip title={`${song.plays} streams`}>
                <span className="timeline-stat-pill">
                  <Headphones size={11} />
                  <span>{song.plays}</span>
                </span>
              </Tooltip>
            )}
            {tags.map((t) => (
              <Badge
                key={t}
                variant="muted"
                clickable={Boolean(onSelectGenre)}
                onClick={onSelectGenre ? () => onSelectGenre(t) : undefined}
              >
                {t}
              </Badge>
            ))}
          </div>
        </div>

        <div className="timeline-actions-cluster">
          <LikeButton songId={song.id} likesCount={song.likes} showCount />
          <PlaylistAdder song={song} onShare={onShare} />
          <Tooltip title={threadOpen ? 'Hide timed comments' : 'Show timed comments'}>
            <button
              type="button"
              className={`timeline-thread-toggle ${threadOpen ? 'active' : ''}`}
              onClick={() => setThreadOpen((prev) => !prev)}
              aria-expanded={threadOpen}
              aria-label={`Toggle timed comments list (${totalComments})`}
            >
              <MessageSquare size={12} />
              <span>{totalComments}</span>
            </button>
          </Tooltip>
          <Licenses key={song.id} song={song} onEditSong={onEditSong} placement="market" compact />
        </div>
      </div>

      <div className="timeline-waveform-stage">
        <span className="timeline-waveform-plays" aria-label={`${song.plays ?? 0} streams`}>
          <Headphones size={10} />
          <span>{song.plays ?? 0}</span>
        </span>
        <Preview
          audioUrl={song.url}
          songId={song.id}
          timelineDuration={effectiveDuration}
          previewRange={previewRange}
          height={54}
          progress={localRatio}
          onSeek={handleWaveformSeek}
          className="timeline-base-waveform"
        />

        <CommentPins
          comments={comments}
          duration={effectiveDuration}
          highlightedId={liveTimedComment?.id}
          onHover={(c, leavingId) => {
            if (c) setActiveComment(c);
            else setActiveComment((prev) => (prev?.id === leavingId ? null : prev));
          }}
          onSelect={(c) => {
            setActiveComment(c);
            handleJumpToTimestamp(c.timestamp_sec);
          }}
        />

        <LiveCommentBanner comment={liveTimedComment} onJump={handleJumpToTimestamp} />
      </div>

      <CommentComposer
        value={commentBody}
        onChange={setCommentBody}
        onSubmit={handleSubmitComment}
        targetSec={targetCommentSec}
        locked={lockedTimestampSec !== null}
        onToggleLock={() =>
          setLockedTimestampSec((prev) => (prev !== null ? null : Number(currentSec.toFixed(1))))
        }
        onAutoLock={() => setLockedTimestampSec(Number(currentSec.toFixed(1)))}
        disabled={isPosting}
      />

      {threadOpen && (
        <div className="timeline-thread-drawer">
          {comments.length === 0 ? (
            <div className="timeline-thread-empty">
              Tap anywhere on the waveform to drop the first timed note.
            </div>
          ) : (
            comments.map((c) => {
              const authorLabel = c.author_nickname?.trim() || formatAddress(c.author, 'ANON');
              const isMine =
                Boolean(readAddress) &&
                c.author.trim().toLowerCase() === readAddress!.trim().toLowerCase();
              return (
                <div key={c.id} className="timeline-thread-item">
                  <button
                    type="button"
                    className="timeline-comment-time-badge"
                    onClick={() => handleJumpToTimestamp(c.timestamp_sec)}
                  >
                    @{formatDuration(c.timestamp_sec)}
                  </button>
                  <button
                    type="button"
                    className="timeline-thread-author"
                    onClick={() => navigateToCreator(c.author)}
                  >
                    {c.author_avatar ? (
                      <img src={c.author_avatar} alt="" className="timeline-thread-avatar" />
                    ) : (
                      <User size={10} />
                    )}
                    <span>{authorLabel}</span>
                  </button>
                  <span className="timeline-thread-text">{c.body}</span>
                  {isMine && (
                    <button
                      type="button"
                      className="timeline-thread-delete"
                      onClick={() => {
                        setActiveComment((prev) => (prev?.id === c.id ? null : prev));
                        void deleteComment(c.id);
                      }}
                      aria-label="Delete comment"
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </article>
  );
};
