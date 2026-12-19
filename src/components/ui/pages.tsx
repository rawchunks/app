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