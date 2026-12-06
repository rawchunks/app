export type Side = 'top' | 'bottom' | 'left' | 'right';
export type Align = 'center' | 'start' | 'end';

export interface PopoverOptions {
  /** Preferred side of the anchor before flipping to the opposite side. */
  placement?: Side;
  /** Cross-axis alignment relative to the anchor. */
  align?: Align;
  /** Gap between anchor edge and floating layer in pixels. */
  gap?: number;
  /** Minimum margin kept from every viewport edge in pixels. */
  padding?: number;
  /** Optional minimum width derived from the anchor. */
  matchAnchorWidth?: boolean;
  fallbackWidth?: number;
  fallbackHeight?: number;
  /** Optional explicit viewport dimensions (for deterministic tests or visualViewport). */
  viewport?: { width: number; height: number; offsetLeft?: number; offsetTop?: number };
}

export interface PopoverPosition {
  top: number;
  left: number;
  maxHeight: number;
  maxWidth: number;
  placement: Side;
  minWidth?: number;
}

export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

/**
 * Pure 4-side viewport-clamping geometry shared by Popover, Select, and Tooltip.
 * Flips to the opposite side when the preferred side overflows and the opposite
 * side has more room, then clamps cleanly inside the viewport bounds.
 */
export function computeRectPosition(
  rect: RectLike,
  contentSize: { width: number; height: number },
  opts: PopoverOptions = {},
): PopoverPosition | null {
  if (rect.width === 0 && rect.height === 0) return null;

  const {
    placement = 'bottom',
    align = 'start',
    gap = 8,
    padding = 12,
    matchAnchorWidth = false,
    fallbackWidth = 220,
    fallbackHeight = 44,
    viewport = typeof window !== 'undefined'
      ? {
          width: window.visualViewport?.width ?? window.innerWidth,
          height: window.visualViewport?.height ?? window.innerHeight,
          offsetLeft: window.visualViewport?.offsetLeft ?? 0,
          offsetTop: window.visualViewport?.offsetTop ?? 0,
        }
      : { width: 1440, height: 900, offsetLeft: 0, offsetTop: 0 },
  } = opts;

  const vw = Math.max(160, viewport.width);
  const vh = Math.max(160, viewport.height);
  const vpLeft = viewport.offsetLeft ?? 0;
  const vpTop = viewport.offsetTop ?? 0;
  const maxWidth = Math.max(120, vw - padding * 2);
  const rawWidth = Math.max(
    contentSize.width || fallbackWidth,
    matchAnchorWidth ? rect.width : 0,
  );
  const width = Math.min(rawWidth, maxWidth);
  const height = contentSize.height || fallbackHeight;

  const spaceAbove = Math.max(0, rect.top - (vpTop + padding) - gap);
  const spaceBelow = Math.max(0, vpTop + vh - rect.bottom - padding - gap);
  const spaceLeft = Math.max(0, rect.left - (vpLeft + padding) - gap);
  const spaceRight = Math.max(0, vpLeft + vw - rect.right - padding - gap);

  let resolved: Side = placement;
  let top = 0;
  let left = 0;
  let maxHeight = Math.max(120, vh - padding * 2);

  if (placement === 'top' || placement === 'bottom') {
    if (placement === 'top' && height > spaceAbove && spaceBelow > spaceAbove) {
      resolved = 'bottom';
    } else if (placement === 'bottom' && height > spaceBelow && spaceAbove > spaceBelow) {
      resolved = 'top';
    }

    const availableVertical = resolved === 'top' ? spaceAbove : spaceBelow;
    maxHeight = Math.max(96, Math.min(vh - padding * 2, availableVertical));
    const effectiveHeight = Math.min(height, maxHeight);

    top = resolved === 'top'
      ? rect.top - effectiveHeight - gap
      : rect.bottom + gap;
    top = Math.max(vpTop + padding, Math.min(top, vpTop + vh - effectiveHeight - padding));

    if (align === 'center') {
      left = rect.left + rect.width / 2 - width / 2;
    } else if (align === 'end') {
      left = rect.right - width;
    } else {
      left = rect.left;
    }
    left = Math.max(vpLeft + padding, Math.min(left, vpLeft + vw - width - padding));
  } else {
    if (placement === 'left' && width > spaceLeft && spaceRight > spaceLeft) {
      resolved = 'right';
    } else if (placement === 'right' && width > spaceRight && spaceLeft > spaceRight) {
      resolved = 'left';
    }

    const effectiveHeight = Math.min(height, maxHeight);
    left = resolved === 'left' ? rect.left - width - gap : rect.right + gap;
    left = Math.max(vpLeft + padding, Math.min(left, vpLeft + vw - width - padding));

    if (align === 'center') {
      top = rect.top + rect.height / 2 - effectiveHeight / 2;
    } else if (align === 'end') {
      top = rect.bottom - effectiveHeight;
    } else {
      top = rect.top;
    }
    top = Math.max(vpTop + padding, Math.min(top, vpTop + vh - effectiveHeight - padding));
  }

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxHeight: Math.round(maxHeight),
    maxWidth: Math.round(maxWidth),
    placement: resolved,
    minWidth: matchAnchorWidth ? Math.round(Math.min(rect.width, maxWidth)) : undefined,
  };
}

export function computePopoverPosition(
  anchor: HTMLElement | null,
  content: HTMLElement | null,
  opts: PopoverOptions = {},
): PopoverPosition | null {
  if (!anchor || !content) return null;
  const rect = anchor.getBoundingClientRect();
  return computeRectPosition(
    rect,
    {
      width: content.offsetWidth,
      height: Math.max(content.offsetHeight, content.scrollHeight),
    },
    opts,
  );
}
