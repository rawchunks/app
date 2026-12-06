import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { computePopoverPosition, type Align, type PopoverPosition, type Side } from '@/lib/dom/popover';
import { ownEscape } from '@/lib/dom/escape';
import { useTrap } from '@/hooks/use-trap';
import { useCoarse, useViewport } from '@/hooks/use-viewport';
import { cn } from '@/lib/utils';

let activeClickSuppressorCleanup: (() => void) | null = null;

function suppressOutsideClick(): void {
  if (typeof window === 'undefined') return;
  activeClickSuppressorCleanup?.();

  let timer = 0;
  const cleanup = () => {
    window.removeEventListener('click', blockClick, true);
    window.removeEventListener('mousedown', blockMouseEdge, true);
    window.removeEventListener('mouseup', blockMouseEdge, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    if (activeClickSuppressorCleanup === cleanup) {
      activeClickSuppressorCleanup = null;
    }
  };

  const blockClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    cleanup();
  };

  const blockMouseEdge = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const onPointerUp = (e: PointerEvent) => {
    e.stopPropagation();
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(cleanup, 80);
  };

  window.addEventListener('click', blockClick, true);
  window.addEventListener('mousedown', blockMouseEdge, true);
  window.addEventListener('mouseup', blockMouseEdge, true);
  window.addEventListener('pointerup', onPointerUp, true);
  timer = window.setTimeout(cleanup, 400);
  activeClickSuppressorCleanup = cleanup;
}

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  children: React.ReactNode;
  placement?: Side;
  align?: Align;
  gap?: number;
  padding?: number;
  matchAnchorWidth?: boolean;
  mobileSheet?: boolean;
  sheetTitle?: string;
  className?: string;
  style?: React.CSSProperties;
  role?: React.AriaRole;
  ariaLabel?: string;
  ignoreSelectors?: string[];
  guideAnchor?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
}

export const Popover: React.FC<PopoverProps> = ({
  open,
  onClose,
  anchorRef,
  children,
  placement = 'bottom',
  align = 'start',
  gap = 6,
  padding = 12,
  matchAnchorWidth = false,
  mobileSheet = false,
  sheetTitle,
  className,
  style,
  role = 'menu',
  ariaLabel,
  ignoreSelectors,
  guideAnchor,
  onKeyDown,
}) => {
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const sheetHadPointerDownRef = useRef(false);
  const sheetPointerStartedOnBackdropRef = useRef(false);

  const [pos, setPos] = useState<PopoverPosition | null>(null);
  const { width: viewportWidth } = useViewport();
  const isCoarse = useCoarse();
  const useSheet = mobileSheet && viewportWidth <= 768 && (isCoarse || viewportWidth <= 640);

  useTrap({
    active: open && useSheet,
    containerRef: contentRef,
    topSelector: '.popover-sheet',
    preferredRootSelector: '.popover-sheet-body',
    fallbackToContainer: true,
    restoreWhenBodyFocused: true,
  });

  useLayoutEffect(() => {
    if (!open || useSheet) {
      setPos(null);
      return;
    }
    let raf = 0;

    const update = () => {
      raf = 0;
      const next = computePopoverPosition(anchorRef.current, contentRef.current, {
        placement,
        align,
        gap,
        padding,
        matchAnchorWidth,
      });
      if (next) {
        setPos((prev) =>
          prev &&
          prev.top === next.top &&
          prev.left === next.left &&
          prev.maxHeight === next.maxHeight &&
          prev.maxWidth === next.maxWidth &&
          prev.placement === next.placement &&
          prev.minWidth === next.minWidth
            ? prev
            : next,
        );
      }
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };

    update();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    if (ro && contentRef.current) ro.observe(contentRef.current);
    if (ro && anchorRef.current) ro.observe(anchorRef.current);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);

    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, [open, useSheet, anchorRef, placement, align, gap, padding, matchAnchorWidth]);

  useEffect(() => {
    if (!open) {
      sheetHadPointerDownRef.current = false;
      sheetPointerStartedOnBackdropRef.current = false;
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('[data-guide-navigation]')) return;
      if (contentRef.current?.contains(target)) return;
      if (useSheet && backdropRef.current?.contains(target)) return;
      if (!useSheet && anchorRef.current?.contains(target)) return;
      if (ignoreSelectors?.some((sel) => target.closest(sel))) return;
      event.preventDefault();
      event.stopPropagation();
      suppressOutsideClick();
      closeRef.current();
    };

    const releaseEscape = ownEscape(() => {
      const shouldRestoreFocus = contentRef.current?.contains(document.activeElement);
      closeRef.current();
      if (shouldRestoreFocus && anchorRef.current?.isConnected) {
        anchorRef.current.focus({ preventScroll: true });
      }
    }, 30);

    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      releaseEscape();
    };
  }, [open, useSheet, anchorRef, ignoreSelectors]);

  if (!open || typeof document === 'undefined') return null;

  if (useSheet) {
    return createPortal(
      <div
        ref={backdropRef}
        className="popover-sheet-backdrop"
        onPointerDownCapture={(e) => {
          sheetHadPointerDownRef.current = true;
          sheetPointerStartedOnBackdropRef.current = e.target === e.currentTarget;
        }}
        onMouseDownCapture={(e) => {
          if (!sheetHadPointerDownRef.current) {
            sheetHadPointerDownRef.current = true;
            sheetPointerStartedOnBackdropRef.current = e.target === e.currentTarget;
          }
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onTouchEnd={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const startedOnBackdrop =
            !sheetHadPointerDownRef.current || sheetPointerStartedOnBackdropRef.current;
          sheetHadPointerDownRef.current = false;
          sheetPointerStartedOnBackdropRef.current = false;
          if (e.target === e.currentTarget && startedOnBackdrop) {
            e.preventDefault();
            closeRef.current();
          }
        }}
      >
        <div
          ref={contentRef}
          className={cn('popover-surface popover-sheet', className)}
          role={role}
          aria-modal={role === 'dialog' || role === 'alertdialog' ? true : undefined}
          aria-label={ariaLabel ?? sheetTitle}
          tabIndex={-1}
          data-guide={guideAnchor}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            sheetHadPointerDownRef.current = false;
            sheetPointerStartedOnBackdropRef.current = false;
            e.stopPropagation();
          }}
          onKeyDown={onKeyDown}
        >
          <div className="popover-sheet-handle" aria-hidden="true" />
          {sheetTitle && (
            <div className="popover-sheet-header">
              <span className="popover-sheet-title">{sheetTitle}</span>
              <button
                type="button"
                className="popover-sheet-close"
                aria-label="Close"
                onClick={() => closeRef.current()}
              >
                <X size={16} />
              </button>
            </div>
          )}
          <div className="popover-sheet-body">{children}</div>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={contentRef}
      className={cn('popover-surface popover-floating', className)}
      role={role}
      aria-label={ariaLabel}
      data-placement={pos?.placement ?? placement}
      data-guide={guideAnchor}
      style={{
        ...style,
        top: pos ? `${pos.top}px` : '-9999px',
        left: pos ? `${pos.left}px` : '-9999px',
        maxHeight: pos ? `${pos.maxHeight}px` : undefined,
        maxWidth: pos ? `${pos.maxWidth}px` : undefined,
        minWidth: pos?.minWidth ? `${pos.minWidth}px` : style?.minWidth,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
};
