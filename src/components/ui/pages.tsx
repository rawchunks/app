import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { useCapacity, type CapacityOptions } from '@/hooks/use-pager';
import { createSnapWheelController } from '@/hooks/use-snap';
import { useMobile, useSize } from '@/hooks/use-viewport';
import { cn } from '@/lib/utils';

export type SnapAxis = 'responsive' | 'vertical' | 'horizontal';

export interface PagesRange {
  page: number;
  totalPages: number;
  perPage: number;
  startIndex: number;
  endIndex: number;
}

export interface PagesProps<T> {
  items: readonly T[];
  perPage?: number;
  capacity?: CapacityOptions;
  renderPage?: (pageItems: readonly T[], pageIndex: number, startIndex: number) => React.ReactNode;
  renderItem?: (item: T, globalIndex: number, localIndex: number) => React.ReactNode;
  label?: string;
  axis?: SnapAxis;
  intrinsic?: boolean;
  resetKey?: unknown;
  initialPage?: 'first' | 'last';
  controlledPage?: number;
  restoreIndex?: number | null;
  restoreKey?: string | number;
  onPageChange?: (page: number, totalPages: number) => void;
  onVisibleRangeChange?: (range: PagesRange) => void;
  className?: string;
  trackClassName?: string;
  pageClassName?: string;
  padClassName?: string;
  empty?: React.ReactNode;
  slotEnd?: React.ReactNode;
  /** Keep track viewport height measured from an external container if desired. */
  capacityRef?: React.RefObject<HTMLElement | null>;
}

const PROGRAMMATIC_SETTLE_MS = 650;
const ARRIVAL_TOLERANCE_PX = 4;
const BOUNDARY_COOLDOWN_MS = 320;
const MAX_VISIBLE_DOTS = 7;

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function getVisibleDotWindow(current: number, total: number): number[] {
  if (total <= MAX_VISIBLE_DOTS) {
    return Array.from({ length: total }, (_, i) => i);
  }
  const half = Math.floor(MAX_VISIBLE_DOTS / 2);
  let start = Math.max(0, current - half);
  if (start + MAX_VISIBLE_DOTS > total) {
    start = total - MAX_VISIBLE_DOTS;
  }
  return Array.from({ length: MAX_VISIBLE_DOTS }, (_, i) => start + i);
}

