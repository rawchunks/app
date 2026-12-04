import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { computePopoverPosition, type Align, type PopoverPosition, type Side } from '@/hooks/use-popover';
import { ownEscape } from '@/hooks/dismissal';
import { cn } from '@/lib/utils';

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

function isMobileSheetViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= 768 && (window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 640);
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
  const contentRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const [pos, setPos] = useState<PopoverPosition | null>(null);
  const [useSheet, setUseSheet] = useState(() => mobileSheet && isMobileSheetViewport());

  useEffect(() => {
    if (!open) return;
    const syncSheet = () => setUseSheet(mobileSheet && isMobileSheetViewport());
    syncSheet();
    window.addEventListener('resize', syncSheet);
    return () => window.removeEventListener('resize', syncSheet);
  }, [open, mobileSheet]);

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
    const ro = new ResizeObserver(schedule);
    if (contentRef.current) ro.observe(contentRef.current);
    if (anchorRef.current) ro.observe(anchorRef.current);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, [open, useSheet, anchorRef, placement, align, gap, padding, matchAnchorWidth]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('[data-guide-navigation]')) return;
      if (contentRef.current?.contains(target)) return;
      if (!useSheet && anchorRef.current?.contains(target)) return;
      if (ignoreSelectors?.some((sel) => target.closest(sel))) return;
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

  useEffect(() => {
    if (!open || !useSheet) return;
    const opener = document.activeElement as HTMLElement | null;
    const focusSelector =
      'button:not(:disabled), a[href], input:not(:disabled):not([type="file"]), textarea:not(:disabled), select:not(:disabled), [role="option"], [role="menuitem"], [tabindex="0"]';

    const frame = requestAnimationFrame(() => {
      const sheet = contentRef.current;
      if (!sheet || sheet.contains(document.activeElement)) return;
      const body = sheet.querySelector<HTMLElement>('.popover-sheet-body');
      const target =
        body?.querySelector<HTMLElement>(focusSelector) ??
        sheet.querySelector<HTMLElement>(focusSelector) ??
        sheet;
      target.focus({ preventScroll: true });
    });

    const handleTabTrap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      const sheet = contentRef.current;
      if (!sheet) return;
      const top = [...document.querySelectorAll<HTMLElement>('.popover-sheet')].at(-1);
      if (sheet !== top) return;
      const controls = [...sheet.querySelectorAll<HTMLElement>(focusSelector)].filter(
        (node) => !node.closest('[inert], [aria-hidden="true"]') && node.getClientRects().length > 0,
      );
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !last) {
        event.preventDefault();
        sheet.focus({ preventScroll: true });
        return;
      }
      if (event.shiftKey && (document.activeElement === first || !sheet.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !sheet.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleTabTrap);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleTabTrap);
      const active = document.activeElement;
      if (
        opener?.isConnected &&
        (!active || active === document.body || contentRef.current?.contains(active))
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, useSheet]);

  if (!open || typeof document === 'undefined') return null;

  if (useSheet) {
    return createPortal(
      <div
        className="popover-sheet-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) closeRef.current();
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
          onClick={(e) => e.stopPropagation()}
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
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
};
