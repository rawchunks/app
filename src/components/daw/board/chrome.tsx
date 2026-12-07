import React, { useEffect, useMemo, useRef } from 'react';
import {
  FilePenLine,
  GitCommit,
  Loader2,
  Redo2,
  Repeat,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  Undo2,
} from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  attachChordsToSections,
  computeRulerTicks,
  layoutRulerPills,
  type RulerPillLayout,
} from '@/lib/daw/render/grid';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { formatTimecode } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import type { Risk } from '@/lib/schema';

export interface BoardPlayheadLineProps {
  totalDuration: number;
  viewStart?: number;
  viewEnd?: number;
  showCap?: boolean;
}

export const BoardPlayheadLine: React.FC<BoardPlayheadLineProps> = ({
  totalDuration,
  viewStart = 0,
  viewEnd,
  showCap = false,
}) => {
  const lineRef = useRef<HTMLDivElement>(null);
  const safeEnd = viewEnd && viewEnd > viewStart ? viewEnd : Math.max(totalDuration, 1);
  const span = Math.max(0.01, safeEnd - viewStart);

  const calcPct = (playhead: number) => ((playhead - viewStart) / span) * 100;
  const initialPct = Math.max(0, Math.min(100, calcPct(useDawStore.getState().playhead)));

  useEffect(() => {
    const updateLine = (playhead: number) => {
      const el = lineRef.current;
      if (!el) return;
      const pct = ((playhead - viewStart) / span) * 100;
      if (pct < -1 || pct > 101) {
        el.style.opacity = '0';
      } else {
        el.style.opacity = '1';
        el.style.setProperty('--pos-pct', `${Math.max(0, Math.min(100, pct))}%`);
      }
    };
    updateLine(useDawStore.getState().playhead);
    const unsubHost = dspHost.subscribeTime(updateLine);
    const unsubStore = useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead) {
        updateLine(state.playhead);
      }
    });
    return () => {
      unsubHost();
      unsubStore();
    };
  }, [viewStart, span]);

  return (
    <div
      ref={lineRef}
      className="board-playhead-line c1-playhead-line"
      style={{ '--pos-pct': `${initialPct}%` } as React.CSSProperties}
    >
      {showCap && <div className="board-playhead-cap c1-playhead-cap" />}
    </div>
  );
};

export interface TrackMeterProps {
  trackId: string;
  stereo?: boolean;
  className?: string;
}

function peakToPercent(peak: number): number {
  if (!(peak > 1e-5)) return 0;
  const db = 20 * Math.log10(peak);
  return Math.max(0, Math.min(100, ((db + 48) / 48) * 100));
}

export const TrackMeter: React.FC<TrackMeterProps> = ({
  trackId,
  stereo = true,
  className = '',
}) => {
  const leftRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let holdL = 0;
    let holdR = 0;
    const unsub = dspHost.subscribeTelemetry((frame) => {
      let rawL = 0;
      let rawR = 0;
      if (trackId === 'master') {
        rawL = frame.leftPeak;
        rawR = frame.rightPeak;
      } else {
        const tm = frame.trackMeters[trackId];
        if (tm) {
          rawL = tm.left;
          rawR = tm.right;
        }
      }
      const pctL = peakToPercent(rawL);
      const pctR = peakToPercent(rawR);
      holdL = pctL >= holdL ? pctL : Math.max(0, holdL * 0.86);
      holdR = pctR >= holdR ? pctR : Math.max(0, holdR * 0.86);

      if (leftRef.current) {
        leftRef.current.style.width = `${holdL.toFixed(1)}%`;
      }
      if (rightRef.current) {
        rightRef.current.style.width = `${holdR.toFixed(1)}%`;
      }
    });
    return unsub;
  }, [trackId]);

  return (
    <div className={`c1-h-meter-pair ${className}`.trim()} aria-hidden="true">
      <div className="c1-h-meter-bar">
        <div ref={leftRef} className="c1-h-meter-fill" />
      </div>
      {stereo && (
        <div className="c1-h-meter-bar">
          <div ref={rightRef} className="c1-h-meter-fill" />
        </div>
      )}
    </div>
  );
};

export interface BoardRulerProps {
  totalDuration: number;
  viewStart?: number;
  viewEnd?: number;
  zoomFactor?: number;
  laneWidth: number;
  selectedTrackId: string;
  laneTrackIds: readonly string[];
  isSingleTrack?: boolean;
  stemCount?: number;
}

