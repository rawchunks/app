import React, { useMemo } from 'react';
import { Clock, Send } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { address as formatAddress, duration as formatDuration } from '@/lib/format';
import { navigateToCreator } from '@/lib/routes';
import type { Comment } from '@/lib/schema';

export function useLiveTimedComment(
  comments: readonly Comment[],
  activeComment: Comment | null,
  isPlayingThis: boolean,
  currentSec: number,
  windowSec = 1.8,
): Comment | null {
  return useMemo(() => {
    if (activeComment) return activeComment;
    if (!isPlayingThis || comments.length === 0) return null;
    let best: Comment | null = null;
    let bestDist = windowSec;
    for (const c of comments) {
      const dist = Math.abs(c.timestamp_sec - currentSec);
      if (dist <= bestDist) {
        best = c;
        bestDist = dist;
      }
    }
    return best;
  }, [activeComment, isPlayingThis, comments, currentSec, windowSec]);
}

export interface CommentPinsProps {
  comments: readonly Comment[];
  duration: number;
  highlightedId?: string | null;
  onHover: (comment: Comment | null, leavingId?: string) => void;
  onSelect: (comment: Comment) => void;
}

export const CommentPins: React.FC<CommentPinsProps> = ({
  comments,
  duration,
  highlightedId,
  onHover,
  onSelect,
}) => (
  <div className="timeline-pins-rail">
    {comments.map((c) => {
      const pct =
        duration > 0 ? Math.max(1, Math.min(99, (c.timestamp_sec / duration) * 100)) : 0;
      const isHighlighted = highlightedId === c.id;
      const authorLabel = c.author_nickname?.trim() || formatAddress(c.author, 'ANON');
      return (
        <button
          key={c.id}
          type="button"
          className={`timeline-comment-pin ${isHighlighted ? 'active' : ''}`}
          style={{ left: `${pct}%` }}
          onMouseEnter={() => onHover(c)}
          onMouseLeave={() => onHover(null, c.id)}
          onClick={(e) => {
            e.stopPropagation();
            onSelect(c);
          }}
          aria-label={`Comment at ${formatDuration(c.timestamp_sec)} by ${authorLabel}`}
        >
          {c.author_avatar ? (
            <img src={c.author_avatar} alt="" className="timeline-pin-avatar" />
          ) : (
            <span className="timeline-pin-dot" />
          )}
        </button>
      );
    })}
  </div>
);

export interface LiveCommentBannerProps {
  comment: Comment | null;
  onJump: (sec: number) => void;
}

export const LiveCommentBanner: React.FC<LiveCommentBannerProps> = ({ comment, onJump }) => {
  if (!comment) return null;
  const authorLabel = comment.author_nickname?.trim() || formatAddress(comment.author, 'ANON');
  return (
    <div className="timeline-live-comment-banner">
      <button
        type="button"
        className="timeline-comment-time-badge"
        onClick={() => onJump(comment.timestamp_sec)}
      >
        @{formatDuration(comment.timestamp_sec)}
      </button>
      <button
        type="button"
        className="timeline-comment-author"
        onClick={() => navigateToCreator(comment.author)}
      >
        {authorLabel}
      </button>
      <span className="timeline-comment-body">{comment.body}</span>
    </div>
  );
};

export interface CommentComposerProps {
  className?: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  targetSec: number;
  locked: boolean;
  onToggleLock: () => void;
  onAutoLock: () => void;
  disabled?: boolean;
  placeholderPrefix?: string;
  submitTooltip?: string;
}

export const CommentComposer: React.FC<CommentComposerProps> = ({
  className = 'timeline-composer',
  value,
  onChange,
  onSubmit,
  targetSec,
  locked,
  onToggleLock,
  onAutoLock,
  disabled = false,
  placeholderPrefix = 'Comment at',
  submitTooltip,
}) => {
  const sendBtn = (
    <button
      type="submit"
      className="timeline-composer-send"
      disabled={disabled || !value.trim()}
      aria-label="Post timed comment"
    >
      <Send size={12} />
    </button>
  );

  return (
    <form className={className} onSubmit={onSubmit}>
      <Tooltip title="Lock or unlock comment timestamp">
        <button
          type="button"
          className={`timeline-timestamp-lock ${locked ? 'locked' : ''}`}
          onClick={onToggleLock}
        >
          <Clock size={11} />
          <span>@{formatDuration(targetSec)}</span>
        </button>
      </Tooltip>

      <input
        type="text"
        className="timeline-composer-input"
        placeholder={`${placeholderPrefix} @${formatDuration(targetSec)}…`}
        value={value}
        onFocus={() => {
          if (!locked) onAutoLock();
        }}
        onChange={(e) => onChange(e.target.value)}
        maxLength={280}
      />

      {submitTooltip ? <Tooltip title={submitTooltip}>{sendBtn}</Tooltip> : sendBtn}
    </form>
  );
};
