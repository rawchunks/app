import React, { useEffect, useMemo, useRef } from 'react';
import {
  FilePenLine,
  GitCommit,
  Loader2,
  Redo2,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  Undo2,
} from 'lucide-react';
import { computeRulerTicks } from '@/components/wave/geometry';
import { Tooltip } from '@/components/ui/tooltip';
import { dawEngine } from '@/lib/daw/engine';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { useDawStore } from '@/lib/daw/store';
import { mmss } from '@/lib/format';
import type { Risk } from '@/lib/schema';

export interface BoardPlayheadLineProps {
  totalDuration: number;
  showCap?: boolean;
}

export const BoardPlayheadLine: React.FC<BoardPlayheadLineProps> = ({
  totalDuration,
  showCap = false,
}) => {
  const lineRef = useRef<HTMLDivElement>(null);
  const initialPlayhead = useDawStore.getState().playhead;
  const initialPct =
    totalDuration > 0 ? Math.max(0, Math.min(100, (initialPlayhead / totalDuration) * 100)) : 0;

  useEffect(() => {
    const updateLine = (playhead: number) => {
      if (!lineRef.current) return;
      const pct = totalDuration > 0 ? Math.max(0, Math.min(100, (playhead / totalDuration) * 100)) : 0;
      lineRef.current.style.setProperty('--pos-pct', `${pct}%`);
    };
    updateLine(useDawStore.getState().playhead);
    return useDawStore.subscribe((state, prevState) => {
      if (state.playhead !== prevState.playhead) {
        updateLine(state.playhead);
      }
    });
  }, [totalDuration]);

  return (
    <div
      ref={lineRef}
      className="board-playhead-line"
      style={{ '--pos-pct': `${initialPct}%` } as React.CSSProperties}
    >
      {showCap && <div className="board-playhead-cap" />}
    </div>
  );
};

export interface BoardRulerProps {
  totalDuration: number;
  laneWidth: number;
  selectedTrackId: string;
  laneTrackIds: readonly string[];
}

export const BoardRuler: React.FC<BoardRulerProps> = ({
  totalDuration,
  laneWidth,
  selectedTrackId,
  laneTrackIds,
}) => {
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const isScrubbingRef = useRef(false);

  const rulerTicks = useMemo(
    () => computeRulerTicks(totalDuration, laneWidth),
    [totalDuration, laneWidth],
  );

  const scrubAtClientX = (el: HTMLElement, clientX: number, startIfPaused = false) => {
    const rect = el.getBoundingClientRect();
    const clickX = clientX - rect.left;
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, clickX / rect.width)) : 0;
    const targetTime = ratio * totalDuration;
    if (startIfPaused) {
      if (laneTrackIds.includes(selectedTrackId)) {
        setPlayhead(targetTime, true);
        dawEngine.auditionTrack(selectedTrackId, targetTime);
      } else {
        dawEngine.stopAuditionTake(true);
        dawEngine.seek(targetTime);
        setPlayhead(targetTime, true);
        void dawEngine.startTransport(false);
      }
    } else {
      dawEngine.seek(targetTime);
      setPlayhead(targetTime, true);
    }
  };

  return (
    <div className="board-ruler-row">
      <div
        className="board-ruler-timeline"
        onClick={(e) => scrubAtClientX(e.currentTarget, e.clientX, true)}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          isScrubbingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          scrubAtClientX(e.currentTarget, e.clientX, false);
        }}
        onPointerMove={(e) => {
          if (!isScrubbingRef.current) return;
          scrubAtClientX(e.currentTarget, e.clientX, false);
        }}
        onPointerUp={(e) => {
          if (!isScrubbingRef.current) return;
          isScrubbingRef.current = false;
          e.currentTarget.releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={() => {
          isScrubbingRef.current = false;
        }}
      >
        <div className="board-ruler-ticks">
          {rulerTicks.map(({ sec, posPct, isEnd }) => (
            <div
              key={sec}
              className={`board-ruler-marker${isEnd ? ' is-end' : ''}`}
              style={{ '--pos-pct': `${posPct}%` } as React.CSSProperties}
            >
              <span>{mmss(sec)}</span>
            </div>
          ))}
        </div>

        <BoardPlayheadLine totalDuration={totalDuration} showCap />
      </div>
    </div>
  );
};

export interface StageUtilitiesProps {
  totalDuration: number;
  isManualSelection: boolean;
  canShowCanvas: boolean;
  isCanvasOpen: boolean;
  onToggleCanvas: () => void;
  onStartManualSelection: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onOpenCheckModal?: () => void;
  checkRisk?: Risk | null;
  isCheckingOriginality?: boolean;
  onOpenCommitModal?: () => void;
}

