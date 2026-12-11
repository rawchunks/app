import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pencil, Repeat, Sparkles } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useSize, useViewport } from '@/hooks/use-viewport';
import {
  mapPlayheadTimeToSourceTime,
  mapSourceTimeToPlayheadTime,
} from '@/lib/audio/sculpt';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import { bindWheel } from '@/lib/dom/wheel';
import { clock, duration as formatShortTime } from '@/lib/format';
import type { LyricsAlignment } from '@/lib/lyrics/api';
import { findActiveLine, wordPhase } from '@/lib/lyrics/sync';
import { computeTagRanges, resolveEffectiveLyricsSculpt } from './align';

const WHEEL_STEP_PX = 48;
const WHEEL_COOLDOWN_MS = 160;
const WHEEL_IDLE_RESET_MS = 260;
const SWIPE_THRESHOLD_PX = 32;

export interface LyricsPagerMeta {
  page: number;
  totalPages: number;
  onPrev: () => void;
  onNext: () => void;
}

export interface HighlightProps {
  alignment: LyricsAlignment;
  selection: { start: number; end: number } | null;
  followPlayhead?: boolean;
  onFollowChange?: (follow: boolean) => void;
  onStartEdit: (targetLineIdx?: number) => void;
  onToggleLoop?: () => void;
  onOpenCreate?: () => void;
  onPagerMeta?: (meta: LyricsPagerMeta) => void;
}

