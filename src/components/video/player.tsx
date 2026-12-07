import React from 'react';
import { Clapperboard, Download, Layers, Loader2, Maximize2, Mic, RefreshCw, Sliders } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { clock as formatClock, duration as formatTime } from '@/lib/format';
import type { Song } from '@/lib/schema';
import type { Score, Section, Shot } from '@/lib/video/types';
import { Stage, Takes } from './controls';
import { shotNumber, shotVisualStatus, type MobilePane, type RailTab } from './meta';

export interface PlayerProps {
  song: Song;
  score: Score | null;
  hasPlan: boolean;
  isPlanning: boolean;
  playing: boolean;
  stageView: 'full' | 'shot';
  railTab: RailTab;
  readyCount: number;
  failedCount: number;
  allShotsReady: boolean;
  masterVideoUrl: string | null;
  selectedShot: Shot | null;
  stageShot: Shot | null;
  stageSection: Section | null;
  hasExpandableVisual: boolean;
  downloadingKey: string | null;
  slotARef: React.RefObject<HTMLVideoElement | null>;
  slotBRef: React.RefObject<HTMLVideoElement | null>;
  onTogglePlay: () => void;
  onSetStageView: (view: 'full' | 'shot') => void;
  onSeek: (sec: number) => void;
  onSelectTake: (shotId: string, takeId: string) => void;
  onRetryFailed: () => void;
  onDownloadShot: (shot: Shot) => void;
  onFocusPane: (pane: MobilePane) => void;
  onOpenCinema: () => void;
}

export const Player: React.FC<PlayerProps> = ({
  song,
  score,
  hasPlan,
  isPlanning,
  playing,
  stageView,
  railTab,
  readyCount,
  failedCount,
  allShotsReady,
  masterVideoUrl,
  selectedShot,
  stageShot,
  stageSection,
  hasExpandableVisual,
  downloadingKey,
  slotARef,
  slotBRef,
  onTogglePlay,
  onSetStageView,
  onSeek,
  onSelectTake,
  onRetryFailed,
  onDownloadShot,
  onFocusPane,
  onOpenCinema,
}) => (
  <div className="video-stage-shell">
    <Stage
      song={song}
      score={score}
      stageShot={stageShot}
      playing={playing}
      hasPlan={hasPlan}
      isPlanning={isPlanning}
      showIdleCta
      className="video-stage-media"
      ariaLabel={playing ? 'Pause video' : 'Play video'}
      slotARef={slotARef}
      slotBRef={slotBRef}
      onTogglePlay={onTogglePlay}
    />

    <div className="video-player-bar">
      <div className="video-player-bar-left">
        {(readyCount > 0 || masterVideoUrl) && selectedShot?.clipUrl && (
          <div className="video-source-toggle" role="group" aria-label="Playback Source">
            <Tooltip
              title={allShotsReady && masterVideoUrl ? 'Full Video' : 'Live Preview'}
              description="Play full song timeline"
            >
              <button
                type="button"
                className="video-seg-btn"
                aria-pressed={stageView === 'full'}
                onClick={() => onSetStageView('full')}
              >
                <Layers size={11} aria-hidden="true" />
                <span>{allShotsReady && masterVideoUrl ? 'Full' : 'Mix'}</span>
              </button>
            </Tooltip>
            <Tooltip
              title={`Shot ${shotNumber(selectedShot)}`}
              description="Preview selected shot only"
            >
              <button
                type="button"
                className="video-seg-btn"
                aria-pressed={stageView === 'shot'}
                onClick={() => {
                  onSetStageView('shot');
                  onSeek(selectedShot.startSec);
                }}
              >
                <Clapperboard size={11} aria-hidden="true" />
                <span>#{shotNumber(selectedShot)}</span>
              </button>
            </Tooltip>
          </div>
        )}

        {stageShot && <Takes shot={stageShot} onSelectTake={onSelectTake} />}

        {stageShot && (
          <div className="video-player-meta">
            <span
              className={`video-micro-ball is-${shotVisualStatus(stageShot)}`}
              aria-hidden="true"
            />
            <span className="video-shot-code">
              {stageSection?.label ?? 'Section'} · Shot {shotNumber(stageShot)}
            </span>
            <span className="video-shot-compact-pill">
              S{shotNumber(stageShot)} · {formatTime(stageShot.startSec)}
            </span>
            <span className="video-shot-span">
              {formatClock(stageShot.startSec)}–{formatClock(stageShot.endSec)}
            </span>
            {stageShot.lipSync && (
              <span className="video-sync-chip">
                <Mic size={10} /> SYNC
              </span>
            )}
          </div>
        )}
      </div>

      <div className="video-player-bar-right">
        {failedCount > 0 && (
          <Tooltip title={`Retry Failed (${failedCount})`} description="Re-render failed shots">
            <button
              type="button"
              className="video-mini-btn video-retry-btn"
              onClick={onRetryFailed}
              aria-label={`Retry ${failedCount} failed shots`}
            >
              <RefreshCw size={12} />
              <span className="video-btn-label">Retry</span>
              <span className="video-btn-count">{failedCount}</span>
            </button>
          </Tooltip>
        )}
        {stageShot?.clipUrl && railTab !== 'shot' && (
          <Tooltip
            title={`Download Shot ${shotNumber(stageShot)}`}
            description="Download this shot's rendered MP4 clip"
          >
            <button
              type="button"
              className="video-icon-btn"
              disabled={downloadingKey !== null}
              onClick={() => onDownloadShot(stageShot)}
              aria-label={`Download Shot ${shotNumber(stageShot)} MP4`}
            >
              {downloadingKey === stageShot.id ? (
                <Loader2 size={12} className="video-spin" />
              ) : (
                <Download size={12} />
              )}
            </button>
          </Tooltip>
        )}
        {selectedShot && (
          <Tooltip title="Edit Shot" description="Open shot inspector">
            <button
              type="button"
              className="video-mini-btn"
              onClick={() => onFocusPane('shot')}
              aria-label="Edit selected shot"
            >
              <Sliders size={12} />
              <span className="video-btn-label">Edit</span>
            </button>
          </Tooltip>
        )}
        <Tooltip title="Expand Cinema" description="Open cinema viewer" shortcut="F">
          <button
            type="button"
            className="video-mini-btn video-expand-btn"
            disabled={!hasExpandableVisual}
            onClick={onOpenCinema}
            aria-label="Expand video fullscreen"
          >
            <Maximize2 size={12} />
            <span className="video-btn-label">Expand</span>
          </button>
        </Tooltip>
      </div>
    </div>
  </div>
);