function classifySectionKind(label: string): 'chorus' | 'bridge' | 'default' {
  const low = label.toLowerCase();
  if (low.includes('chorus') || low.includes('pre') || low.includes('drop')) return 'chorus';
  if (low.includes('bridge') || low.includes('outro')) return 'bridge';
  return 'default';
}

export const BoardRuler: React.FC<BoardRulerProps> = ({
  totalDuration,
  viewStart = 0,
  viewEnd,
  zoomFactor = 1,
  laneWidth,
  selectedTrackId,
  laneTrackIds,
  isSingleTrack = true,
  stemCount = 1,
}) => {
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const loop = useDawStore((s) => s.loop);
  const loopStart = useDawStore((s) => s.loopStart);
  const loopEnd = useDawStore((s) => s.loopEnd);
  const selection = useDawStore((s) => s.selection);
  const songScore = useDawStore((s) => s.songScore);
  const automationVisible = useDawStore((s) => s.automationVisible);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const setLoop = useDawStore((s) => s.setLoop);
  const setLoopRange = useDawStore((s) => s.setLoopRange);

  const stripsRef = useRef<HTMLDivElement | null>(null);
  const gutterClockRef = useRef<HTMLSpanElement | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubMovedRef = useRef(false);
  const scrubStartXRef = useRef(0);
  const { width: measuredW } = useSize(stripsRef);

  const safeEnd = viewEnd && viewEnd > viewStart ? viewEnd : Math.max(totalDuration, 1);
  const span = Math.max(0.01, safeEnd - viewStart);
  const fallbackGutter = laneWidth > 0 && laneWidth <= 768 ? (isSingleTrack ? 0 : 94) : 240;
  const effectiveW = measuredW > 0 ? measuredW : Math.max(200, laneWidth - fallbackGutter);
  const isCompact = effectiveW <= 440;

  useEffect(() => {
    const updateClock = (sec: number) => {
      if (gutterClockRef.current) {
        gutterClockRef.current.textContent = formatTimecode(sec, true);
      }
    };
    updateClock(useDawStore.getState().playhead);
    const unsubHost = dspHost.subscribeTime(updateClock);
    const unsubStore = useDawStore.subscribe((st, prev) => {
      if (st.playhead !== prev.playhead) updateClock(st.playhead);
    });
    return () => {
      unsubHost();
      unsubStore();
    };
  }, []);

  const ticks = useMemo(
    () =>
      computeRulerTicks({
        width: effectiveW,
        viewStart,
        viewEnd: safeEnd,
        bpm,
        timeSignature,
        minMajorSpacingPx: isCompact ? 72 : 112,
      }),
    [effectiveW, viewStart, safeEnd, bpm, timeSignature, isCompact],
  );

  const sectionPills = useMemo<RulerPillLayout[]>(() => {
    const sections = songScore?.sections ?? [];
    if (sections.length === 0) return [];
    const withChords = attachChordsToSections(sections, songScore?.chords ?? []);
    return layoutRulerPills(withChords, {
      width: effectiveW,
      viewStart,
      viewEnd: safeEnd,
      gap: isCompact ? 2 : 3,
      minPillWidth: isCompact ? 32 : 54,
      compactMode: isCompact,
    });
  }, [songScore, effectiveW, viewStart, safeEnd, isCompact]);

  const scrubAtClientX = (el: HTMLElement, clientX: number, startIfPaused = false) => {
    const rect = el.getBoundingClientRect();
    const clickX = clientX - rect.left;
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, clickX / rect.width)) : 0;
    const targetTime = viewStart + ratio * span;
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

  const handleSelectPill = (pill: RulerPillLayout, enableLoop = false) => {
    const start = Number(Math.max(0, Math.min(totalDuration, pill.startSec)).toFixed(2));
    const end = Number(Math.max(start, Math.min(totalDuration, pill.endSec)).toFixed(2));
    if (end <= start + 0.1) return;
    setSelection({ start, end });
    dawEngine.seek(start);
    setPlayhead(start, true);
    if (enableLoop || loop) {
      if (enableLoop) setLoop(true);
      setLoopRange(start, end);
      dawEngine.setLoop(true, start, end);
      if (enableLoop) {
        if (laneTrackIds.includes(selectedTrackId)) {
          dawEngine.auditionTrack(selectedTrackId, start, end);
        } else {
          void dawEngine.startTransport(false);
        }
      }
    }
  };

  const activeLoopRange = loop
    ? selection && selection.end > selection.start + 0.05
      ? selection
      : loopEnd > loopStart + 0.05
        ? { start: loopStart, end: loopEnd }
        : { start: 0, end: totalDuration }
    : null;

  const loopLeftPct = activeLoopRange
    ? Math.max(0, Math.min(100, ((activeLoopRange.start - viewStart) / span) * 100))
    : 0;
  const loopWidthPct = activeLoopRange
    ? Math.max(0, Math.min(100 - loopLeftPct, ((activeLoopRange.end - activeLoopRange.start) / span) * 100))
    : 0;

  return (
    <div className={`c1-ruler-wrap ${isSingleTrack ? 'is-single' : 'is-multi'}`}>
      <div className="c1-ruler-gutter">
        <div className="c1-ruler-gutter-top">
          <span>
            {timeSignature[0]}/{timeSignature[1]} · {Math.round(bpm)} BPM
          </span>
          {loop ? (
            <span className="c1-text-amber">
              <Repeat size={9} /> LOOP ON
            </span>
          ) : isSingleTrack ? (
            <span className="c1-text-cyan">BARS / TIME</span>
          ) : (
            <span className="c1-text-green">{stemCount} STEMS</span>
          )}
        </div>
        <div className="c1-ruler-gutter-bot">
          <span>{automationVisible ? 'AUTOMATION: VOL' : 'SECTIONS + CHORDS'}</span>
          {loop && activeLoopRange ? (
            <span className="c1-text-green">
              {formatTimecode(activeLoopRange.start, false)}–{formatTimecode(activeLoopRange.end, false)}
            </span>
          ) : isSingleTrack ? (
            <span className="c1-text-green">{zoomFactor.toFixed(1)}×</span>
          ) : (
            <span ref={gutterClockRef} className="c1-text-cyan">
              {formatTimecode(useDawStore.getState().playhead, true)}
            </span>
          )}
        </div>
      </div>

      <div ref={stripsRef} className="c1-ruler-strips">
        {activeLoopRange && loopWidthPct > 0.5 && (
          <div
            className="c1-loop-bracket"
            style={{ left: `${loopLeftPct}%`, width: `${loopWidthPct}%` }}
            aria-hidden="true"
          />
        )}

        <div
          className="c1-ruler-strip-bars"
          onClick={(e) => {
            if (scrubMovedRef.current) {
              scrubMovedRef.current = false;
              return;
            }
            scrubAtClientX(e.currentTarget, e.clientX, false);
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            isScrubbingRef.current = true;
            scrubMovedRef.current = false;
            scrubStartXRef.current = e.clientX;
            if (typeof e.currentTarget.setPointerCapture === 'function') {
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {}
            }
            scrubAtClientX(e.currentTarget, e.clientX, false);
          }}
          onPointerMove={(e) => {
            if (!isScrubbingRef.current) return;
            if (Math.abs(e.clientX - scrubStartXRef.current) > 3) {
              scrubMovedRef.current = true;
            }
            scrubAtClientX(e.currentTarget, e.clientX, false);
          }}
          onPointerUp={(e) => {
            if (!isScrubbingRef.current) return;
            isScrubbingRef.current = false;
            if (
              typeof e.currentTarget.hasPointerCapture === 'function' &&
              e.currentTarget.hasPointerCapture(e.pointerId)
            ) {
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {}
            }
          }}
          onPointerCancel={() => {
            isScrubbingRef.current = false;
            scrubMovedRef.current = false;
          }}
        >
          {ticks.map((tick, idx) => {
            const pct = Math.max(0, Math.min(100, ((tick.timeSec - viewStart) / span) * 100));
            const isEnd = idx === ticks.length - 1 && pct > 90;
            return (
              <div
                key={`${tick.bar}-${tick.timeSec.toFixed(2)}`}
                className={`c1-ruler-tick ${isEnd ? 'is-end' : ''}`}
                style={{ left: `${pct}%` }}
              >
                {!isCompact && <span className="bar-n">{tick.barLabel}</span>}
                <span className="time-n">{tick.timeLabel}</span>
              </div>
            );
          })}
        </div>

        <div className="c1-ruler-strip-sections" aria-label="Song sections and chords">
          {sectionPills.map((pill) => {
            const kind = classifySectionKind(pill.label);
            const isLooped = Boolean(
              activeLoopRange &&
                Math.abs(activeLoopRange.start - pill.startSec) < 0.8 &&
                Math.abs(activeLoopRange.end - pill.endSec) < 0.8,
            );
            const isSelected = Boolean(
              selection &&
                Math.abs(selection.start - pill.startSec) < 0.8 &&
                Math.abs(selection.end - pill.endSec) < 0.8,
            );
            return (
              <button
                key={pill.id}
                type="button"
                className={`c1-sec-block is-${kind} ${isLooped ? 'is-looped' : ''} ${
                  isSelected ? 'is-selected' : ''
                }`}
                style={{ left: `${pill.x}px`, width: `${pill.width}px` }}
                title={`${pill.label}${pill.chordLabel ? ` · ${pill.chordLabel}` : ''} (${formatTimecode(pill.startSec, false)}–${formatTimecode(pill.endSec, false)})`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelectPill(pill, false);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  handleSelectPill(pill, true);
                }}
              >
                <span className="sec-name">
                  {isLooped ? `↻ ${pill.displayLabel}` : pill.displayLabel}
                </span>
                {pill.chordLabel && <span className="sec-chord-chip">{pill.chordLabel}</span>}
              </button>
            );
          })}
        </div>

        <BoardPlayheadLine
          totalDuration={totalDuration}
          viewStart={viewStart}
          viewEnd={safeEnd}
          showCap
        />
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
            className="c1-btn c1-btn-xs"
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
            <span>SECTION</span>
          </button>
        </Tooltip>
      )}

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
          G
        </button>
        <button
          type="button"
          role="radio"
          className={`rocker-half rocker-right ${sculptMode === 'curve' ? 'is-pressed' : 'is-raised'}`}
          aria-checked={sculptMode === 'curve'}
          aria-label="Smooth curve timer mode"
          onClick={() => setSculptMode('curve')}
        >
          C
        </button>
      </div>

      {canShowCanvas && (
        <button
          type="button"
          className={`c1-btn c1-btn-xs ${isCanvasOpen ? 'c1-btn-green' : ''}`}
          aria-pressed={isCanvasOpen || undefined}
          aria-label={isCanvasOpen ? 'Hide Song Lyrics Document' : 'Open Song Lyrics Document'}
          onClick={onToggleCanvas}
        >
          <FilePenLine size={11} />
        </button>
      )}

      {onUndo && (
        <button
          type="button"
          className="c1-btn c1-btn-xs"
          disabled={!canUndo}
          aria-label="Undo"
          onClick={onUndo}
        >
          <Undo2 size={11} />
        </button>
      )}

      {onRedo && (
        <button
          type="button"
          className="c1-btn c1-btn-xs"
          disabled={!canRedo}
          aria-label="Redo"
          onClick={onRedo}
        >
          <Redo2 size={11} />
        </button>
      )}

      {onOpenCheckModal && (
        <Tooltip title="Check Similarity" description="Compare against commercial releases">
          <button
            type="button"
            className={`c1-btn c1-btn-xs ${
              checkRisk === 'match'
                ? 'c1-btn-danger'
                : checkRisk === 'caution'
                  ? 'c1-btn-amber'
                  : checkRisk === 'clear'
                    ? 'c1-btn-green'
                    : ''
            }`}
            aria-label="Check Similarity"
            onClick={onOpenCheckModal}
          >
            {isCheckingOriginality ? (
              <Loader2 size={11} className="song-spin" />
            ) : checkRisk === 'caution' || checkRisk === 'match' ? (
              <ShieldAlert size={11} />
            ) : (
              <ShieldCheck size={11} />
            )}
          </button>
        </Tooltip>
      )}

      {onOpenCommitModal && (
        <Tooltip title="Commit Snapshot" shortcut={shortcutLabel('S')}>
          <button
            type="button"
            className="c1-btn c1-btn-xs"
            aria-label="Commit Snapshot"
            onClick={onOpenCommitModal}
          >
            <GitCommit size={11} />
          </button>
        </Tooltip>
      )}
    </div>
  );
};
