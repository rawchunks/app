import { useCallback, useEffect, useRef, type RefObject } from 'react';

export interface SnapWheelConfig {
  /** Cumulative normalized deltaY required to trigger a single stage step (px). */
  thresholdPx: number;
  /** Gap after which an incomplete gesture accumulator resets (ms). */
  pauseResetMs: number;
  /** Max inter-event gap treated as part of an ongoing trackpad inertia tail (ms). */
  inertiaGapMs: number;
  /** Minimum lock duration after a step before another step is allowed (ms). */
  minLockMs: number;
  /** Elapsed time after which a distinct high-velocity second flick can re-arm early (ms). */
  rearmAfterMs: number;
  /** Hard lock cap once inertia has either paused or a fresh gesture arrives (ms). */
  maxLockMs: number;
}

export const DEFAULT_SNAP_WHEEL_CONFIG: SnapWheelConfig = {
  thresholdPx: 72,
  pauseResetMs: 180,
  inertiaGapMs: 160,
  minLockMs: 480,
  rearmAfterMs: 550,
  maxLockMs: 950,
};

export function normalizeWheelDeltaY(deltaY: number, deltaMode: number): number {
  if (deltaMode === 1) return deltaY * 32;
  if (deltaMode === 2) return deltaY * 240;
  return deltaY;
}

export interface SnapWheelStepResult {
  step: -1 | 0 | 1;
  nextIndex: number;
}

export interface SnapWheelController {
  onWheel: (params: {
    deltaY: number;
    deltaMode?: number;
    now: number;
    currentIndex: number;
    stageCount: number;
  }) => SnapWheelStepResult;
  reset: () => void;
}

/**
 * Pure wheel-gesture state machine for mandatory vertical snap-decks.
 * - Ignores micro-brushes below `thresholdPx` (72px).
 * - Absorbs macOS trackpad inertia tails so ONE swipe (even a fast flick) moves
 *   EXACTLY ONE stage (`currentIndex ± 1`) and never skips intermediate stages.
 * - Re-arms cleanly after a deliberate pause (`>= inertiaGapMs` + `>= minLockMs`),
 *   a direction reversal (`>= minLockMs`), or a fresh higher-velocity flick after
 *   inertia has decayed (`>= rearmAfterMs`).
 */
export function createSnapWheelController(
  overrides: Partial<SnapWheelConfig> = {},
): SnapWheelController {
  const cfg: SnapWheelConfig = { ...DEFAULT_SNAP_WHEEL_CONFIG, ...overrides };

  let accum = 0;
  let lastWheelTs = 0;
  let locked = false;
  let lockedAt = 0;
  let lockDir: -1 | 1 = 1;
  let minAbsDeltaSinceLock = Infinity;

  const reset = () => {
    accum = 0;
    lastWheelTs = 0;
    locked = false;
    lockedAt = 0;
    minAbsDeltaSinceLock = Infinity;
  };

  const onWheel: SnapWheelController['onWheel'] = ({
    deltaY,
    deltaMode = 0,
    now,
    currentIndex,
    stageCount,
  }) => {
    if (stageCount <= 1 || deltaY === 0) {
      return { step: 0, nextIndex: currentIndex };
    }

    const norm = normalizeWheelDeltaY(deltaY, deltaMode);
    const absDelta = Math.abs(norm);
    const dir: -1 | 1 = norm > 0 ? 1 : -1;
    const gapMs = lastWheelTs > 0 ? now - lastWheelTs : Infinity;
    lastWheelTs = now;

    if (locked) {
      const elapsed = now - lockedAt;
      const reversed = dir !== lockDir;
      const paused = gapMs >= cfg.inertiaGapMs;
      const freshSpikeAfterDecay =
        elapsed >= cfg.rearmAfterMs &&
        minAbsDeltaSinceLock < absDelta &&
        absDelta >= Math.max(32, minAbsDeltaSinceLock * 2.2);
      const hardCapWithFreshIntent =
        elapsed >= cfg.maxLockMs && (paused || reversed || absDelta >= 28);

      const canUnlock =
        (elapsed >= cfg.minLockMs && (paused || reversed)) ||
        freshSpikeAfterDecay ||
        hardCapWithFreshIntent;

      if (!canUnlock) {
        if (absDelta < minAbsDeltaSinceLock) {
          minAbsDeltaSinceLock = absDelta;
        }
        return { step: 0, nextIndex: currentIndex };
      }

      locked = false;
      accum = 0;
      minAbsDeltaSinceLock = Infinity;
    }

    // Reset incomplete gesture accumulator on pause or direction reversal
    if (gapMs > cfg.pauseResetMs || (accum !== 0 && Math.sign(accum) !== dir)) {
      accum = 0;
    }

    accum += norm;

    if (Math.abs(accum) < cfg.thresholdPx) {
      return { step: 0, nextIndex: currentIndex };
    }

    const clampedNext = Math.max(0, Math.min(stageCount - 1, currentIndex + dir));
    accum = 0;

    if (clampedNext === currentIndex) {
      return { step: 0, nextIndex: currentIndex };
    }

    locked = true;
    lockedAt = now;
    lockDir = dir;
    minAbsDeltaSinceLock = absDelta;

    return { step: dir, nextIndex: clampedNext };
  };

  return { onWheel, reset };
}

