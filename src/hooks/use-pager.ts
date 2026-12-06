import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { useSize } from './use-viewport';

export interface CapacityOptions {
  itemWidth?: number;
  itemHeight?: number;
  gap?: number;
  min?: number;
  max?: number;
  orientation?: 'vertical' | 'horizontal' | 'grid';
}

export function useCapacity<T extends HTMLElement>(
  ref: RefObject<T | null>,
  options: CapacityOptions,
): number {
  const {
    itemWidth = 0,
    itemHeight = 0,
    gap = 0,
    min = 1,
    max = Number.POSITIVE_INFINITY,
    orientation = 'vertical',
  } = options;

  const { width, height } = useSize(ref);

  return useMemo(() => {
    const clamp = (count: number) => Math.max(min, Math.min(max, Math.floor(count)));

    if (orientation === 'horizontal') {
      if (width <= 0 || itemWidth <= 0) return min;
      return clamp((width + gap) / (itemWidth + gap));
    }

    if (orientation === 'grid') {
      const cols = width > 0 && itemWidth > 0 ? Math.max(1, Math.floor((width + gap) / (itemWidth + gap))) : 1;
      const rows = height > 0 && itemHeight > 0 ? Math.max(1, Math.floor((height + gap) / (itemHeight + gap))) : 1;
      return clamp(cols * rows);
    }

    if (height <= 0 || itemHeight <= 0) return min;
    return clamp((height + gap) / (itemHeight + gap));
  }, [width, height, itemWidth, itemHeight, gap, min, max, orientation]);
}

export interface PagerResult<T> {
  page: number;
  totalPages: number;
  items: T[];
  setPage: (next: number | ((current: number) => number)) => void;
  next: () => void;
  prev: () => void;
  canPrev: boolean;
  canNext: boolean;
  startIndex: number;
  endIndex: number;
}

export function usePager<T>(
  items: readonly T[],
  perPage: number,
  resetKey?: unknown,
): PagerResult<T> {
  const safePerPage = Math.max(1, Math.floor(perPage));
  const totalPages = Math.max(1, Math.ceil(items.length / safePerPage));
  const [rawPage, setRawPage] = useState(0);

  useEffect(() => {
    setRawPage(0);
  }, [resetKey]);

  const page = Math.max(0, Math.min(rawPage, totalPages - 1));

  const setPage = useCallback(
    (next: number | ((current: number) => number)) => {
      setRawPage((prev) => {
        const clampedPrev = Math.max(0, Math.min(prev, totalPages - 1));
        const target = typeof next === 'function' ? next(clampedPrev) : next;
        return Math.max(0, Math.min(target, totalPages - 1));
      });
    },
    [totalPages],
  );

  const next = useCallback(() => {
    setPage((p) => p + 1);
  }, [setPage]);

  const prev = useCallback(() => {
    setPage((p) => p - 1);
  }, [setPage]);

  const startIndex = page * safePerPage;
  const endIndex = Math.min(items.length, startIndex + safePerPage);
  const pageItems = useMemo(
    () => items.slice(startIndex, endIndex),
    [items, startIndex, endIndex],
  );

  return {
    page,
    totalPages,
    items: pageItems,
    setPage,
    next,
    prev,
    canPrev: page > 0,
    canNext: page < totalPages - 1,
    startIndex,
    endIndex,
  };
}
