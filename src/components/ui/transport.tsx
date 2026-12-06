import React from 'react';
import { Pause, Play, Repeat, SkipBack, Square } from 'lucide-react';
import { Tooltip } from './tooltip';
import { clock } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface TransportProps {
  isPlaying: boolean;
  loop: boolean;
  currentTime: number;
  duration: number;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  hasSelection?: boolean;
  ariaLabel?: string;
  playGuideAnchor?: string;
  formatTime?: (seconds: number) => string;
  showTime?: boolean;
  className?: string;
  extraControls?: React.ReactNode;
}

export const Transport: React.FC<TransportProps> = ({
  isPlaying,
  loop,
  currentTime,
  duration,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  hasSelection = false,
  ariaLabel = 'Master Transport',
  playGuideAnchor,
  formatTime = clock,
  showTime = true,
  className,
  extraControls,
}) => (
  <div
    className={cn('editor-transport-deck', isPlaying && 'is-playing', className)}
    role="group"
    aria-label={ariaLabel}
  >
    <div className="editor-transport-controls">
      <Tooltip title="Back to Start" description="Jump to the start of the timeline" shortcut="0">
        <button
          type="button"
          className="editor-transport-btn editor-transport-rtz-btn"
          onClick={onReturnToZero}
          aria-label="Back to start"
        >
          <SkipBack size={12} />
        </button>
      </Tooltip>

      <Tooltip
        title={isPlaying ? 'Pause' : 'Play'}
        description={isPlaying ? 'Pause playback' : 'Start playback'}
        shortcut="Space"
      >
        <button
          type="button"
          data-guide={playGuideAnchor}
          className={cn('editor-transport-play-btn', isPlaying && 'active')}
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <Pause size={13} /> : <Play size={13} className="play-icon-nudge" />}
          <span className="editor-transport-play-label">{isPlaying ? 'PAUSE' : 'PLAY'}</span>
        </button>
      </Tooltip>

      <Tooltip title="Stop" description="Stop playback and jump to the start">
        <button
          type="button"
          className="editor-transport-btn editor-transport-stop-btn"
          onClick={onStop}
          aria-label="Stop"
        >
          <Square size={11} />
        </button>
      </Tooltip>

      <Tooltip
        title="Loop"
        description={hasSelection ? 'Loop active timeline region (A-B)' : 'Loop full timeline'}
        shortcut="L"
      >
        <button
          type="button"
          className={cn('editor-transport-btn', loop && 'active')}
          onClick={onToggleLoop}
          aria-label="Toggle Loop"
        >
          <Repeat size={12} />
        </button>
      </Tooltip>

      {extraControls}
    </div>

    {showTime && (
      <div className={cn('editor-header-time', isPlaying && 'playing')} aria-label="Playback time">
        <span className="editor-header-time-current">{formatTime(currentTime)}</span>
        <span className="editor-header-time-sep">/</span>
        <span className="editor-header-time-total">{formatTime(duration)}</span>
      </div>
    )}
  </div>
);
