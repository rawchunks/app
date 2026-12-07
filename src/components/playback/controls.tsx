import React from 'react';
import {
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { store, type RepeatMode } from '@/lib/store';

export function nextRepeatMode(current: RepeatMode): RepeatMode {
  return current === 'off' ? 'all' : current === 'all' ? 'one' : 'off';
}

export function repeatTitle(mode: RepeatMode): string {
  return mode === 'one' ? 'Repeat One' : mode === 'all' ? 'Repeat Context' : 'Repeat Off';
}

export interface TransportControlsProps {
  variant: 'player' | 'song';
  isPlaying: boolean;
  disabled?: boolean;
  skipDisabled?: boolean;
  shuffle?: boolean;
  repeatMode?: RepeatMode;
  onPlayToggle: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onToggleShuffle?: () => void;
  onCycleRepeat?: () => void;
}

export const TransportControls: React.FC<TransportControlsProps> = ({
  variant,
  isPlaying,
  disabled = false,
  skipDisabled = false,
  shuffle = false,
  repeatMode = 'off',
  onPlayToggle,
  onPrevious = () => void store.playPreviousTrack(),
  onNext = () => void store.playNextTrack(),
  onToggleShuffle = () => store.setShuffle(!shuffle),
  onCycleRepeat = () => store.setRepeatMode(nextRepeatMode(repeatMode)),
}) => {
  if (variant === 'song') {
    return (
      <div className="song-console-transport-btns">
        <Tooltip title={shuffle ? 'Shuffle: ON' : 'Shuffle: OFF'} position="top">
          <button
            type="button"
            className={`song-console-btn ${shuffle ? 'active' : ''}`}
            onClick={onToggleShuffle}
            aria-label="Shuffle"
            aria-pressed={shuffle}
          >
            <Shuffle size={13} />
          </button>
        </Tooltip>

        <Tooltip title="Previous" shortcut="SHIFT+←" position="top">
          <button
            type="button"
            className="song-console-btn"
            onClick={onPrevious}
            aria-label="Previous track"
          >
            <SkipBack size={14} />
          </button>
        </Tooltip>

        <Tooltip title={isPlaying ? 'Pause' : 'Play'} shortcut="SPACE" position="top">
          <button
            type="button"
            className={`song-console-play ${isPlaying ? 'active' : ''}`}
            onClick={onPlayToggle}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <Pause size={15} /> : <Play size={15} />}
          </button>
        </Tooltip>

        <Tooltip title="Next" shortcut="SHIFT+→" position="top">
          <button
            type="button"
            className="song-console-btn"
            onClick={onNext}
            aria-label="Next track"
          >
            <SkipForward size={14} />
          </button>
        </Tooltip>

        <Tooltip title={repeatTitle(repeatMode)} position="top">
          <button
            type="button"
            className={`song-console-btn ${repeatMode !== 'off' ? 'active' : ''}`}
            onClick={onCycleRepeat}
            aria-label="Repeat"
          >
            {repeatMode === 'one' ? <Repeat1 size={13} /> : <Repeat size={13} />}
          </button>
        </Tooltip>
      </div>
    );
  }

  return (
    <>
      <Tooltip title="Previous" shortcut="SHIFT+←" position="top">
        <Button
          size="xs"
          variant="ghost"
          className="player-skip-btn"
          aria-label="Previous"
          disabled={skipDisabled}
          onClick={onPrevious}
        >
          <SkipBack size={13} />
        </Button>
      </Tooltip>

      <Tooltip title={isPlaying ? 'Pause' : 'Play'} shortcut="SPACE" position="top">
        <Button
          size="sm"
          variant={isPlaying ? 'secondary' : 'primary'}
          onClick={onPlayToggle}
          className="player-play-btn"
          disabled={disabled}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <Pause size={14} /> : <Play size={14} />}
        </Button>
      </Tooltip>

      <Tooltip title="Next" shortcut="SHIFT+→" position="top">
        <Button
          size="xs"
          variant="ghost"
          className="player-skip-btn"
          aria-label="Next"
          disabled={skipDisabled}
          onClick={onNext}
        >
          <SkipForward size={13} />
        </Button>
      </Tooltip>
    </>
  );
};

export interface VolumeControlProps {
  variant: 'player' | 'song';
  volume: number;
  muted: boolean;
}

export const VolumeControl: React.FC<VolumeControlProps> = ({ variant, volume, muted }) => {
  const effectiveVolume = muted ? 0 : volume;
  const wrapClass = variant === 'song' ? 'song-console-volume' : 'player-volume-wrap';
  const btnClass = variant === 'song' ? 'song-console-btn' : 'player-mute-btn';

  return (
    <div className={wrapClass}>
      <Tooltip title={muted ? 'Unmute' : 'Mute'} shortcut="M" position="top">
        <button
          type="button"
          className={btnClass}
          onClick={() => store.toggleMuted()}
          aria-label={muted ? 'Unmute' : 'Mute'}
        >
          {muted || volume === 0 ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>
      </Tooltip>
      <div className="cyber-slider-track">
        <input
          type="range"
          aria-label="Volume"
          aria-valuetext={`${Math.round(effectiveVolume * 100)}%`}
          min={0}
          max={1}
          step={0.05}
          value={effectiveVolume}
          onChange={(e) => store.setVolume(parseFloat(e.target.value))}
          className="cyber-slider-input"
          style={
            {
              '--slider-color': 'var(--primary)',
              '--slider-pct': `${effectiveVolume * 100}%`,
            } as React.CSSProperties
          }
        />
      </div>
    </div>
  );
};