export function Pages<T>({
  items,
  perPage: fixedPerPage,
  capacity,
  renderPage,
  renderItem,
  label = 'items',
  axis = 'responsive',
  intrinsic = false,
  resetKey,
  initialPage = 'first',
  controlledPage,
  restoreIndex = null,
  restoreKey,
  onPageChange,
  onVisibleRangeChange,
  className,
  trackClassName,
  pageClassName,
  padClassName,
  empty,
  slotEnd,
  capacityRef,
}: PagesProps<T>) {
  const isMobile = useMobile(768);
  const resolvedAxis: 'vertical' | 'horizontal' =
    axis === 'responsive' ? (isMobile ? 'horizontal' : 'vertical') : axis;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const firstPageRef = useRef<HTMLDivElement | null>(null);
  const prevBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);

  const measureRef = (capacityRef ?? trackRef) as React.RefObject<HTMLElement | null>;
  const measuredSize = useSize(measureRef);
  const computedCapacity = useCapacity(measureRef, capacity ?? { min: 1 });
  const effectivePerPage = Math.max(
    1,
    Math.floor(fixedPerPage ?? (capacity ? computedCapacity : 6)),
  );
  const isCapacityReady =
    fixedPerPage !== undefined ||
    !capacity ||
    (capacity.orientation === 'horizontal'
      ? measuredSize.width > 0
      : capacity.orientation === 'grid'
        ? measuredSize.width > 0 && measuredSize.height > 0
        : measuredSize.height > 0);

  const pages = useMemo<T[][]>(() => {
    if (items.length === 0) return [];
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += effectivePerPage) {
      out.push(items.slice(i, i + effectivePerPage));
    }
    return out;
  }, [items, effectivePerPage]);

  const totalPages = Math.max(1, pages.length);

  const [rawPage, setRawPage] = useState(() =>
    initialPage === 'last' ? Math.max(0, totalPages - 1) : 0,
  );
  const [statusText, setStatusText] = useState('');
  const [intrinsicHeight, setIntrinsicHeight] = useState<number | null>(null);

  const page = Math.max(
    0,
    Math.min(controlledPage ?? rawPage, totalPages - 1),
  );

  const pageRef = useRef(page);
  const totalPagesRef = useRef(totalPages);
  const axisRef = useRef(resolvedAxis);
  const onPageChangeRef = useRef(onPageChange);
  const onVisibleRangeChangeRef = useRef(onVisibleRangeChange);
  pageRef.current = page;
  totalPagesRef.current = totalPages;
  axisRef.current = resolvedAxis;
  onPageChangeRef.current = onPageChange;
  onVisibleRangeChangeRef.current = onVisibleRangeChange;

  const programmaticTargetRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const wheelCtrlRef = useRef(createSnapWheelController());
  const boundaryGuardUntilRef = useRef(0);
  const lastBoundaryWheelTsRef = useRef(0);
  const lastAnnouncedRef = useRef(page);
  const initializedLastRef = useRef(false);
  const restoredKeyRef = useRef<string | number | null>(null);

  const clearProgrammatic = useCallback(() => {
    programmaticTargetRef.current = null;
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const armProgrammatic = useCallback((targetIdx: number) => {
    programmaticTargetRef.current = targetIdx;
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
    }
    settleTimerRef.current = window.setTimeout(() => {
      programmaticTargetRef.current = null;
      settleTimerRef.current = null;
    }, PROGRAMMATIC_SETTLE_MS);
  }, []);

  useEffect(() => {
    return () => {
      clearProgrammatic();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, [clearProgrammatic]);

  const scrollTrackTo = useCallback(
    (targetIdx: number, instant = false) => {
      const track = trackRef.current;
      if (!track) return;
      const clamped = Math.max(0, Math.min(totalPagesRef.current - 1, targetIdx));
      const useInstant = instant || reducedMotion();
      if (axisRef.current === 'horizontal') {
        const pageW = track.clientWidth;
        if (pageW > 0) {
          track.scrollTo({
            left: clamped * pageW,
            behavior: useInstant ? 'instant' : 'smooth',
          });
        }
      } else {
        const pageH = track.clientHeight;
        if (pageH > 0) {
          track.scrollTo({
            top: clamped * pageH,
            behavior: useInstant ? 'instant' : 'smooth',
          });
        }
      }
    },
    [],
  );

  const goToPage = useCallback(
    (nextIdx: number, opts?: { instant?: boolean; announce?: boolean }) => {
      const total = totalPagesRef.current;
      const clamped = Math.max(0, Math.min(total - 1, nextIdx));
      const prev = pageRef.current;
      pageRef.current = clamped;
      setRawPage(clamped);
      if (clamped !== prev) {
        onPageChangeRef.current?.(clamped, total);
      }
      if (clamped === 0 || clamped === total - 1) {
        boundaryGuardUntilRef.current = performance.now() + BOUNDARY_COOLDOWN_MS;
      }
      if (!opts?.instant) {
        armProgrammatic(clamped);
      } else {
        clearProgrammatic();
      }
      scrollTrackTo(clamped, opts?.instant);
      if (opts?.announce !== false && clamped !== lastAnnouncedRef.current) {
        lastAnnouncedRef.current = clamped;
        setStatusText(`Page ${clamped + 1} of ${total} (${label})`);
      }
    },
    [armProgrammatic, clearProgrammatic, label, scrollTrackTo],
  );

  // Reset page when resetKey changes (unless a restoreIndex target takes precedence for this key)
  const prevResetKeyRef = useRef(resetKey);
  useLayoutEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) return;
    prevResetKeyRef.current = resetKey;
    wheelCtrlRef.current.reset();
    const token = restoreKey ?? '__default__';
    const hasPendingRestore =
      restoreIndex !== null && restoreIndex >= 0 && restoredKeyRef.current !== token;
    if (hasPendingRestore) return;
    const target = initialPage === 'last' ? Math.max(0, totalPagesRef.current - 1) : 0;
    goToPage(target, { instant: true, announce: false });
  }, [resetKey, initialPage, restoreIndex, restoreKey, goToPage]);

  // Restore snap page containing restoreIndex once viewport capacity is actually measured
  useLayoutEffect(() => {
    if (restoreIndex === null || restoreIndex < 0 || items.length === 0) return;
    if (!isCapacityReady) return;
    const token = restoreKey ?? '__default__';
    if (restoredKeyRef.current === token) return;
    const track = trackRef.current;
    if (!track) return;
    if (resolvedAxis === 'horizontal' && track.clientWidth <= 0) return;
    if (resolvedAxis === 'vertical' && track.clientHeight <= 0) return;
    const clampedIndex = Math.min(restoreIndex, items.length - 1);
    const targetPage = Math.max(0, Math.min(totalPages - 1, Math.floor(clampedIndex / effectivePerPage)));
    restoredKeyRef.current = token;
    pageRef.current = targetPage;
    setRawPage(targetPage);
    scrollTrackTo(targetPage, true);
    onPageChangeRef.current?.(targetPage, totalPages);
  }, [
    restoreIndex,
    restoreKey,
    isCapacityReady,
    items.length,
    effectivePerPage,
    totalPages,
    resolvedAxis,
    scrollTrackTo,
  ]);

  // Notify parent of active visible snap slice
  useEffect(() => {
    const startIndex = items.length === 0 ? 0 : page * effectivePerPage;
    const endIndex = Math.min(items.length, startIndex + effectivePerPage);
    onVisibleRangeChangeRef.current?.({
      page,
      totalPages,
      perPage: effectivePerPage,
      startIndex,
      endIndex,
    });
  }, [page, totalPages, effectivePerPage, items.length]);

  // Keep track aligned when axis, totalPages, or intrinsicHeight changes (without interrupting smooth scrolls or touch swipes)
  useLayoutEffect(() => {
    if (initialPage === 'last' && !initializedLastRef.current && pages.length > 0) {
      initializedLastRef.current = true;
      const last = pages.length - 1;
      pageRef.current = last;
      setRawPage(last);
      scrollTrackTo(last, true);
      return;
    }
    scrollTrackTo(pageRef.current, true);
  }, [resolvedAxis, totalPages, intrinsicHeight, initialPage, pages.length, scrollTrackTo]);

  // Sync external controlledPage changes smoothly
  const prevControlledRef = useRef(controlledPage);
  useEffect(() => {
    if (controlledPage === undefined || controlledPage === prevControlledRef.current) return;
    prevControlledRef.current = controlledPage;
    const clamped = Math.max(0, Math.min(totalPagesRef.current - 1, controlledPage));
    pageRef.current = clamped;
    armProgrammatic(clamped);
    scrollTrackTo(clamped, false);
  }, [controlledPage, armProgrammatic, scrollTrackTo]);

  // Measure first page natural height for intrinsic vertical modal/popover snap containers
  useLayoutEffect(() => {
    if (!intrinsic || resolvedAxis !== 'vertical') {
      setIntrinsicHeight(null);
      return;
    }
    const firstPage = firstPageRef.current;
    if (!firstPage) return;
    const inner = (firstPage.firstElementChild as HTMLElement | null) ?? firstPage;

    const measure = () => {
      const prevH = inner.style.height;
      const prevFlex = inner.style.flex;
      inner.style.height = 'auto';
      inner.style.flex = '0 0 auto';
      const h = Math.ceil(inner.getBoundingClientRect().height);
      inner.style.height = prevH;
      inner.style.flex = prevFlex;
      if (h > 0) {
        setIntrinsicHeight((prev) => (prev === h ? prev : h));
      }
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [intrinsic, resolvedAxis, pages.length, effectivePerPage]);

  // Sync page state on native scroll & scrollend
  const readPageFromScroll = useCallback((): number | null => {
    const track = trackRef.current;
    if (!track) return null;
    if (axisRef.current === 'horizontal') {
      const w = track.clientWidth;
      if (w <= 0) return null;
      return Math.max(0, Math.min(totalPagesRef.current - 1, Math.round(track.scrollLeft / w)));
    }
    const h = track.clientHeight;
    if (h <= 0) return null;
    return Math.max(0, Math.min(totalPagesRef.current - 1, Math.round(track.scrollTop / h)));
  }, []);

  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const track = trackRef.current;
      if (!track) return;

      const targetIdx = programmaticTargetRef.current;
      if (targetIdx !== null) {
        const size = axisRef.current === 'horizontal' ? track.clientWidth : track.clientHeight;
        const pos = axisRef.current === 'horizontal' ? track.scrollLeft : track.scrollTop;
        if (size > 0 && Math.abs(pos - targetIdx * size) <= ARRIVAL_TOLERANCE_PX) {
          clearProgrammatic();
        }
        return;
      }

      const idx = readPageFromScroll();
      if (idx === null || idx === pageRef.current) return;
      pageRef.current = idx;
      setRawPage(idx);
      onPageChangeRef.current?.(idx, totalPagesRef.current);
    });
  }, [clearProgrammatic, readPageFromScroll]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    let fallbackTimer: number | null = null;

    const finalize = () => {
      if (programmaticTargetRef.current !== null) {
        clearProgrammatic();
      }
      const idx = readPageFromScroll();
      if (idx === null) return;
      if (idx !== pageRef.current) {
        pageRef.current = idx;
        setRawPage(idx);
        onPageChangeRef.current?.(idx, totalPagesRef.current);
      }
      if (idx !== lastAnnouncedRef.current) {
        lastAnnouncedRef.current = idx;
        setStatusText(`Page ${idx + 1} of ${totalPagesRef.current} (${label})`);
      }
    };

    const hasSnapChange = 'onscrollsnapchange' in window;
    const hasScrollEnd = 'onscrollend' in window;
    if (hasSnapChange) {
      track.addEventListener('scrollsnapchange', finalize);
    }
    if (hasScrollEnd) {
      track.addEventListener('scrollend', finalize);
      return () => {
        if (hasSnapChange) track.removeEventListener('scrollsnapchange', finalize);
        track.removeEventListener('scrollend', finalize);
      };
    }

    const onScrollDebounced = () => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      fallbackTimer = window.setTimeout(finalize, 120);
    };
    track.addEventListener('scroll', onScrollDebounced, { passive: true });
    return () => {
      if (hasSnapChange) track.removeEventListener('scrollsnapchange', finalize);
      track.removeEventListener('scroll', onScrollDebounced);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    };
  }, [clearProgrammatic, label, readPageFromScroll]);

  // Calibrated wheel handler on Desktop (vertical snap) & on .snap-pad itself
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const total = totalPagesRef.current;
      if (total <= 1) return;

      const isHoriz = axisRef.current === 'horizontal';
      const primaryDelta = isHoriz
        ? Math.abs(e.deltaX) > Math.abs(e.deltaY)
          ? e.deltaX
          : e.target instanceof Element && e.target.closest('.snap-pad')
            ? e.deltaY
            : 0
        : Math.abs(e.deltaY) >= Math.abs(e.deltaX)
          ? e.deltaY
          : 0;

      if (primaryDelta === 0) return;

      const currentIdx = pageRef.current;
      const dir: -1 | 1 = primaryDelta > 0 ? 1 : -1;
      const canStep = (dir > 0 && currentIdx < total - 1) || (dir < 0 && currentIdx > 0);
      const now = performance.now();

      if (!canStep) {
        // Absorb trailing inertia at boundary so outer Deck doesn't misfire
        const gap = now - lastBoundaryWheelTsRef.current;
        if (now < boundaryGuardUntilRef.current) {
          lastBoundaryWheelTsRef.current = now;
          if (gap < 140) {
            boundaryGuardUntilRef.current = Math.min(now + 180, boundaryGuardUntilRef.current + 120);
          }
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      const { step, nextIndex } = wheelCtrlRef.current.onWheel({
        deltaY: primaryDelta,
        deltaMode: e.deltaMode,
        now,
        currentIndex: currentIdx,
        stageCount: total,
      });

      if (step === 0 || nextIndex === currentIdx) return;

      goToPage(nextIndex);
    };

    root.addEventListener('wheel', handleWheel, { passive: false });
    return () => root.removeEventListener('wheel', handleWheel);
  }, [goToPage]);

  const handleStepClick = (delta: -1 | 1) => {
    const nextIdx = Math.max(0, Math.min(totalPages - 1, page + delta));
    goToPage(nextIdx);
    // Redirect focus if the clicked step button becomes disabled (WCAG focus continuity)
    if (delta < 0 && nextIdx === 0 && document.activeElement === prevBtnRef.current) {
      nextBtnRef.current?.focus();
    } else if (delta > 0 && nextIdx === totalPages - 1 && document.activeElement === nextBtnRef.current) {
      prevBtnRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (totalPages <= 1) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (resolvedAxis === 'horizontal') {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        goToPage(page + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goToPage(page - 1);
      }
    } else {
      if (e.key === 'PageDown') {
        e.preventDefault();
        goToPage(page + 1);
      } else if (e.key === 'PageUp') {
        e.preventDefault();
        goToPage(page - 1);
      }
    }
  };

  const visibleDots = useMemo(
    () => getVisibleDotWindow(page, totalPages),
    [page, totalPages],
  );

  const showPad = totalPages > 1 || Boolean(slotEnd);
  const PrevIcon = resolvedAxis === 'horizontal' ? ChevronLeft : ChevronUp;
  const NextIcon = resolvedAxis === 'horizontal' ? ChevronRight : ChevronDown;

  return (
    <div
      ref={rootRef}
      className={cn('snap-pages', intrinsic && 'is-intrinsic', className)}
      style={
        intrinsic && resolvedAxis === 'vertical' && intrinsicHeight
          ? ({ '--snap-page-h': `${intrinsicHeight}px` } as React.CSSProperties)
          : undefined
      }
      data-snap-axis={resolvedAxis}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={trackRef}
        className={cn('snap-track', trackClassName)}
        data-snap-axis={resolvedAxis}
        data-snap-at-start={page <= 0 ? 'true' : 'false'}
        data-snap-at-end={page >= totalPages - 1 ? 'true' : 'false'}
        role="region"
        aria-roledescription="paged list"
        aria-label={label}
        onScroll={handleScroll}
        onTouchStart={clearProgrammatic}
      >
        {pages.length === 0 ? (
          empty ?? null
        ) : (
          pages.map((pageItems, pageIdx) => {
            const startIndex = pageIdx * effectivePerPage;
            return (
              <div
                key={pageIdx}
                ref={pageIdx === 0 ? firstPageRef : undefined}
                role="group"
                aria-roledescription="page"
                aria-label={`${pageIdx + 1} of ${totalPages}`}
                className="snap-page"
              >
                <div className={cn('snap-page-body', pageClassName)}>
                  {renderPage
                    ? renderPage(pageItems, pageIdx, startIndex)
                    : renderItem
                      ? pageItems.map((item, localIdx) =>
                          renderItem(item, startIndex + localIdx, localIdx),
                        )
                      : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      {showPad && (
        <nav
          className={cn('snap-pad', padClassName)}
          aria-label={`${label} pages`}
        >
          {totalPages > 1 && (
            <>
              <button
                ref={prevBtnRef}
                type="button"
                className="snap-pad-step"
                disabled={page <= 0}
                onClick={() => handleStepClick(-1)}
                aria-label={`Previous ${label} page`}
              >
                <PrevIcon size={13} />
              </button>

              <div className="snap-pad-dots">
                {visibleDots.map((idx) => (
                  <button
                    key={idx}
                    type="button"
                    className="snap-pad-dot"
                    aria-label={`Go to ${label} page ${idx + 1} of ${totalPages}`}
                    aria-current={idx === page ? 'true' : undefined}
                    onClick={() => goToPage(idx)}
                  />
                ))}
                {totalPages > MAX_VISIBLE_DOTS && (
                  <span className="snap-pad-count">
                    {page + 1}/{totalPages}
                  </span>
                )}
              </div>

              <button
                ref={nextBtnRef}
                type="button"
                className="snap-pad-step"
                disabled={page >= totalPages - 1}
                onClick={() => handleStepClick(1)}
                aria-label={`Next ${label} page`}
              >
                <NextIcon size={13} />
              </button>
            </>
          )}

          {slotEnd && <div className="snap-pad-slot">{slotEnd}</div>}
        </nav>
      )}

      <span className="sr-only" role="status" aria-live="polite">
        {statusText}
      </span>
    </div>
  );
}