export const StageUtilities: React.FC<StageUtilitiesProps> = ({
  totalDuration,
  isManualSelection,
  canShowCanvas,
  isCanvasOpen,
  onToggleCanvas,
  onStartManualSelection,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onOpenCheckModal,
  checkRisk = null,
  isCheckingOriginality = false,
  onOpenCommitModal,
}) => {
  const sculptMode = useDawStore((s) => s.sculptMode);
  const setSculptMode = useDawStore((s) => s.setSculptMode);

  return (
    <div className="board-focus-utilities" onClick={(e) => e.stopPropagation()}>
      {!isManualSelection && (
        <Tooltip
          title="Select Section"
          description="Drop a section selector at the playhead or drag horizontally anywhere on the lane"
        >
          <button
            type="button"
            className="board-transport-btn board-section-trigger"
            data-guide="board.section"
            aria-label="Select Section"
            onClick={() => {
              onStartManualSelection();
              const currentPlayhead = useDawStore.getState().playhead;
              const start = Math.max(0, Math.min(currentPlayhead, Math.max(0, totalDuration - 5)));
              const end = Math.min(totalDuration, Math.max(start + 5, start + 15));
              useDawStore.getState().setSelection({ start, end });
            }}
          >
            <Scissors size={11} />
            <span className="board-btn-label">SECTION</span>
          </button>
        </Tooltip>
      )}

      <Tooltip
        title={
          sculptMode === 'granular'
            ? 'Wave Mode: Granular (Spiky)'
            : 'Wave Mode: Smooth Curve (Timer)'
        }
        description="Switch wave sculpting between Granular Peak Mode and Smooth Time-Envelope Mode"
      >
        <div
          data-guide="board.sculpt-mode"
          className="wave-rocker-switch"
          role="radiogroup"
          aria-label="Wave sculpt mode"
        >
          <button
            type="button"
            role="radio"
            className={`rocker-half rocker-left ${sculptMode === 'granular' ? 'is-pressed' : 'is-raised'}`}
            aria-checked={sculptMode === 'granular'}
            aria-label="Granular wave mode"
            onClick={() => setSculptMode('granular')}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M1.5 8h2l1.8-4.5 2.4 9 2.4-7 1.7 2.5h2.7" />
            </svg>
          </button>
          <button
            type="button"
            role="radio"
            className={`rocker-half rocker-right ${sculptMode === 'curve' ? 'is-pressed' : 'is-raised'}`}
            aria-checked={sculptMode === 'curve'}
            aria-label="Smooth curve timer mode"
            onClick={() => setSculptMode('curve')}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="8" cy="8.8" r="5.5" />
              <path d="M6.2 1.6h3.6M8 1.6v1.7M8 8.8V5.8M8 8.8l2.2 1.5" />
            </svg>
          </button>
        </div>
      </Tooltip>

      {canShowCanvas && (
        <Tooltip
          title="Song Lyrics Document"
          description="Open or hide the general song lyrics sheet"
        >
          <button
            type="button"
            className={`board-transport-btn board-canvas-toggle ${isCanvasOpen ? 'active' : ''}`}
            aria-pressed={isCanvasOpen || undefined}
            aria-label={isCanvasOpen ? 'Hide Song Lyrics Document' : 'Open Song Lyrics Document'}
            onClick={onToggleCanvas}
          >
            <FilePenLine size={13} />
          </button>
        </Tooltip>
      )}

      <span data-guide="board.undo-redo" tabIndex={-1} aria-label="Undo and redo" className="guide-control-group">
        {onUndo && (
          <Tooltip title="Undo" description="Revert immediately-prior edit" shortcut={shortcutLabel('Z')}>
            <button
              type="button"
              className="board-transport-btn"
              disabled={!canUndo}
              aria-label="Undo"
              onClick={onUndo}
            >
              <Undo2 size={12} />
            </button>
          </Tooltip>
        )}

        {onRedo && (
          <Tooltip title="Redo" description="Restore immediately-prior reverted edit" shortcut={shortcutLabel('Z', true)}>
            <button
              type="button"
              className="board-transport-btn"
              disabled={!canRedo}
              aria-label="Redo"
              onClick={onRedo}
            >
              <Redo2 size={12} />
            </button>
          </Tooltip>
        )}
      </span>

      {onOpenCheckModal && (
        <Tooltip
          title="Check Similarity"
          description={
            isCheckingOriginality
              ? 'Scanning commercial catalog…'
              : checkRisk === 'clear'
                ? 'No matches found · View report'
                : checkRisk === 'caution'
                  ? 'Overlap found · Compare sections'
                  : checkRisk === 'match'
                    ? 'High similarity match · Compare sections'
                    : 'Compare against commercial releases'
          }
        >
          <button
            type="button"
            className={`board-transport-btn board-check-btn ${
              isCheckingOriginality
                ? 'board-transport-btn-accent'
                : checkRisk === 'clear'
                  ? 'board-check-clear'
                  : checkRisk === 'caution'
                    ? 'board-transport-btn-warning'
                    : checkRisk === 'match'
                      ? 'board-transport-btn-danger'
                      : ''
            }`.trim()}
            aria-label="Check Similarity"
            onClick={onOpenCheckModal}
          >
            {isCheckingOriginality ? (
              <Loader2 size={12} className="song-spin" />
            ) : checkRisk === 'caution' || checkRisk === 'match' ? (
              <ShieldAlert size={12} />
            ) : (
              <ShieldCheck size={12} />
            )}
          </button>
        </Tooltip>
      )}

      {onOpenCommitModal && (
        <Tooltip
          title="Commit Snapshot"
          description="Save a milestone snapshot of the current arrangement"
          shortcut={shortcutLabel('S')}
        >
          <button
            type="button"
            className="board-transport-btn board-commit-btn"
            data-guide="board.commit"
            aria-label="Commit Snapshot"
            onClick={onOpenCommitModal}
          >
            <GitCommit size={12} />
            <span className="board-btn-label">COMMIT</span>
          </button>
        </Tooltip>
      )}
    </div>
  );
};
