import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import { useSize } from '@/hooks/use-viewport';
import {
  mapPlayheadTimeToSourceTime,
  mapSourceTimeToPlayheadTime,
} from '@/lib/audio/sculpt';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore } from '@/lib/daw/store';
import { clock } from '@/lib/format';
import type { LyricsAlignment } from '@/lib/lyrics/api';
import { findActiveLine, wordPhase } from '@/lib/lyrics/sync';
import { resolveEffectiveLyricsSculpt } from './align';

export interface HighlightProps {
  alignment: LyricsAlignment;
  selection: { start: number; end: number } | null;
  onStartEdit: (targetLineIdx?: number) => void;
}

export const Highlight: React.FC<HighlightProps> = ({
  alignment,
  selection,
  onStartEdit,
}) => {
  const playhead = useDawStore((s) => s.playhead);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const { width: viewportW, height: viewportH } = useSize(viewportRef);

  const [manualStart, setManualStart] = useState<number | null>(null);
  const [fitTrim, setFitTrim] = useState<number>(0);

  const maxAlignedEnd = useMemo(() => {
    let maxEnd = 0;
    for (const line of alignment.lines) {
      if (typeof line.end === 'number' && line.end > maxEnd) maxEnd = line.end;
    }
    return maxEnd;
  }, [alignment.lines]);

  const totalTimelineDuration = duration > 0 ? duration : maxAlignedEnd;

  const { sculpt: activeSculpt, clipStart, clipDuration: rawClipDuration } = useMemo(
    () => resolveEffectiveLyricsSculpt(tracks),
    [tracks],
  );
  const clipDuration = totalTimelineDuration || rawClipDuration || 60;

  const sourcePlayhead = useMemo(
    () => mapPlayheadTimeToSourceTime(playhead, clipStart, clipDuration, activeSculpt),
    [playhead, clipStart, clipDuration, activeSculpt],
  );

  const sourceSelection = useMemo(() => {
    if (!selection) return null;
    return {
      start: mapPlayheadTimeToSourceTime(selection.start, clipStart, clipDuration, activeSculpt),
      end: mapPlayheadTimeToSourceTime(selection.end, clipStart, clipDuration, activeSculpt),
    };
  }, [selection, clipStart, clipDuration, activeSculpt]);

  const footerTimeLabel = useMemo(() => {
    if (selection) {
      const inSelection =
        playhead >= selection.start - 0.1 && playhead <= selection.end + 0.25;
      if (inSelection && (isPlaying || playhead > 0.05)) {
        return `${clock(playhead)} / ${clock(selection.end)}`;
      }
      if (isPlaying && playhead > 0.05) {
        return `${clock(playhead)} • [${clock(selection.start)} – ${clock(selection.end)}]`;
      }
      return `${clock(selection.start)} – ${clock(selection.end)}`;
    }
    if (totalTimelineDuration > 0) {
      return `${clock(playhead)} / ${clock(totalTimelineDuration)}`;
    }
    return clock(playhead);
  }, [selection, playhead, isPlaying, totalTimelineDuration]);

  const activeLineIndex = useMemo(
    () =>
      findActiveLine(alignment.lines, sourcePlayhead, {
        leadIn: 0,
        tailOut: 0.15,
        fallbackToLatest: false,
        skipTags: true,
      }),
    [alignment.lines, sourcePlayhead],
  );

  const latestLineIndex = useMemo(
    () =>
      findActiveLine(alignment.lines, sourcePlayhead, {
        leadIn: 0,
        tailOut: 0.15,
        fallbackToLatest: true,
        skipTags: true,
      }),
    [alignment.lines, sourcePlayhead],
  );

  const selectedLineIndices = useMemo(() => {
    if (!sourceSelection) return new Set<number>();
    const indices = new Set<number>();
    alignment.lines.forEach((line, idx) => {
      if (
        !line.isTag &&
        line.start !== null &&
        line.end !== null &&
        line.end >= sourceSelection.start &&
        line.start <= sourceSelection.end
      ) {
        indices.add(idx);
        if (idx > 0 && alignment.lines[idx - 1]?.isTag) {
          indices.add(idx - 1);
        }
      }
    });
    return indices;
  }, [alignment.lines, sourceSelection]);

  const firstSelectedIdx = useMemo(() => {
    let first = -1;
    for (const idx of selectedLineIndices) {
      if (first === -1 || idx < first) first = idx;
    }
    return first;
  }, [selectedLineIndices]);

  // Clear manual browse position when playback resumes or selection/alignment changes
  useEffect(() => {
    if (isPlaying) {
      setManualStart(null);
    }
  }, [isPlaying]);

  const selectionKey = selection
    ? `${selection.start.toFixed(2)}-${selection.end.toFixed(2)}-${alignment.lines.length}`
    : '';
  useEffect(() => {
    if (selectionKey) {
      setManualStart(null);
    }
  }, [selectionKey]);

  useEffect(() => {
    setManualStart(null);
  }, [alignment.lines]);

  const totalLines = alignment.lines.length;
  const lineSlotPx = viewportW > 0 && viewportW < 210 ? 54 : viewportW >= 280 ? 40 : 46;
  const baseWindowSize =
    viewportH > 0 ? Math.max(2, Math.floor(Math.max(0, viewportH - 16) / lineSlotPx)) : 5;

  const anchorIndex = useMemo(() => {
    if (isPlaying) {
      if (activeLineIndex >= 0) return activeLineIndex;
      return latestLineIndex >= 0 ? latestLineIndex : 0;
    }
    if (firstSelectedIdx >= 0) return firstSelectedIdx;
    if (playhead > 0.05 && latestLineIndex >= 0) return latestLineIndex;
    return 0;
  }, [isPlaying, activeLineIndex, latestLineIndex, firstSelectedIdx, playhead]);

  useEffect(() => {
    setFitTrim(0);
  }, [anchorIndex, manualStart, baseWindowSize, alignment.lines]);

  const effectiveWindowSize = Math.max(1, Math.min(totalLines, baseWindowSize - fitTrim));
  const maxStart = Math.max(0, totalLines - effectiveWindowSize);

  const windowStart = useMemo(() => {
    if (totalLines === 0) return 0;
    if (!isPlaying && manualStart !== null) {
      return Math.max(0, Math.min(maxStart, manualStart));
    }
    const leadContext =
      anchorIndex > 0 && alignment.lines[anchorIndex - 1]?.isTag
        ? 1
        : !isPlaying && firstSelectedIdx >= 0
          ? 0
          : Math.floor((effectiveWindowSize - 1) / 3);
    let desired = Math.max(0, Math.min(maxStart, anchorIndex - leadContext));
    if (anchorIndex < desired) desired = anchorIndex;
    if (anchorIndex >= desired + effectiveWindowSize) {
      desired = Math.min(maxStart, anchorIndex - effectiveWindowSize + 1);
    }
    return Math.max(0, Math.min(maxStart, desired));
  }, [
    totalLines,
    isPlaying,
    manualStart,
    maxStart,
    anchorIndex,
    alignment.lines,
    firstSelectedIdx,
    effectiveWindowSize,
  ]);

  const windowEnd = Math.min(totalLines, windowStart + effectiveWindowSize);
  const visibleLines = useMemo(
    () => alignment.lines.slice(windowStart, windowEnd),
    [alignment.lines, windowStart, windowEnd],
  );

  // Trim window by 1 line if wrapped lyrics exceed container height (guarantees zero internal scroll)
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || effectiveWindowSize <= 1) return;
    if (el.scrollHeight > el.clientHeight + 1) {
      setFitTrim((prev) => (baseWindowSize - prev > 1 ? prev + 1 : prev));
    }
  }, [windowStart, windowEnd, effectiveWindowSize, baseWindowSize, viewportH, viewportW]);

  const handlePrevWindow = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const step = Math.max(1, effectiveWindowSize);
    let next = Math.max(0, windowStart - step);
    if (next > 0 && alignment.lines[next - 1]?.isTag) {
      next -= 1;
    }
    setManualStart(next);
  };

  const handleNextWindow = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const step = Math.max(1, effectiveWindowSize);
    let next = Math.min(maxStart, windowStart + step);
    if (next > windowStart + 1 && alignment.lines[next - 1]?.isTag) {
      next -= 1;
    }
    setManualStart(next);
  };

  const handleWheelStep = (e: React.WheelEvent<HTMLDivElement>) => {
    if (isPlaying || totalLines <= effectiveWindowSize) return;
    if (Math.abs(e.deltaY) < 4) return;
    const dir = e.deltaY > 0 ? 1 : -1;
    const next = Math.max(0, Math.min(maxStart, windowStart + dir));
    if (next !== windowStart) {
      e.preventDefault();
      setManualStart(next);
    }
  };

  const handleSeek = (sec: number | null | undefined) => {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return;
    setManualStart(null);
    const clamped = mapSourceTimeToPlayheadTime(
      Math.max(0, sec),
      clipStart,
      clipDuration,
      activeSculpt,
    );
    dawEngine.seek(clamped);
    useDawStore.getState().setPlayhead(clamped);
  };

  const handleSelectLineRange = (lineIdx: number) => {
    const line = alignment.lines[lineIdx];
    if (!line) return;

    let srcStart: number | null = line.start;
    let srcEnd: number | null = line.end;

    if (line.isTag) {
      const nextTagIdx = alignment.lines.findIndex((l, idx) => idx > lineIdx && l.isTag);
      const sectionLines = alignment.lines
        .slice(lineIdx + 1, nextTagIdx >= 0 ? nextTagIdx : undefined)
        .filter((l) => !l.isTag && l.start !== null && l.end !== null);
      if (sectionLines.length > 0) {
        srcStart = sectionLines[0].start;
        srcEnd = sectionLines[sectionLines.length - 1].end;
      }
    }

    if (srcStart === null) return;
    const safeEnd = srcEnd !== null && srcEnd > srcStart + 0.25 ? srcEnd : srcStart + 2.0;

    const pStart = mapSourceTimeToPlayheadTime(
      Math.max(0, srcStart),
      clipStart,
      clipDuration,
      activeSculpt,
    );
    const pEnd = mapSourceTimeToPlayheadTime(
      Math.max(srcStart + 0.5, safeEnd),
      clipStart,
      clipDuration,
      activeSculpt,
    );
    const currentSel = useDawStore.getState().selection;

    if (
      currentSel &&
      Math.abs(currentSel.start - pStart) < 0.15 &&
      Math.abs(currentSel.end - pEnd) < 0.15
    ) {
      useDawStore.getState().setSelection(null);
      return;
    }

    useDawStore.getState().setSelection({
      start: Number(pStart.toFixed(3)),
      end: Number(pEnd.toFixed(3)),
    });
    dawEngine.seek(pStart);
    useDawStore.getState().setPlayhead(pStart);
  };

  const showPager = !isPlaying && totalLines > effectiveWindowSize;

  return (
    <div className="toolbox-lyrics-canvas-wrapper">
      {selection && (
        <div className="toolbox-lyrics-selection-banner">
          <span className="toolbox-lyrics-selection-badge">
            SEGMENT [{clock(selection.start)} – {clock(selection.end)}]
          </span>
          <span className="toolbox-lyrics-selection-count">
            {selectedLineIndices.size > 0 ? 'SELECTED' : 'INSTRUMENTAL'}
          </span>
        </div>
      )}

      <Tooltip
        title="Click any word to seek playhead • Double-click anywhere to edit lyrics text"
        className="canvas-scroll-wrap"
      >
        <div
          ref={viewportRef}
          className="toolbox-lyrics-canvas toolbox-lyrics-canvas-highlighted"
          style={{ overflowY: 'hidden' }}
          onWheel={handleWheelStep}
          onDoubleClick={() => onStartEdit()}
        >
          {visibleLines.map((line, localIdx) => {
            const lineIdx = windowStart + localIdx;
            const isInSelection = selectedLineIndices.has(lineIdx);
            const warpedLineStart =
              line.start !== null
                ? mapSourceTimeToPlayheadTime(line.start, clipStart, clipDuration, activeSculpt)
                : null;

            if (line.isTag) {
              return (
                <div
                  key={`sec-${lineIdx}-${line.text}`}
                  className={`toolbox-lyrics-canvas-line is-tag-line ${isInSelection ? 'is-in-selection' : ''}`}
                  onClick={() => handleSelectLineRange(lineIdx)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onStartEdit(lineIdx);
                  }}
                >
                  <span className="toolbox-lyrics-sync-section-tag">{line.text}</span>
                  {warpedLineStart !== null && (
                    <span className="toolbox-lyrics-sync-timestamp">
                      {clock(warpedLineStart)}
                    </span>
                  )}
                  {isInSelection && <span className="toolbox-lyrics-sync-sel-pill">SELECTED</span>}
                </div>
              );
            }

            const isActiveLine = lineIdx === activeLineIndex;
            const isPastLine = line.end !== null && sourcePlayhead > line.end + 0.15;

            return (
              <div
                key={`line-${lineIdx}-${line.start}`}
                className={`toolbox-lyrics-canvas-line ${isActiveLine ? 'is-active-line' : ''} ${isPastLine ? 'is-past-line' : ''} ${isInSelection ? 'is-in-selection' : ''}`}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onStartEdit(lineIdx);
                }}
              >
                <div className="toolbox-lyrics-sync-words">
                  {line.words.length > 0 ? (
                    line.words.map((word, wIdx) => {
                      const phase = wordPhase(word, sourcePlayhead, { leadIn: 0, tailOut: 0.08 });
                      const isActiveWord = phase === 'active';
                      const isPastWord = phase === 'past';
                      const isWordInSelection = Boolean(
                        sourceSelection &&
                          word.end >= sourceSelection.start &&
                          word.start <= sourceSelection.end,
                      );
                      const warpedWordStart = mapSourceTimeToPlayheadTime(
                        word.start,
                        clipStart,
                        clipDuration,
                        activeSculpt,
                      );
                      const warpedWordEnd = mapSourceTimeToPlayheadTime(
                        word.end,
                        clipStart,
                        clipDuration,
                        activeSculpt,
                      );
                      return (
                        <Tooltip
                          key={`w-${lineIdx}-${wIdx}-${word.start}`}
                          title={`${word.text} [${clock(warpedWordStart)} – ${clock(warpedWordEnd)}]`}
                        >
                          <span
                            className={`toolbox-lyrics-sync-word ${isActiveWord ? 'is-active-word' : ''} ${isPastWord ? 'is-past-word' : ''} ${isWordInSelection ? 'is-in-selection' : ''}`}
                            onClick={() => handleSeek(word.start)}
                          >
                            {word.text}
                            {wIdx < line.words.length - 1 ? ' ' : ''}
                          </span>
                        </Tooltip>
                      );
                    })
                  ) : (
                    <span
                      className="toolbox-lyrics-sync-word"
                      onClick={() => handleSeek(line.start)}
                    >
                      {line.text}
                    </span>
                  )}
                </div>
                {warpedLineStart !== null && (
                  <Tooltip title={`Select line range on timeline (${clock(warpedLineStart)})`}>
                    <span
                      className="toolbox-lyrics-sync-timestamp"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectLineRange(lineIdx);
                      }}
                    >
                      {clock(warpedLineStart)}
                    </span>
                  </Tooltip>
                )}
              </div>
            );
          })}
        </div>
      </Tooltip>

      <div className="toolbox-lyrics-sidepanel-footer">
        <Tooltip title="Edit lyrics text">
          <button
            type="button"
            className="toolbox-lyrics-mode-btn"
            onClick={(e) => {
              e.stopPropagation();
              onStartEdit(
                activeLineIndex >= 0
                  ? activeLineIndex
                  : firstSelectedIdx >= 0
                    ? firstSelectedIdx
                    : windowStart,
              );
            }}
            aria-label="Edit lyrics"
          >
            EDIT
          </button>
        </Tooltip>

        {showPager && (
          <div className="toolbox-lyrics-sidepanel-actions">
            <button
              type="button"
              className="toolbox-lyrics-mode-btn is-icon-btn"
              disabled={windowStart <= 0}
              onClick={handlePrevWindow}
              aria-label="Previous lyrics"
            >
              ‹
            </button>
            <span>
              {windowStart + 1}–{windowEnd}/{totalLines}
            </span>
            <button
              type="button"
              className="toolbox-lyrics-mode-btn is-icon-btn"
              disabled={windowEnd >= totalLines}
              onClick={handleNextWindow}
              aria-label="Next lyrics"
            >
              ›
            </button>
          </div>
        )}

        <span
          className={`toolbox-lyrics-footer-time ${
            isPlaying ? 'is-active' : selection ? 'is-segment' : ''
          }`}
        >
          {footerTimeLabel}
        </span>
      </div>
    </div>
  );
};
