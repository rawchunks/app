import React, { useState, useRef, useEffect, useLayoutEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { computePopoverPosition } from '@/hooks/use-popover';

export interface TooltipProps {
  title: string;
  description?: string;
  shortcut?: string;
  position?: 'top' | 'bottom' | 'left' | 'right';
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

const HOVER_DELAY_MS = 320;

let activeTooltip: { token: symbol; hide: () => void } | null = null;

function dismissOtherTooltip(token: symbol): void {
  if (activeTooltip && activeTooltip.token !== token) {
    const prev = activeTooltip;
    activeTooltip = null;
    prev.hide();
  }
}

function claimActiveTooltip(token: symbol, hide: () => void): void {
  dismissOtherTooltip(token);
  activeTooltip = { token, hide };
}

function releaseActiveTooltip(token: symbol): void {
  if (activeTooltip?.token === token) {
    activeTooltip = null;
  }
}

function isTouchPrimary(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(hover: none)').matches || window.matchMedia('(pointer: coarse)').matches;
}

export const Tooltip: React.FC<TooltipProps> = ({
  title,
  description,
  shortcut,
  position = 'top',
  children,
  className = '',
  style,
}) => {
  const tooltipId = useId();
  const [isVisible, setIsVisible] = useState(false);
  const [triggerMode, setTriggerMode] = useState<'hover' | 'focus'>('hover');
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredRef = useRef(false);
  const tokenRef = useRef<symbol>(Symbol('tooltip'));

  const clearShowTimer = () => {
    if (showTimerRef.current) {
      clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
  };

  const hideImmediate = () => {
    hoveredRef.current = false;
    clearShowTimer();
    releaseActiveTooltip(tokenRef.current);
    setIsVisible(false);
  };

  const calculatePosition = () => {
    const anchor = wrapperRef.current;
    const bubble = bubbleRef.current;
    if (!anchor || !bubble) return;
    const pos = computePopoverPosition(anchor, bubble, {
      placement: position,
      align: 'center',
      gap: 8,
      padding: 12,
      fallbackWidth: 220,
      fallbackHeight: 40,
    });
    if (!pos) {
      hideImmediate();
      return;
    }
    bubble.style.setProperty('--tooltip-top', `${pos.top}px`);
    bubble.style.setProperty('--tooltip-left', `${pos.left}px`);
  };

  const hasTitle = Boolean(title && title.trim());

  const showHover = () => {
    if (!hasTitle || isTouchPrimary()) return;
    hoveredRef.current = true;
    dismissOtherTooltip(tokenRef.current);
    clearShowTimer();
    showTimerRef.current = setTimeout(() => {
      showTimerRef.current = null;
      const el = wrapperRef.current;
      if (!el || !el.isConnected || !hoveredRef.current) return;
      if (el.matches(':hover') && !el.querySelector('.daw-tooltip-wrapper:hover')) {
        claimActiveTooltip(tokenRef.current, hideImmediate);
        setTriggerMode('hover');
        setIsVisible(true);
      }
    }, HOVER_DELAY_MS);
  };

  const handleFocusCapture = (e: React.FocusEvent) => {
    if (!hasTitle || isTouchPrimary()) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    let isKeyboardFocus = false;
    try {
      isKeyboardFocus = target.matches(':focus-visible');
    } catch {
      isKeyboardFocus = false;
    }
    if (!isKeyboardFocus) return;
    const nested = target.closest('.daw-tooltip-wrapper');
    if (nested && nested !== wrapperRef.current) return;
    clearShowTimer();
    claimActiveTooltip(tokenRef.current, hideImmediate);
    setTriggerMode('focus');
    setIsVisible(true);
  };

  const handleBlurCapture = (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (next && wrapperRef.current?.contains(next)) return;
    hideImmediate();
  };

  useLayoutEffect(() => {
    if (isVisible) {
      calculatePosition();
    }
  }, [isVisible, title, description, shortcut, position]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const target = wrapper.firstElementChild as HTMLElement | null;
    if (!target) return;
    if (isVisible) {
      const prev = target.getAttribute('aria-describedby');
      if (!prev) {
        target.setAttribute('aria-describedby', tooltipId);
        return () => {
          if (target.getAttribute('aria-describedby') === tooltipId) {
            target.removeAttribute('aria-describedby');
          }
        };
      }
    }
    return undefined;
  }, [isVisible, tooltipId]);

  useEffect(() => {
    if (!isVisible) return;

    const handleDismiss = () => hideImmediate();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || triggerMode === 'hover') {
        hideImmediate();
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (triggerMode === 'focus') return;
      const el = wrapperRef.current;
      if (!el || !el.isConnected) {
        hideImmediate();
        return;
      }
      const target = e.target as Element | null;
      const nestedWrapper = target?.closest?.('.daw-tooltip-wrapper');
      if (nestedWrapper && nestedWrapper !== el && el.contains(nestedWrapper)) {
        hideImmediate();
        return;
      }
      const rect = el.getBoundingClientRect();
      const inRect =
        rect.width > 0 &&
        rect.height > 0 &&
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      const targetInside = !target || target === (window as unknown) || el.contains(target);
      if (!inRect || !targetInside || !el.matches(':hover') || Boolean(el.querySelector('.daw-tooltip-wrapper:hover'))) {
        hideImmediate();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true, capture: true });
    window.addEventListener('pointerdown', handleDismiss, true);
    window.addEventListener('click', handleDismiss, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('wheel', handleDismiss, { passive: true, capture: true });
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('popstate', handleDismiss);
    window.addEventListener('blur', handleDismiss);
    document.addEventListener('mouseleave', handleDismiss);
    document.addEventListener('visibilitychange', handleDismiss);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('pointerdown', handleDismiss, true);
      window.removeEventListener('click', handleDismiss, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('wheel', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('popstate', handleDismiss);
      window.removeEventListener('blur', handleDismiss);
      document.removeEventListener('mouseleave', handleDismiss);
      document.removeEventListener('visibilitychange', handleDismiss);
    };
  }, [isVisible, triggerMode]);

  useEffect(() => {
    const token = tokenRef.current;
    return () => {
      clearShowTimer();
      releaseActiveTooltip(token);
    };
  }, []);

  return (
    <div
      ref={wrapperRef}
      className={`daw-tooltip-wrapper ${className}`.trim()}
      style={style}
      onMouseEnter={showHover}
      onMouseLeave={hideImmediate}
      onPointerLeave={hideImmediate}
      onPointerDownCapture={hideImmediate}
      onClickCapture={hideImmediate}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      {children}
      {isVisible &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={bubbleRef}
            id={tooltipId}
            className="daw-tooltip-bubble daw-tooltip-portal"
            role="tooltip"
          >
            <div className="daw-tooltip-head">
              <span className="daw-tooltip-title">{title}</span>
              {shortcut && <kbd className="daw-tooltip-kbd">{shortcut}</kbd>}
            </div>
            {description && <div className="daw-tooltip-desc">{description}</div>}
          </div>,
          document.body,
        )}
    </div>
  );
};
