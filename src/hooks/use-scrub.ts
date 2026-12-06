import { useCallback, useRef, useState } from 'react';

export interface UseScrubOptions {
  duration: number;
  currentTime: number;
  onSeek: (time: number) => void;
  step?: number;
  coarseStep?: number;
  disabled?: boolean;
  onScrubStart?: () => void;
  onScrubEnd?: () => void;
}

export function useScrub<T extends HTMLElement = HTMLDivElement>({
  duration,
  currentTime,
  onSeek,
  step = 5,
  coarseStep = 15,
  disabled = false,
  onScrubStart,
  onScrubEnd,
}: UseScrubOptions) {
  const ref = useRef<T | null>(null);
  const draggingRef = useRef(false);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const latestRef = useRef({ duration, currentTime, onSeek, step, coarseStep, disabled, onScrubStart, onScrubEnd });
  latestRef.current = { duration, currentTime, onSeek, step, coarseStep, disabled, onScrubStart, onScrubEnd };

  const seekAtClientX = useCallback((clientX: number) => {
    const { duration: total, onSeek: seek, disabled: isDisabled } = latestRef.current;
    const el = ref.current;
    if (isDisabled || !el || total <= 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seek(pct * total);
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<T>) => {
    if (latestRef.current.disabled) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    draggingRef.current = true;
    setIsScrubbing(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch { }
    latestRef.current.onScrubStart?.();
    seekAtClientX(e.clientX);
  }, [seekAtClientX]);

  const onPointerMove = useCallback((e: React.PointerEvent<T>) => {
    if (!draggingRef.current) return;
    seekAtClientX(e.clientX);
  }, [seekAtClientX]);

  const finishScrub = useCallback((e: React.PointerEvent<T>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setIsScrubbing(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch { }
    latestRef.current.onScrubEnd?.();
  }, []);

  const onKeyDown = useCallback((e: React.KeyboardEvent<T>) => {
    const { duration: total, currentTime: now, onSeek: seek, step: fine, coarseStep: coarse, disabled: isDisabled } = latestRef.current;
    if (isDisabled || total <= 0) return;
    const delta = e.shiftKey ? coarse : fine;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      seek(Math.min(total, now + delta));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      seek(Math.max(0, now - delta));
    } else if (e.key === 'Home') {
      e.preventDefault();
      seek(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      seek(total);
    }
  }, []);

  const safeMax = Math.max(0, Math.round(duration));
  const safeNow = Math.max(0, Math.min(safeMax, Math.round(currentTime)));

  return {
    ref,
    isScrubbing,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finishScrub,
      onPointerCancel: finishScrub,
      onKeyDown,
    },
    ariaProps: {
      role: 'slider' as const,
      tabIndex: disabled ? -1 : 0,
      'aria-valuemin': 0,
      'aria-valuemax': safeMax,
      'aria-valuenow': safeNow,
      'aria-disabled': disabled || undefined,
    },
  };
}
