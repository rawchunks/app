import React, { useState, useRef, useEffect, useLayoutEffect, useId, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { computePopoverPosition } from '@/lib/dom/popover';
import { useCoarse } from '@/hooks/use-viewport';
import { cn } from '@/lib/utils';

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
const FORWARD_REF_TYPE = Symbol.for('react.forward_ref');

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

function canCloneChild(node: React.ReactNode): node is React.ReactElement<Record<string, any>> {
  if (!React.isValidElement(node)) return false;
  if (node.type === React.Fragment) return false;
  const props = node.props as Record<string, any>;
  if (props.disabled) return false;
  if (typeof node.type === 'string') return true;
  return (
    typeof node.type === 'object' &&
    node.type !== null &&
    '$$typeof' in node.type &&
    (node.type as { $$typeof?: symbol }).$$typeof === FORWARD_REF_TYPE
  );
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else if (typeof ref === 'object' && 'current' in ref) {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

function composeHandler<E>(
  ours: (event: E) => void,
  theirs?: (event: E) => void,
): (event: E) => void {
  if (!theirs) return ours;
  return (event: E) => {
    theirs(event);
    ours(event);
  };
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
  const isCoarse = useCoarse();
  const [isVisible, setIsVisible] = useState(false);
  const [triggerMode, setTriggerMode] = useState<'hover' | 'focus'>('hover');
  const anchorRef = useRef<HTMLElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredRef = useRef(false);
  const tokenRef = useRef<symbol>(Symbol('tooltip'));

  const useClone = !className && !style && canCloneChild(children);

  const clearShowTimer = useCallback(() => {
    if (showTimerRef.current) {
      clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
  }, []);

  const hideImmediate = useCallback(() => {
    hoveredRef.current = false;
    clearShowTimer();
    releaseActiveTooltip(tokenRef.current);
    setIsVisible(false);
  }, [clearShowTimer]);

  const calculatePosition = useCallback(() => {
    const anchor = anchorRef.current;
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
  }, [position, hideImmediate]);

  const hasTitle = Boolean(title && title.trim());

  const showHover = useCallback(() => {
    if (!hasTitle || isCoarse) return;
    hoveredRef.current = true;
    dismissOtherTooltip(tokenRef.current);
    clearShowTimer();
    showTimerRef.current = setTimeout(() => {
      showTimerRef.current = null;
      const el = anchorRef.current;
      if (!el || !el.isConnected || !hoveredRef.current) return;
      if (el.matches(':hover') && !el.querySelector('[data-tooltip-anchor]:hover')) {
        claimActiveTooltip(tokenRef.current, hideImmediate);
        setTriggerMode('hover');
        setIsVisible(true);
      }
    }, HOVER_DELAY_MS);
  }, [hasTitle, isCoarse, clearShowTimer, hideImmediate]);

  const handleFocusCapture = useCallback((e: React.FocusEvent) => {
    if (!hasTitle || isCoarse) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    let isKeyboardFocus = false;
    try {
      isKeyboardFocus = target.matches(':focus-visible');
    } catch {
      isKeyboardFocus = false;
    }
    if (!isKeyboardFocus) return;
    const nested = target.closest('[data-tooltip-anchor]');
    if (nested && nested !== anchorRef.current) return;
    clearShowTimer();
    claimActiveTooltip(tokenRef.current, hideImmediate);
    setTriggerMode('focus');
    setIsVisible(true);
  }, [hasTitle, isCoarse, clearShowTimer, hideImmediate]);

  const handleBlurCapture = useCallback((e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (next && anchorRef.current?.contains(next)) return;
    hideImmediate();
  }, [hideImmediate]);

  useLayoutEffect(() => {
    if (isVisible) {
      calculatePosition();
    }
  }, [isVisible, title, description, shortcut, position, calculatePosition]);

  useEffect(() => {
    if (useClone) return;
    const wrapper = anchorRef.current;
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
  }, [useClone, isVisible, tooltipId]);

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
      const el = anchorRef.current;
      if (!el || !el.isConnected) {
        hideImmediate();
        return;
      }
      const target = e.target as Element | null;
      const nestedAnchor = target?.closest?.('[data-tooltip-anchor]');
      if (nestedAnchor && nestedAnchor !== el && el.contains(nestedAnchor)) {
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
      if (
        !inRect ||
        !targetInside ||
        !el.matches(':hover') ||
        Boolean(el.querySelector('[data-tooltip-anchor]:hover'))
      ) {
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
  }, [isVisible, triggerMode, hideImmediate]);

  useEffect(() => {
    const token = tokenRef.current;
    return () => {
      clearShowTimer();
      releaseActiveTooltip(token);
    };
  }, [clearShowTimer]);

  const portal =
    isVisible && typeof document !== 'undefined'
      ? createPortal(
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
        )
      : null;

  if (useClone) {
    const child = children as React.ReactElement<Record<string, any>>;
    const childProps = child.props;
    const childRef = childProps.ref as React.Ref<HTMLElement> | undefined;
    const mergedRef = (node: HTMLElement | null) => {
      anchorRef.current = node;
      assignRef(childRef, node);
    };

    return (
      <>
        {React.cloneElement(child, {
          ref: mergedRef,
          'data-tooltip-anchor': '',
          'aria-describedby': childProps['aria-describedby'] ?? (isVisible ? tooltipId : undefined),
          onMouseEnter: composeHandler(showHover, childProps.onMouseEnter),
          onMouseLeave: composeHandler(hideImmediate, childProps.onMouseLeave),
          onPointerLeave: composeHandler(hideImmediate, childProps.onPointerLeave),
          onPointerDownCapture: composeHandler(hideImmediate, childProps.onPointerDownCapture),
          onClickCapture: composeHandler(hideImmediate, childProps.onClickCapture),
          onFocusCapture: composeHandler(handleFocusCapture, childProps.onFocusCapture),
          onBlurCapture: composeHandler(handleBlurCapture, childProps.onBlurCapture),
        })}
        {portal}
      </>
    );
  }

  return (
    <span
      ref={anchorRef as React.RefObject<HTMLSpanElement>}
      className={cn('daw-tooltip-wrapper', className)}
      style={style}
      data-tooltip-anchor=""
      onMouseEnter={showHover}
      onMouseLeave={hideImmediate}
      onPointerLeave={hideImmediate}
      onPointerDownCapture={hideImmediate}
      onClickCapture={hideImmediate}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      {children}
      {portal}
    </span>
  );
};
