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
  pill?: boolean;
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
  pill = false,
}) => {
  const baseClass = pill
    ? 'deck-sync-pill'
    : compact
      ? 'toolbox-lyrics-unified-icon'
      : 'lyrics-modal-sync-badge';
  const iconSize = pill ? 11 : compact ? 13 : 12;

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
          {(!compact || pill) && <span>{text}</span>}
        </span>
      </Tooltip>
    );
  }

  if (isDirty && hasLyricsText && onAlign) {
    return (
      <Tooltip title="Re-sync lyrics to timeline">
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
          {(!compact || pill) && <span>SYNC</span>}
        </button>
      </Tooltip>
    );
  }

  if (hasAlignedLines) {
    return (
      <Tooltip title="Synced with vocals — click to re-align">
        {onAlign && hasLyricsText ? (
          <button
            type="button"
            className={`${baseClass} is-synced`}
            aria-label="Lyrics synced"
            onClick={(e) => {
              e.stopPropagation();
              onAlign(lyrics);
            }}
          >
            <span className="deck-sync-dot" aria-hidden="true" />
            {(!compact || pill) && <span>SYNC</span>}
            {!pill && !compact && <CheckCircle2 size={iconSize} />}
          </button>
        ) : (
          <span
            className={`${baseClass} is-synced`}
            aria-label="Lyrics synced"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="deck-sync-dot" aria-hidden="true" />
            {(!compact || pill) && <span>SYNC</span>}
          </span>
        )}
      </Tooltip>
    );
  }

  if (hasLyricsText && onAlign) {
    return (
      <Tooltip title="Sync lyrics to audio">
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
          {(!compact || pill) && <span>SYNC</span>}
        </button>
      </Tooltip>
    );
  }

  if (hasLyricsText) {
    return (
      <Tooltip title="Lyrics loaded">
        <span
          className={`${baseClass} is-synced`}
          aria-label="Lyrics synced"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="deck-sync-dot" aria-hidden="true" />
          {(!compact || pill) && <span>SYNC</span>}
        </span>
      </Tooltip>
    );
  }

  if (!onExtract) return null;

  return (
    <Tooltip title="Transcribe lyrics from vocals">
      <button
        type="button"
        className={`${baseClass} is-extract`}
        onClick={(e) => {
          e.stopPropagation();
          onExtract();
        }}
        aria-label="Extract lyrics"
      >
        <span className="deck-sync-dot is-cyan" aria-hidden="true" />
        {(!compact || pill) && <span>SYNC</span>}
      </button>
    </Tooltip>
  );
};
