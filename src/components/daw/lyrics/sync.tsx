import React from 'react';
import { CheckCircle2, Loader2, RefreshCw, Sparkles } from 'lucide-react';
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
  pill = false,
}) => {
  const baseClass = pill ? 'deck-sync-pill' : 'lyrics-modal-sync-badge';
  const iconSize = pill ? 11 : 12;

  if (isTranscribing || isAligning) {
    const label = isTranscribing ? 'Transcribing lyrics...' : 'Aligning lyrics...';
    const text = isTranscribing ? 'TRANSCRIBING...' : 'ALIGNING...';
    return (
      <Tooltip title={label}>
        <span
          className={`${baseClass} is-loading`}
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
        >
          <Loader2 size={iconSize} className="toolbox-spin-icon" />
          <span>{text}</span>
        </span>
      </Tooltip>
    );
  }

  const renderTranscribeBtn = (primary: boolean) => {
    if (!onExtract) return null;
    return (
      <Tooltip title="Transcribe lyrics and word timestamps from vocals">
        <button
          type="button"
          className={`${baseClass} ${primary ? 'is-extract' : 'is-secondary'}`}
          onClick={(e) => {
            e.stopPropagation();
            onExtract();
          }}
          aria-label="Transcribe lyrics"
        >
          {primary ? (
            <span className="deck-sync-dot is-cyan" aria-hidden="true" />
          ) : (
            <Sparkles size={iconSize} aria-hidden="true" />
          )}
          <span>TRANSCRIBE</span>
        </button>
      </Tooltip>
    );
  };

  const renderAlignBtn = (primary: boolean) => {
    if (!hasLyricsText || !onAlign) return null;
    return (
      <Tooltip title="Align edited lyrics text to vocal timestamps">
        <button
          type="button"
          className={`${baseClass} ${primary ? 'is-extract' : 'is-secondary'}`}
          onClick={(e) => {
            e.stopPropagation();
            onAlign(lyrics);
          }}
          aria-label="Align lyrics text"
        >
          <RefreshCw size={iconSize} aria-hidden="true" />
          <span>ALIGN TEXT</span>
        </button>
      </Tooltip>
    );
  };

  if (isDirty && hasLyricsText && (onAlign || onExtract)) {
    return (
      <span className="lyrics-sync-group">
        {renderAlignBtn(true)}
        {renderTranscribeBtn(!onAlign)}
      </span>
    );
  }

  if (hasAlignedLines) {
    return (
      <span className="lyrics-sync-group">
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
              <span>SYNC</span>
              {!pill && <CheckCircle2 size={iconSize} />}
            </button>
          ) : (
            <span
              className={`${baseClass} is-synced`}
              aria-label="Lyrics synced"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="deck-sync-dot" aria-hidden="true" />
              <span>SYNC</span>
            </span>
          )}
        </Tooltip>
        {renderTranscribeBtn(false)}
      </span>
    );
  }

  if (onExtract) {
    return (
      <span className="lyrics-sync-group">
        {renderTranscribeBtn(true)}
        {renderAlignBtn(false)}
      </span>
    );
  }

  if (hasLyricsText && onAlign) {
    return renderAlignBtn(true);
  }

  if (hasLyricsText) {
    return (
      <Tooltip title="Lyrics loaded — not yet synced to vocals">
        <span
          className={`${baseClass} is-unsynced`}
          aria-label="Lyrics not synced"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="deck-sync-dot is-amber" aria-hidden="true" />
          <span>UNSYNCED</span>
        </span>
      </Tooltip>
    );
  }

  return null;
};
