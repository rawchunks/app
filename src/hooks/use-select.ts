import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { ownEscape } from '@/lib/dom/escape';

const LONG_PRESS_MS = 450;
const MOVE_CANCEL_PX = 10;

export interface RowGestures {
  onContextMenu: (e: React.MouseEvent<HTMLElement>) => void;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  consumeLongPress: () => boolean;
}

export interface UseSelectOptions {
  visibleIds: readonly string[];
  allIds: readonly string[];
  resetKey: string;
}

export interface SelectionState {
  selectedIds: ReadonlySet<string>;
  selectedCount: number;
  active: boolean;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  isSelected: (id: string) => boolean;
  toggle: (id: string, shiftKey?: boolean) => void;
  toggleVisibleAll: () => void;
  clear: () => void;
  bindRow: (id: string, selectable?: boolean) => RowGestures;
}