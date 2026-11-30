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

  const clearTimers = () => {
    if (showTimerRef.current) {
      clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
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
      setIsVisible(false);
      return;
    }
    bubble.style.setProperty('--tooltip-top', `${pos.top}px`);
    bubble.style.setProperty('--tooltip-left', `${pos.left}px`);
  };

  const hasTitle = Boolean(title && title.trim());

  const showHover = () => {
    if (!hasTitle) return;
    if (typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches) {
      return;
    }
    clearTimers();
    showTimerRef.current = setTimeout(() => {
      const el = wrapperRef.current;
      if (el && el.matches(':hover') && !el.querySelector('.daw-tooltip-wrapper:hover')) {
        setTriggerMode('hover');
        setIsVisible(true);
      }
    }, 100);
  };

  const hideImmediate = () => {
    clearTimers();
    setIsVisible(false);
  };

  const handleFocusCapture = (e: React.FocusEvent) => {
    if (!hasTitle) return;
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
    clearTimers();
    setTriggerMode('focus');
    setIsVisible(true);
  };

  const handleBlurCapture = (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (next && wrapperRef.current?.contains(next)) return;
    hideImmediate();
  };

  const handlePointerDownCapture = () => {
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
      if (!el) {
        hideImmediate();
        return;
      }
      const rect = el.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside || !el.matches(':hover') || el.querySelector('.daw-tooltip-wrapper:hover')) {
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
    };
  }, [isVisible, triggerMode]);

  useEffect(() => clearTimers, []);

  return (
    <div
      ref={wrapperRef}
      className={`daw-tooltip-wrapper ${className}`.trim()}
      style={style}
      onMouseEnter={showHover}
      onMouseLeave={hideImmediate}
      onPointerLeave={hideImmediate}
      onPointerDownCapture={handlePointerDownCapture}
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
