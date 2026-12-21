import React from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { Transport } from '@/components/ui/transport';
import { Preview } from '@/components/wave/preview';
import { useScrub } from '@/hooks/use-scrub';
import { clock as formatClock } from '@/lib/format';
import type { Song } from '@/lib/schema';
import type { Shot } from '@/lib/video/types';
import { Stage } from '../controls';
import { shotNumber } from '../meta';

export interface CinemaModalProps {
  isOpen: boolean;
  onClose: () => void;
  song: Song;
  selectedShot: Shot | null;
  stageShot: Shot | null;
  stageView: 'full' | 'shot';
  playing: boolean;
  loop: boolean;
  displayTime: number;
  durationSec: number;
  isNativeFullscreen: boolean;
  cinemaShellRef: React.RefObject<HTMLDivElement | null>;
  cinemaSlotARef: React.RefObject<HTMLVideoElement | null>;
  cinemaSlotBRef: React.RefObject<HTMLVideoElement | null>;
  cinemaPlayheadRef: React.RefObject<HTMLDivElement | null>;
  onToggleNativeFullscreen: () => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  onScrubSeek: (sec: number) => void;
}

export const CinemaModal: React.FC<CinemaModalProps> = ({
  isOpen,
  onClose,
  song,
  selectedShot,
  stageShot,
  stageView,
  playing,
  loop,
  displayTime,
  durationSec,
  isNativeFullscreen,
  cinemaShellRef,
  cinemaSlotARef,
  cinemaSlotBRef,
  cinemaPlayheadRef,
  onToggleNativeFullscreen,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  onScrubSeek,
}) => {
  const scrub = useScrub<HTMLDivElement>({
    duration: durationSec,
    currentTime: displayTime,
    onSeek: onScrubSeek,
    step: 1,
    coarseStep: 5,
  });

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`${song.title}${selectedShot && stageView === 'shot' ? ` · Shot ${shotNumber(selectedShot)}` : ''}`}
      headerMeta={
        <Tooltip title={isNativeFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'} shortcut="F">
          <button
            type="button"
            className="video-mini-btn"
            onClick={onToggleNativeFullscreen}
            aria-label={isNativeFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          >
            {isNativeFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            <span>{isNativeFullscreen ? 'Window' : 'Fullscreen'}</span>
          </button>
        </Tooltip>
      }
      size="xl"
      className="video-cinema-modal"
    >
      <div ref={cinemaShellRef} className="video-cinema-shell">
        <Stage
          song={song}
          stageShot={stageShot}
          playing={playing}
          className="video-cinema-stage"
          ariaLabel={playing ? 'Pause cinema playback' : 'Play cinema playback'}
          slotARef={cinemaSlotARef}
          slotBRef={cinemaSlotBRef}
          onTogglePlay={onTogglePlay}
        />

        <div className="video-cinema-foot">
          <Transport
            isPlaying={playing}
            loop={loop}
            currentTime={displayTime}
            duration={durationSec}
            onTogglePlay={onTogglePlay}
            onStop={onStop}
            onReturnToZero={onReturnToZero}
            onToggleLoop={onToggleLoop}
            ariaLabel="Cinema Transport"
          />

          <div
            ref={scrub.ref}
            className="video-cinema-scrub"
            aria-label="Cinema timeline scrubber"
            aria-valuetext={formatClock(displayTime)}
            {...scrub.ariaProps}
            {...scrub.handlers}
          >
            <Preview
              audioUrl={song.url}
              songId={song.id}
              timelineDuration={durationSec}
              progress={durationSec > 0 ? displayTime / durationSec : 0}
              showPlayhead={false}
              height={36}
              className="video-wave-canvas"
            />
            <div ref={cinemaPlayheadRef} className="video-playhead" aria-hidden="true" />
          </div>
        </div>
      </div>
    </Modal>
  );
};
