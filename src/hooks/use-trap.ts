import { useEffect, type RefObject } from 'react';

const DEFAULT_FOCUS_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled):not([type="file"]), textarea:not(:disabled), select:not(:disabled), [role="option"], [role="menuitem"], [tabindex="0"]';

export interface UseTrapOptions {
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  topSelector?: string;
  preferredRootSelector?: string;
  initialFocusSelector?: string;
  focusSelector?: string;
  yieldToSelectors?: readonly string[];
  fallbackToContainer?: boolean;
  restoreWhenBodyFocused?: boolean;
}

function isFocusableVisible(node: HTMLElement): boolean {
  return !node.closest('[inert], [aria-hidden="true"]') && node.getClientRects().length > 0;
}

export function useTrap({
  active,
  containerRef,
  topSelector,
  preferredRootSelector,
  initialFocusSelector = DEFAULT_FOCUS_SELECTOR,
  focusSelector = DEFAULT_FOCUS_SELECTOR,
  yieldToSelectors,
  fallbackToContainer = false,
  restoreWhenBodyFocused = false,
}: UseTrapOptions): void {
  const yieldKey = yieldToSelectors?.join(',') ?? '';

  useEffect(() => {
    if (!active) return;

    const opener = document.activeElement as HTMLElement | null;

    const frame = requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container || container.contains(document.activeElement)) return;

      const pickFirst = (root: HTMLElement | null) =>
        [...(root?.querySelectorAll<HTMLElement>(initialFocusSelector) ?? [])].find(
          (node) => !node.closest('[inert], [aria-hidden="true"]'),
        );

      const preferred = preferredRootSelector
        ? container.querySelector<HTMLElement>(preferredRootSelector)
        : null;
      const target =
        pickFirst(preferred) ??
        pickFirst(container) ??
        (fallbackToContainer ? container : null);
      target?.focus({ preventScroll: true });
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return;
      const container = containerRef.current;
      if (!container) return;

      if (yieldKey) {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl?.closest(yieldKey) || document.querySelector('.popover-sheet')) return;
      }

      if (topSelector) {
        const top = [...document.querySelectorAll<HTMLElement>(topSelector)].at(-1);
        if (container !== top) return;
      }

      const controls = [...container.querySelectorAll<HTMLElement>(focusSelector)].filter(
        isFocusableVisible,
      );
      const first = controls[0];
      const last = controls.at(-1);

      if (!first || !last) {
        if (fallbackToContainer) {
          event.preventDefault();
          container.focus({ preventScroll: true });
        }
        return;
      }

      const current = document.activeElement;
      if (event.shiftKey && (current === first || !container.contains(current))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (current === last || !container.contains(current))) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown);
      const activeEl = document.activeElement;
      const shouldRestore =
        Boolean(opener?.isConnected) &&
        (containerRef.current?.contains(activeEl) ||
          (restoreWhenBodyFocused && (!activeEl || activeEl === document.body)));
      if (shouldRestore) {
        opener?.focus({ preventScroll: true });
      }
    };
  }, [
    active,
    containerRef,
    topSelector,
    preferredRootSelector,
    initialFocusSelector,
    focusSelector,
    yieldKey,
    fallbackToContainer,
    restoreWhenBodyFocused,
  ]);
}
