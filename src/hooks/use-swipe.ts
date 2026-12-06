import { useCallback, useRef } from 'react';

export interface UseSwipeOptions {
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  threshold?: number;
  maxVerticalRatio?: number;
  disabled?: boolean;
}

export function useSwipe({
  onSwipeLeft,
  onSwipeRight,
  threshold = 48,
  maxVerticalRatio = 0.75,
  disabled = false,
}: UseSwipeOptions) {
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const latestRef = useRef({ onSwipeLeft, onSwipeRight, threshold, maxVerticalRatio, disabled });
  latestRef.current = { onSwipeLeft, onSwipeRight, threshold, maxVerticalRatio, disabled };

  const onTouchStart = useCallback((e: React.TouchEvent) => {
    if (latestRef.current.disabled || e.touches.length !== 1) return;
    startRef.current = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
    };
  }, []);

  const onTouchEnd = useCallback((e: React.TouchEvent) => {
    const start = startRef.current;
    startRef.current = null;
    const { disabled: isDisabled, threshold: minDx, maxVerticalRatio: ratio, onSwipeLeft: left, onSwipeRight: right } = latestRef.current;
    if (isDisabled || !start || e.changedTouches.length === 0) return;

    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (absX < minDx || absY > absX * ratio) return;
    if (dx < 0) left?.();
    else right?.();
  }, []);

  const onTouchCancel = useCallback(() => {
    startRef.current = null;
  }, []);

  return {
    onTouchStart,
    onTouchEnd,
    onTouchCancel,
  };
}
