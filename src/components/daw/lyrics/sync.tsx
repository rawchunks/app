import React from 'react';
import { CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';

export interface LyricsSyncProps {
  isTranscribing: boolean;
  isAligning: boolean;
  hasAlignedLines: boolean;
  hasLyricsText: boolean;
  isDirty: boolean;
  onExtract?: () => void;
  onAlign?: (customLyrics?: string) => void;
  lyrics?: string;
  compact?: boolean;
}

export const LyricsSync: React.FC<LyricsSyncProps> = ({
  isTranscribing,
  isAligning,
  hasAlignedLines,
  hasLyricsText,
  isDirty,
  onExtract,
  onAlign,
  lyrics,
  compact = false,
}) => {
  const baseClass = compact ? 'toolbox-lyrics-unified-icon' : 'lyrics-modal-sync-badge';
  const iconSize = compact ? 13 : 12;

  if (isTranscribing || isAligning) {
    const label = isTranscribing ? 'Extracting lyrics...' : 'Syncing lyrics...';
    const text = isTranscribing ? 'EXTRACTING' : 'SYNCING';
    return (
      <Tooltip title={label}>
        <span
          className={`${baseClass} is-loading`}
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
        >
          <Loader2 size={iconSize} className="toolbox-spin-icon" />
          {!compact && <span>{text}</span>}
        </span>
      </Tooltip>
    );
  }

  if (isDirty && hasLyricsText && onAlign) {
    return (
      <Tooltip title="Re-sync lyrics">
        <button
          type="button"
          className={`${baseClass} is-extract`}
          onClick={(e) => {
            e.stopPropagation();
            onAlign(lyrics);
          }}
          aria-label="Re-sync lyrics"
        >
          <RefreshCw size={iconSize} />
          {!compact && <span>SYNC</span>}
        </button>
      </Tooltip>
    );
  }

  if (hasAlignedLines) {
    return (
      <Tooltip title="Synced">
        <span
          className={`${baseClass} is-synced`}
          aria-label="Lyrics synced"
          onClick={(e) => e.stopPropagation()}
        >
          <CheckCircle2 size={iconSize} />
          {!compact && <span>SYNCED</span>}
        </span>
      </Tooltip>
    );
  }

  if (hasLyricsText && onAlign) {
    return (
      <Tooltip title="Sync lyrics">
        <button
          type="button"
          className={`${baseClass} is-extract`}
          onClick={(e) => {
            e.stopPropagation();
            onAlign(lyrics);
          }}
          aria-label="Sync lyrics"
        >
          <RefreshCw size={iconSize} />
          {!compact && <span>SYNC</span>}
        </button>
      </Tooltip>
    );
  }

  if (hasLyricsText) {
    return (
      <Tooltip title="Synced">
        <span
          className={`${baseClass} is-synced`}
          aria-label="Lyrics synced"
          onClick={(e) => e.stopPropagation()}
        >
          <CheckCircle2 size={iconSize} />
          {!compact && <span>SYNCED</span>}
        </span>
      </Tooltip>
    );
  }

  if (!onExtract) return null;

  return (
    <Tooltip title="Extract lyrics">
      <button
        type="button"
        className={`${baseClass} is-extract`}
        onClick={(e) => {
          e.stopPropagation();
          onExtract();
        }}
        aria-label="Extract lyrics"
      >
        {compact ? (
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 5v6M6 3v10M9 6v4" />
            <path d="M12 4h2M12 8h2M12 12h2" />
          </svg>
        ) : (
          <span>EXTRACT</span>
        )}
      </button>
    </Tooltip>
  );
};
