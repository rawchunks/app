import React from 'react';
import { ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { CommentComposer } from '@/components/songs/comments';
import { address as formatAddress, duration as formatDuration } from '@/lib/format';
import { navigateToCreator } from '@/lib/routes';
import type { Comment } from '@/lib/schema';

export interface NotesPaneProps {
  comments: readonly Comment[];
  notesListRef: React.RefObject<HTMLDivElement | null>;
  page: number;
  pageSize: number;
  onPageChange: React.Dispatch<React.SetStateAction<number>>;
  readAddress?: string | null;
  commentBody: string;
  onCommentBodyChange: (value: string) => void;
  onSubmitComment: (e: React.FormEvent) => void;
  targetCommentSec: number;
  locked: boolean;
  onToggleLock: () => void;
  onAutoLock: () => void;
  isPosting: boolean;
  onJump: (sec: number) => void;
  onDelete: (id: string) => Promise<unknown>;
}

export const NotesPane: React.FC<NotesPaneProps> = ({
  comments,
  notesListRef,
  page,
  pageSize,
  onPageChange,
  readAddress,
  commentBody,
  onCommentBodyChange,
  onSubmitComment,
  targetCommentSec,
  locked,
  onToggleLock,
  onAutoLock,
  isPosting,
  onJump,
  onDelete,
}) => {
  const totalPages = Math.max(1, Math.ceil(comments.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const visibleComments = comments.slice(safePage * pageSize, (safePage + 1) * pageSize);

  return (
    <div className="song-notes-pane">
      <CommentComposer
        className="song-notes-composer"
        value={commentBody}
        onChange={onCommentBodyChange}
        onSubmit={onSubmitComment}
        targetSec={targetCommentSec}
        locked={locked}
        onToggleLock={onToggleLock}
        onAutoLock={onAutoLock}
        disabled={isPosting}
        placeholderPrefix="Note at"
        submitTooltip="Post note"
      />

      <div ref={notesListRef} className="song-notes-list">
        {comments.length === 0 ? (
          <div className="song-companion-empty">
            <span>Drop a timestamped note along the waveform.</span>
          </div>
        ) : (
          visibleComments.map((c) => {
            const authorLabel = c.author_nickname?.trim() || formatAddress(c.author, 'ANON');
            const isOwner = Boolean(
              readAddress && c.author.toLowerCase() === readAddress.toLowerCase(),
            );
            return (
              <div key={c.id} className="song-note-row">
                <button
                  type="button"
                  className="timeline-comment-time-badge"
                  onClick={() => onJump(c.timestamp_sec)}
                >
                  @{formatDuration(c.timestamp_sec)}
                </button>
                <div className="song-note-copy">
                  <button
                    type="button"
                    className="timeline-comment-author"
                    onClick={() => navigateToCreator(c.author)}
                  >
                    {authorLabel}
                  </button>
                  <span className="song-note-text">{c.body}</span>
                </div>
                {isOwner && (
                  <Tooltip title="Delete note">
                    <button
                      type="button"
                      className="timeline-comment-del-btn"
                      onClick={() => void onDelete(c.id)}
                      aria-label="Delete comment"
                    >
                      <Trash2 size={11} />
                    </button>
                  </Tooltip>
                )}
              </div>
            );
          })
        )}
      </div>

      {totalPages > 1 && (
        <div className="queue-pager">
          <button
            type="button"
            className="queue-icon-btn"
            disabled={safePage <= 0}
            onClick={() => onPageChange((p) => Math.max(0, p - 1))}
            aria-label="Previous notes page"
          >
            <ChevronLeft size={13} />
          </button>
          <span className="queue-pager-info">
            {safePage + 1} / {totalPages}
          </span>
          <button
            type="button"
            className="queue-icon-btn"
            disabled={safePage >= totalPages - 1}
            onClick={() => onPageChange((p) => Math.min(totalPages - 1, p + 1))}
            aria-label="Next notes page"
          >
            <ChevronRight size={13} />
          </button>
        </div>
      )}
    </div>
  );
};