function formatLineTime(sec: number, compact: boolean): string {
  if (compact) return formatShortTime(sec);
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const ds = Math.floor((safe % 1) * 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${ds}`;
}

function stripBrackets(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith('[')) clean = clean.slice(1);
  if (clean.endsWith(']')) clean = clean.slice(0, -1);
  return clean.trim();
}

function formatTagBadge(text: string, range?: { start: number; end: number }): string {
  const clean = stripBrackets(text).toUpperCase();
  if (!range) return `[${clean}]`;
  return `[${clean} · ${formatShortTime(range.start)} – ${formatShortTime(range.end)}]`;
}

function formatSectionTitle(raw: string): string {
  const clean = stripBrackets(raw);
  if (!clean) return 'Section';
  return clean
    .split(' ')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

export const Highlight: React.FC<HighlightProps> = ({
  alignment,
  selection,
  followPlayhead = true,
  onFollowChange,
  onStartEdit,
  onToggleLoop,
  onOpenCreate,
  onPagerMeta,
}) => {
  const isPlaying = useDawStore((s) => s.isPlaying);
  const duration = useDawStore((s) => s.duration);
  const loop = useDawStore((s) => s.loop);
  const tracks = useDawStore((s) => s.tracks);
  const songScore = useDawStore((s) => s.songScore);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const { width: viewportW, height: viewportH } = useSize(viewportRef);
  const { height: windowH } = useViewport();
  const [measuredMetrics, setMeasuredMetrics] = useState<{
    availHeight: number;
    lineHeightPx: number;
    gapPx: number;
  }>({ availHeight: 0, lineHeightPx: 0, gapPx: 4 });

  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const wordRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const clockCurRef = useRef<HTMLSpanElement | null>(null);
  const activeLineIdxRef = useRef<number>(-1);
  const lastSecRef = useRef<number>(
    dspHost.isPlaying() ? dspHost.getPlayhead() : useDawStore.getState().playhead,
  );
  const wheelAccumRef = useRef<number>(0);
  const wheelLastStepMsRef = useRef<number>(0);
  const wheelLastEventMsRef = useRef<number>(0);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const [pageIdx, setPageIdx] = useState<number>(0);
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

  const tagRanges = useMemo(() => computeTagRanges(alignment.lines), [alignment.lines]);

  const sourceSelection = useMemo(() => {
    if (!selection) return null;
    return {
      start: mapPlayheadTimeToSourceTime(selection.start, clipStart, clipDuration, activeSculpt),
      end: mapPlayheadTimeToSourceTime(selection.end, clipStart, clipDuration, activeSculpt),
    };
  }, [selection, clipStart, clipDuration, activeSculpt]);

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

  const totalLines = alignment.lines.length;
  const isNarrow = viewportW > 0 && viewportW < 400;

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof window === 'undefined') return;
    const cs = window.getComputedStyle(el);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const gapPx = parseFloat(cs.rowGap || cs.gap) || 4;
    const flexGrow = parseFloat(cs.flexGrow) || 0;
    const maxH = parseFloat(cs.maxHeight);
    const hasMaxH = Number.isFinite(maxH) && maxH > 0;

    // Intrinsic compact containers (flexGrow === 0 with viewport-relative max-height) budget lines
    // against computed max-height; flex-stretched containers measure clientHeight directly.
    const rawHeight =
      flexGrow === 0 && hasMaxH
        ? maxH
        : hasMaxH && el.clientHeight > 0
          ? Math.min(el.clientHeight, maxH)
          : el.clientHeight;
    const availHeight = Math.max(0, rawHeight - padY);

    let lineHeightPx = 0;
    const sungNode = el.querySelector<HTMLElement>('.toolbox-lyrics-canvas-line:not(.is-tag-line)');
    if (sungNode) {
      const rectH = sungNode.getBoundingClientRect().height;
      if (rectH > 0) lineHeightPx = rectH;
    }
    if (lineHeightPx <= 0) {
      const fontSize = parseFloat(cs.fontSize) || 12;
      lineHeightPx = Math.ceil(fontSize * 1.3) + 8;
    }

    setMeasuredMetrics((prev) =>
      Math.abs(prev.availHeight - availHeight) < 1 &&
      Math.abs(prev.lineHeightPx - lineHeightPx) < 0.5 &&
      Math.abs(prev.gapPx - gapPx) < 0.5
        ? prev
        : { availHeight, lineHeightPx, gapPx },
    );
  }, [viewportH, viewportW, windowH, totalLines]);

  const baseWindowSize = useMemo(() => {
    const { availHeight, lineHeightPx, gapPx } = measuredMetrics;
    if (availHeight <= 0 || lineHeightPx <= 0) {
      return Math.max(1, Math.min(totalLines, 6));
    }
    const slotPx = lineHeightPx + gapPx;
    const fitted = Math.floor((availHeight + gapPx) / slotPx);
    return Math.max(1, Math.min(totalLines, Math.max(1, fitted)));
  }, [measuredMetrics, totalLines]);

  const effectiveWindowSize = Math.max(1, Math.min(totalLines, baseWindowSize - fitTrim));
  const totalPages = Math.max(1, Math.ceil(totalLines / effectiveWindowSize));
  const safePageIdx = Math.max(0, Math.min(totalPages - 1, pageIdx));
  const windowStart = Math.min(Math.max(0, totalLines - effectiveWindowSize), safePageIdx * effectiveWindowSize);
  const windowEnd = Math.min(totalLines, windowStart + effectiveWindowSize);

  const visibleLines = useMemo(
    () => alignment.lines.slice(windowStart, windowEnd),
    [alignment.lines, windowStart, windowEnd],
  );

  useEffect(() => {
    setFitTrim(0);
  }, [safePageIdx, baseWindowSize, alignment.lines]);

  // Center page on selection when a new timeline region is picked while paused
  const selectionKey = selection
    ? `${selection.start.toFixed(2)}-${selection.end.toFixed(2)}-${totalLines}`
    : '';
  useEffect(() => {
    if (selectionKey && firstSelectedIdx >= 0 && !isPlaying) {
      const targetPage = Math.floor(firstSelectedIdx / effectiveWindowSize);
      setPageIdx(Math.max(0, Math.min(totalPages - 1, targetPage)));
    }
  }, [selectionKey, firstSelectedIdx, effectiveWindowSize, totalPages, isPlaying]);

  // Safety trim if wrapped text ever exceeds viewport height — guarantees 0px internal scroll
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || el.clientHeight <= 0 || effectiveWindowSize <= 1) return;
    if (el.scrollHeight > el.clientHeight + 1) {
      setFitTrim((prev) => (baseWindowSize - prev > 1 ? prev + 1 : prev));
    }
  }, [windowStart, windowEnd, effectiveWindowSize, baseWindowSize, viewportH, viewportW]);

  const followRef = useRef(followPlayhead);
  followRef.current = followPlayhead;
  const pageBoundsRef = useRef({ windowStart, windowEnd, effectiveWindowSize, totalPages, safePageIdx });
  pageBoundsRef.current = { windowStart, windowEnd, effectiveWindowSize, totalPages, safePageIdx };

  const applyTimeFrame = useCallback(
    (rawSec: number) => {
      const sec = Number.isFinite(rawSec) && rawSec >= 0 ? rawSec : 0;
      lastSecRef.current = sec;

      if (clockCurRef.current) {
        clockCurRef.current.textContent = formatLineTime(sec, false);
      }

      const srcSec = mapPlayheadTimeToSourceTime(sec, clipStart, clipDuration, activeSculpt);
      const activeIdx = findActiveLine(alignment.lines, srcSec, {
        leadIn: 0,
        tailOut: 0.15,
        fallbackToLatest: false,
        skipTags: true,
      });
      const latestIdx =
        activeIdx >= 0
          ? activeIdx
          : findActiveLine(alignment.lines, srcSec, {
              leadIn: 0,
              tailOut: 0.15,
              fallbackToLatest: true,
              skipTags: true,
            });
      activeLineIdxRef.current = activeIdx >= 0 ? activeIdx : latestIdx;

      const { windowStart: wStart, windowEnd: wEnd, effectiveWindowSize: wSize, totalPages: tPages, safePageIdx: curPage } =
        pageBoundsRef.current;

      // Only trigger a React render when active line turns onto a different page
      if (followRef.current && latestIdx >= 0 && (latestIdx < wStart || latestIdx >= wEnd)) {
        const desiredPage = Math.max(0, Math.min(tPages - 1, Math.floor(latestIdx / Math.max(1, wSize))));
        if (desiredPage !== curPage) {
          setPageIdx(desiredPage);
          return;
        }
      }

      // Direct DOM class updates for zero-re-render 120Hz karaoke highlighting
      for (let lineIdx = wStart; lineIdx < wEnd; lineIdx++) {
        const line = alignment.lines[lineIdx];
        const lineEl = lineRefs.current.get(lineIdx);
        if (!line || !lineEl || line.isTag) continue;

        const isActiveLine = lineIdx === activeIdx;
        const isPastLine = !isActiveLine && line.end !== null && srcSec > line.end + 0.15;
        const isUpcomingLine = !isActiveLine && !isPastLine;

        lineEl.classList.toggle('is-active-line', isActiveLine);
        lineEl.classList.toggle('is-past-line', isPastLine);
        lineEl.classList.toggle('is-upcoming-line', isUpcomingLine);

        if (line.words.length > 0) {
          for (let wIdx = 0; wIdx < line.words.length; wIdx++) {
            const word = line.words[wIdx];
            const wordEl = wordRefs.current.get(`${lineIdx}:${wIdx}`);
            if (!wordEl) continue;
            const phase = wordPhase(word, srcSec, { leadIn: 0, tailOut: 0.08 });
            wordEl.classList.toggle('is-active-word', phase === 'active');
            wordEl.classList.toggle('is-past-word', phase === 'past');
          }
        }
      }
    },
    [alignment.lines, clipStart, clipDuration, activeSculpt],
  );

  // Sync DOM highlight immediately whenever visible page or alignment updates
  useLayoutEffect(() => {
    const currentSec = dspHost.isPlaying() ? dspHost.getPlayhead() : useDawStore.getState().playhead;
    applyTimeFrame(Number.isFinite(currentSec) ? currentSec : lastSecRef.current);
  }, [applyTimeFrame, windowStart, windowEnd]);

  // Subscribe cleanly to host playhead + store playhead (paused, scrubbed, or detached takes)
  useEffect(() => {
    const unsubTime = dspHost.subscribeTime((sec) => {
      applyTimeFrame(sec);
    });
    const unsubStore = useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead && (!state.isPlaying || !dspHost.isPlaying())) {
        applyTimeFrame(state.playhead);
      }
    });
    return () => {
      unsubTime();
      unsubStore();
    };
  }, [applyTimeFrame]);

  const handlePrevPage = useCallback(() => {
    onFollowChange?.(false);
    setPageIdx((prev) => Math.max(0, prev - 1));
  }, [onFollowChange]);

  const handleNextPage = useCallback(() => {
    onFollowChange?.(false);
    setPageIdx((prev) => Math.min(totalPages - 1, prev + 1));
  }, [onFollowChange, totalPages]);

  const pagerActionRef = useRef({ totalPages, handlePrevPage, handleNextPage });
  pagerActionRef.current = { totalPages, handlePrevPage, handleNextPage };

  useEffect(() => {
    onPagerMeta?.({
      page: safePageIdx + 1,
      totalPages,
      onPrev: handlePrevPage,
      onNext: handleNextPage,
    });
  }, [onPagerMeta, safePageIdx, totalPages, handlePrevPage, handleNextPage]);

  // Native non-passive wheel paging with delta accumulation + cooldown (zero console warnings)
  useEffect(() => {
    return bindWheel(viewportRef.current, (event) => {
      const { totalPages: pages, handleNextPage: next, handlePrevPage: prev } = pagerActionRef.current;
      if (pages <= 1) return;
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
      const dy = event.deltaY * scale;
      const dx = event.deltaX * scale;
      if (Math.abs(dy) === 0 || Math.abs(dx) > Math.abs(dy)) return;

      event.preventDefault();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - wheelLastStepMsRef.current < WHEEL_COOLDOWN_MS) {
        wheelAccumRef.current = 0;
        wheelLastEventMsRef.current = now;
        return;
      }
      if (
        now - wheelLastEventMsRef.current > WHEEL_IDLE_RESET_MS ||
        wheelAccumRef.current * dy < 0
      ) {
        wheelAccumRef.current = 0;
      }
      wheelLastEventMsRef.current = now;
      wheelAccumRef.current += dy;

      if (Math.abs(wheelAccumRef.current) >= WHEEL_STEP_PX) {
        if (wheelAccumRef.current > 0) next();
        else prev();
        wheelAccumRef.current = 0;
        wheelLastStepMsRef.current = now;
      }
    });
  }, []);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || totalPages <= 1 || e.changedTouches.length === 0) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dy) >= SWIPE_THRESHOLD_PX && Math.abs(dy) > Math.abs(dx) * 1.2) {
      if (dy < 0) handleNextPage();
      else handlePrevPage();
    }
  };

  const handleTouchCancel = () => {
    touchStartRef.current = null;
  };

  const handleSeek = (sec: number | null | undefined) => {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return;
    const clamped = mapSourceTimeToPlayheadTime(
      Math.max(0, sec),
      clipStart,
      clipDuration,
      activeSculpt,
    );
    dawEngine.seek(clamped);
    useDawStore.getState().setPlayhead(clamped, true);
    applyTimeFrame(clamped);
  };

  const handleSelectLineRange = (lineIdx: number) => {
    const line = alignment.lines[lineIdx];
    if (!line) return;

    let srcStart: number | null = line.start;
    let srcEnd: number | null = line.end;

    if (line.isTag) {
      const range = tagRanges.get(lineIdx);
      if (range) {
        srcStart = range.start;
        srcEnd = range.end;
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
    useDawStore.getState().setPlayhead(pStart, true);
    applyTimeFrame(pStart);
  };

  const handleLoopClick = () => {
    if (onToggleLoop) {
      onToggleLoop();
      return;
    }
    const st = useDawStore.getState();
    const nextLoop = !st.loop;
    st.setLoop(nextLoop);
    if (st.selection) {
      st.setLoopRange(st.selection.start, st.selection.end);
      dawEngine.setLoop(nextLoop, st.selection.start, st.selection.end);
    } else {
      dawEngine.setLoop(nextLoop, 0, st.duration || totalTimelineDuration || 30);
    }
  };

  const initialClockSec = dspHost.isPlaying()
    ? dspHost.getPlayhead()
    : useDawStore.getState().playhead;

  return (
    <div className="toolbox-lyrics-canvas-wrapper">
      <div
        ref={viewportRef}
        className="toolbox-lyrics-canvas toolbox-lyrics-canvas-highlighted"
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onDoubleClick={() => onStartEdit(activeLineIdxRef.current >= 0 ? activeLineIdxRef.current : windowStart)}
      >
        {visibleLines.map((line, localIdx) => {
          const lineIdx = windowStart + localIdx;
          const isInSelection = selectedLineIndices.has(lineIdx);
          const warpedLineStart =
            line.start !== null
              ? mapSourceTimeToPlayheadTime(line.start, clipStart, clipDuration, activeSculpt)
              : null;

          if (line.isTag) {
            const rawRange = tagRanges.get(lineIdx);
            const warpedRange = rawRange
              ? {
                  start: mapSourceTimeToPlayheadTime(rawRange.start, clipStart, clipDuration, activeSculpt),
                  end: mapSourceTimeToPlayheadTime(rawRange.end, clipStart, clipDuration, activeSculpt),
                }
              : undefined;
            const badgeText = formatTagBadge(line.text, warpedRange);
            return (
              <Tooltip
                key={`sec-${lineIdx}-${line.text}`}
                title={badgeText}
                description="Click to select stanza on timeline · Double-click to edit"
              >
                <div
                  className={`toolbox-lyrics-canvas-line is-tag-line ${isInSelection ? 'is-in-selection' : ''}`}
                  onClick={() => handleSelectLineRange(lineIdx)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onStartEdit(lineIdx);
                  }}
                >
                  <span className="toolbox-lyrics-sync-section-tag">
                    {badgeText}
                  </span>
                </div>
              </Tooltip>
            );
          }

          return (
            <div
              key={`line-${lineIdx}-${line.start}`}
              ref={(node) => {
                if (node) lineRefs.current.set(lineIdx, node);
                else lineRefs.current.delete(lineIdx);
              }}
              className={`toolbox-lyrics-canvas-line is-upcoming-line ${isInSelection ? 'is-in-selection' : ''}`}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onStartEdit(lineIdx);
              }}
            >
              <div className="toolbox-lyrics-sync-words">
                {line.words.length > 0 ? (
                  line.words.map((word, wIdx) => {
                    const isWordInSelection = Boolean(
                      sourceSelection &&
                        word.end >= sourceSelection.start &&
                        word.start <= sourceSelection.end,
                    );
                    const refKey = `${lineIdx}:${wIdx}`;
                    return (
                      <span
                        key={`w-${lineIdx}-${wIdx}-${word.start}`}
                        ref={(node) => {
                          if (node) wordRefs.current.set(refKey, node);
                          else wordRefs.current.delete(refKey);
                        }}
                        className={`toolbox-lyrics-sync-word ${isWordInSelection ? 'is-in-selection' : ''}`}
                        onClick={() => handleSeek(word.start)}
                      >
                        {word.text}
                        {wIdx < line.words.length - 1 ? ' ' : ''}
                      </span>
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
                <Tooltip title={`Select line range (${clock(warpedLineStart)})`}>
                  <span
                    className="toolbox-lyrics-sync-timestamp"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectLineRange(lineIdx);
                    }}
                  >
                    {formatLineTime(warpedLineStart, isNarrow)}
                  </span>
                </Tooltip>
              )}
            </div>
          );
        })}
      </div>

      {/* Desktop unclipped footer: EDIT | ✦ Repaint Section | < 2/3 > | 01:22.0 / 3:30.0 */}
      <div className="toolbox-lyrics-sidepanel-footer is-desktop-footer">
        <Tooltip title="Edit lyrics text">
          <button
            type="button"
            className="toolbox-lyrics-mode-btn is-edit-pill"
            onClick={(e) => {
              e.stopPropagation();
              onStartEdit(
                activeLineIdxRef.current >= 0
                  ? activeLineIdxRef.current
                  : firstSelectedIdx >= 0
                    ? firstSelectedIdx
                    : windowStart,
              );
            }}
            aria-label="Edit lyrics"
          >
            <Pencil size={11} />
            <span>EDIT</span>
          </button>
        </Tooltip>

        {onOpenCreate && (() => {
          const anchorIdx =
            firstSelectedIdx >= 0
              ? firstSelectedIdx
              : activeLineIdxRef.current >= 0
                ? activeLineIdxRef.current
                : windowStart;
          let sectionTagIdx = -1;
          for (let i = Math.min(anchorIdx, alignment.lines.length - 1); i >= 0; i--) {
            if (alignment.lines[i]?.isTag) {
              sectionTagIdx = i;
              break;
            }
          }
          if (sectionTagIdx < 0) {
            sectionTagIdx = alignment.lines.findIndex((l) => l.isTag);
          }
          const matchedTag = sectionTagIdx >= 0 ? alignment.lines[sectionTagIdx] : null;
          const matchedTagRange = sectionTagIdx >= 0 ? tagRanges.get(sectionTagIdx) : undefined;
          const probeTime = selection ? (selection.start + selection.end) / 2 : lastSecRef.current;
          const matchedScoreSection =
            songScore?.sections?.find((sec) => probeTime >= sec.startSec && probeTime <= sec.endSec) ??
            songScore?.sections?.[0];
          const activeSectionLabel = matchedTag
            ? formatSectionTitle(matchedTag.text)
            : matchedScoreSection
              ? formatSectionTitle(matchedScoreSection.label)
              : 'Section';
          return (
            <Tooltip
              title={`Repaint ${activeSectionLabel}`}
              description="Target this section and open AI Edits"
            >
              <button
                type="button"
                className="toolbox-lyrics-mode-btn is-edit-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  if (!selection) {
                    if (matchedTagRange && matchedTagRange.end > matchedTagRange.start) {
                      const pStart = mapSourceTimeToPlayheadTime(
                        Math.max(0, matchedTagRange.start),
                        clipStart,
                        clipDuration,
                        activeSculpt,
                      );
                      const pEnd = mapSourceTimeToPlayheadTime(
                        Math.max(matchedTagRange.start + 0.5, matchedTagRange.end),
                        clipStart,
                        clipDuration,
                        activeSculpt,
                      );
                      useDawStore.getState().setSelection({
                        start: Number(pStart.toFixed(2)),
                        end: Number(pEnd.toFixed(2)),
                      });
                    } else if (matchedScoreSection && matchedScoreSection.endSec > matchedScoreSection.startSec) {
                      useDawStore.getState().setSelection({
                        start: Number(matchedScoreSection.startSec.toFixed(2)),
                        end: Number(matchedScoreSection.endSec.toFixed(2)),
                      });
                    }
                  }
                  onOpenCreate();
                }}
              >
                <span>✦ Repaint {activeSectionLabel}</span>
              </button>
            </Tooltip>
          );
        })()}

        <div className="lyrics-pager" role="group" aria-label="Lyrics pages">
          <Tooltip
            title="Previous page"
            description={safePageIdx > 0 ? `Go to page ${safePageIdx} of ${totalPages}` : 'First page'}
          >
            <button
              type="button"
              className="lyrics-pager-btn"
              disabled={safePageIdx <= 0}
              onClick={(e) => {
                e.stopPropagation();
                handlePrevPage();
              }}
              aria-label="Previous lyrics page"
            >
              ‹
            </button>
          </Tooltip>
          <span className="lyrics-pager-count">
            {safePageIdx + 1}/{totalPages}
          </span>
          <Tooltip
            title="Next page"
            description={
              safePageIdx < totalPages - 1
                ? `Go to page ${safePageIdx + 2} of ${totalPages}`
                : 'Last page'
            }
          >
            <button
              type="button"
              className="lyrics-pager-btn"
              disabled={safePageIdx >= totalPages - 1}
              onClick={(e) => {
                e.stopPropagation();
                handleNextPage();
              }}
              aria-label="Next lyrics page"
            >
              ›
            </button>
          </Tooltip>
        </div>

        <span className={`toolbox-lyrics-footer-time ${isPlaying ? 'is-active' : selection ? 'is-segment' : ''}`}>
          <span ref={clockCurRef} className="lyrics-clock-cur">
            {formatLineTime(initialClockSec, false)}
          </span>
          {totalTimelineDuration > 0 && (
            <>
              <span className="lyrics-clock-sep"> / </span>
              <span className="lyrics-clock-tot">{clock(totalTimelineDuration)}</span>
            </>
          )}
        </span>
      </div>

      {/* Mobile compact thumb footer (c1-mobile.png Phone 2): EDIT | LOOP | AI EDIT */}
      <div className="toolbox-lyrics-mobile-footer">
        <Tooltip title="Edit lyrics" description="Edit lyrics text and section structure">
          <button
            type="button"
            className="deck-mobile-thumb-btn"
            onClick={(e) => {
              e.stopPropagation();
              onStartEdit(
                activeLineIdxRef.current >= 0
                  ? activeLineIdxRef.current
                  : firstSelectedIdx >= 0
                    ? firstSelectedIdx
                    : windowStart,
              );
            }}
          >
            <Pencil size={12} />
            <span>EDIT</span>
          </button>
        </Tooltip>
        <Tooltip
          title={loop ? 'Disable loop' : 'Loop selection'}
          description="Toggle loop playback for the active range"
        >
          <button
            type="button"
            className={`deck-mobile-thumb-btn is-cyan ${loop ? 'is-active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              handleLoopClick();
            }}
          >
            <Repeat size={12} />
            <span>LOOP</span>
          </button>
        </Tooltip>
        <Tooltip title="AI Edit section" description="Switch to AI Edits for the selected range">
          <button
            type="button"
            className="deck-mobile-thumb-btn is-primary"
            onClick={(e) => {
              e.stopPropagation();
              onOpenCreate?.();
            }}
          >
            <Sparkles size={12} />
            <span>AI EDIT</span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