function canInnerElementScroll(
  target: EventTarget | null,
  deltaY: number,
  boundary: HTMLElement,
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.classList.contains('snap-track') && node.dataset.snapAxis === 'vertical') {
      if (deltaY > 0 && node.dataset.snapAtEnd !== 'true') return true;
      if (deltaY < 0 && node.dataset.snapAtStart !== 'true') return true;
    }
    if (node.scrollHeight > node.clientHeight + 1) {
      const style = window.getComputedStyle(node);
      const oy = style.overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1) {
          return true;
        }
        if (deltaY < 0 && node.scrollTop > 1) {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

export interface UseSnapDeckOptions {
  deckRef: RefObject<HTMLElement | null>;
  stageCount: number;
  activeIndex: number;
  onStep: (nextIndex: number) => void;
  disabled?: boolean;
}

/**
 * Shared calibrated wheel controller for mandatory vertical CSS snap-decks.
 * Preserves native touch scroll-snap while preventing trackpad micro-brushes
 * and macOS inertia tails from jumping or skipping intermediate stages.
 */
export function useSnapDeck({
  deckRef,
  stageCount,
  activeIndex,
  onStep,
  disabled = false,
}: UseSnapDeckOptions): { scrollToStage: (index: number) => void } {
  const controllerRef = useRef<SnapWheelController>(createSnapWheelController());
  const stageCountRef = useRef(stageCount);
  const activeIndexRef = useRef(activeIndex);
  const onStepRef = useRef(onStep);

  stageCountRef.current = stageCount;
  activeIndexRef.current = activeIndex;
  onStepRef.current = onStep;

  const scrollToStage = useCallback(
    (index: number) => {
      const count = stageCountRef.current;
      if (count <= 0) return;
      const clamped = Math.max(0, Math.min(count - 1, index));
      activeIndexRef.current = clamped;
      controllerRef.current.reset();
      onStepRef.current(clamped);

      const deck = deckRef.current;
      if (!deck) return;
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      deck.scrollTo({
        top: clamped * deck.clientHeight,
        behavior: reducedMotion ? 'instant' : 'smooth',
      });
    },
    [deckRef],
  );

  useEffect(() => {
    if (disabled) return;
    const deck = deckRef.current;
    if (!deck) return;

    const handleWheel = (e: WheelEvent) => {
      // Allow pinch-to-zoom and horizontal shelf gestures naturally
      if (e.ctrlKey) return;
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;

      // Never hijack wheel events inside modals or floating popovers/sheets
      if (
        e.target instanceof Element &&
        e.target.closest(
          '.modal-overlay, .popover-panel, .popover-floating, .popover-sheet, .popover-sheet-backdrop',
        )
      ) {
        return;
      }

      const normDeltaY = normalizeWheelDeltaY(e.deltaY, e.deltaMode);
      if (normDeltaY === 0) return;

      // Respect genuine inner scrollable containers
      if (canInnerElementScroll(e.target, normDeltaY, deck)) {
        controllerRef.current.reset();
        return;
      }

      e.preventDefault();

      const count = stageCountRef.current;
      const currentIdx = Math.max(0, Math.min(count - 1, activeIndexRef.current));
      const { step, nextIndex } = controllerRef.current.onWheel({
        deltaY: e.deltaY,
        deltaMode: e.deltaMode,
        now: performance.now(),
        currentIndex: currentIdx,
        stageCount: count,
      });

      if (step === 0 || nextIndex === currentIdx) return;

      activeIndexRef.current = nextIndex;
      onStepRef.current(nextIndex);

      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      deck.scrollTo({
        top: nextIndex * deck.clientHeight,
        behavior: reducedMotion ? 'instant' : 'smooth',
      });
    };

    deck.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      deck.removeEventListener('wheel', handleWheel);
    };
  }, [deckRef, disabled]);

  return { scrollToStage };
}
