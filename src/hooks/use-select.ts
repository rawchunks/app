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

export function useSelect({ visibleIds, allIds, resetKey }: UseSelectOptions): SelectionState {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const visibleIdsRef = useRef(visibleIds);
  visibleIdsRef.current = visibleIds;
  const lastToggledRef = useRef<string | null>(null);
  const prevResetKeyRef = useRef(resetKey);

  const pressRef = useRef<{
    id: string;
    timer: number;
    startX: number;
    startY: number;
  } | null>(null);
  const suppressClickRef = useRef<{ id: string; timer: number } | null>(null);

  const cancelPress = useCallback(() => {
    if (pressRef.current) {
      window.clearTimeout(pressRef.current.timer);
      pressRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelPress();
      if (suppressClickRef.current) {
        window.clearTimeout(suppressClickRef.current.timer);
        suppressClickRef.current = null;
      }
    };
  }, [cancelPress]);

  // Clear selection when folder/filter/search resetKey changes after initial mount
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    cancelPress();
    lastToggledRef.current = null;
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, [resetKey, cancelPress]);

  // Prune IDs that are no longer in the active list (e.g., deleted tracks)
  const allIdSet = useMemo(() => new Set(allIds), [allIds]);
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (allIdSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [allIdSet]);

  const active = selectedIds.size > 0;

  const clear = useCallback(() => {
    cancelPress();
    lastToggledRef.current = null;
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, [cancelPress]);

  useEffect(() => (active ? ownEscape(clear, 5) : undefined), [active, clear]);

  const toggle = useCallback((id: string, shiftKey = false) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const shouldSelect = !next.has(id);
      const anchor = lastToggledRef.current;
      const currentVisible = visibleIdsRef.current;
      if (shiftKey && prev.size > 0 && anchor && anchor !== id) {
        const startIdx = currentVisible.indexOf(anchor);
        const endIdx = currentVisible.indexOf(id);
        if (startIdx >= 0 && endIdx >= 0) {
          const lo = Math.min(startIdx, endIdx);
          const hi = Math.max(startIdx, endIdx);
          for (let i = lo; i <= hi; i++) {
            const targetId = currentVisible[i];
            if (shouldSelect) next.add(targetId);
            else next.delete(targetId);
          }
          lastToggledRef.current = id;
          return next;
        }
      }
      if (shouldSelect) next.add(id);
      else next.delete(id);
      lastToggledRef.current = next.size > 0 ? id : null;
      return next;
    });
  }, []);

  const visibleSelectedCount = useMemo(() => {
    if (selectedIds.size === 0 || visibleIds.length === 0) return 0;
    let count = 0;
    for (const id of visibleIds) {
      if (selectedIds.has(id)) count++;
    }
    return count;
  }, [selectedIds, visibleIds]);

  const allVisibleSelected = visibleIds.length > 0 && visibleSelectedCount === visibleIds.length;
  const someVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount < visibleIds.length;

  const toggleVisibleAll = useCallback(() => {
    const currentVisible = visibleIdsRef.current;
    if (currentVisible.length === 0) return;
    setSelectedIds((prev) => {
      const allIn = currentVisible.every((id) => prev.has(id));
      const next = new Set(prev);
      if (allIn) {
        for (const id of currentVisible) next.delete(id);
      } else {
        for (const id of currentVisible) next.add(id);
      }
      if (next.size === 0) lastToggledRef.current = null;
      return next;
    });
  }, []);

  const isSelected = useCallback((id: string) => selectedIds.has(id), [selectedIds]);

  const bindRow = useCallback(
    (id: string, selectable = true): RowGestures => ({
      onContextMenu: (e) => {
        if (!selectable) return;
        if (e.target instanceof Node && !e.currentTarget.contains(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        toggle(id);
      },
      onPointerDown: (e) => {
        if (!selectable) return;
        if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
        if (e.target instanceof Node && !e.currentTarget.contains(e.target)) return;
        cancelPress();
        const startX = e.clientX;
        const startY = e.clientY;
        const timer = window.setTimeout(() => {
          pressRef.current = null;
          if (suppressClickRef.current) {
            window.clearTimeout(suppressClickRef.current.timer);
          }
          suppressClickRef.current = {
            id,
            timer: window.setTimeout(() => {
              if (suppressClickRef.current?.id === id) {
                suppressClickRef.current = null;
              }
            }, 600),
          };
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(12);
          }
          toggle(id);
        }, LONG_PRESS_MS);
        pressRef.current = { id, timer, startX, startY };
      },
      onPointerMove: (e) => {
        const activePress = pressRef.current;
        if (!activePress || activePress.id !== id) return;
        if (Math.hypot(e.clientX - activePress.startX, e.clientY - activePress.startY) > MOVE_CANCEL_PX) {
          cancelPress();
        }
      },
      onPointerUp: cancelPress,
      onPointerCancel: cancelPress,
      consumeLongPress: () => {
        if (suppressClickRef.current?.id !== id) return false;
        window.clearTimeout(suppressClickRef.current.timer);
        suppressClickRef.current = null;
        return true;
      },
    }),
    [cancelPress, toggle],
  );

  return {
    selectedIds,
    selectedCount: selectedIds.size,
    active,
    allVisibleSelected,
    someVisibleSelected,
    isSelected,
    toggle,
    toggleVisibleAll,
    clear,
    bindRow,
  };
}
