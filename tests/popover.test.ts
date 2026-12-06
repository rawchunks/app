import { describe, expect, it } from 'vitest';
import { computePopoverPosition, computeRectPosition, type Align, type RectLike, type Side } from '@/hooks/use-popover';

function makeRect(left: number, top: number, width: number, height: number): RectLike {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

describe('computeRectPosition', () => {
  it('returns null when anchor rect has zero dimensions', () => {
    expect(
      computeRectPosition(makeRect(100, 100, 0, 0), { width: 200, height: 120 }),
    ).toBeNull();
  });

  it('places cleanly below anchor with gap when ample room exists', () => {
    const pos = computeRectPosition(
      makeRect(200, 120, 140, 32),
      { width: 220, height: 160 },
      { placement: 'bottom', align: 'start', gap: 8, padding: 12, viewport: { width: 1440, height: 900 } },
    );
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe('bottom');
    expect(pos!.top).toBe(160);
    expect(pos!.left).toBe(200);
  });

  it('flips from bottom to top near the bottom viewport edge', () => {
    const pos = computeRectPosition(
      makeRect(300, 840, 120, 32),
      { width: 220, height: 180 },
      { placement: 'bottom', align: 'start', gap: 8, padding: 12, viewport: { width: 1440, height: 900 } },
    );
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe('top');
    expect(pos!.top).toBe(840 - 180 - 8);
  });

  it('flips from top to bottom near the top viewport edge', () => {
    const pos = computeRectPosition(
      makeRect(300, 14, 120, 32),
      { width: 220, height: 140 },
      { placement: 'top', align: 'center', gap: 8, padding: 12, viewport: { width: 1440, height: 900 } },
    );
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe('bottom');
    expect(pos!.top).toBe(14 + 32 + 8);
  });

  it('flips horizontally between left and right at horizontal edges', () => {
    const rightEdge = computeRectPosition(
      makeRect(1370, 400, 56, 32),
      { width: 220, height: 120 },
      { placement: 'right', align: 'center', gap: 8, padding: 12, viewport: { width: 1440, height: 900 } },
    );
    expect(rightEdge?.placement).toBe('left');
    expect(rightEdge!.left).toBeGreaterThanOrEqual(12);
    expect(rightEdge!.left + 220).toBeLessThanOrEqual(1440 - 12);

    const leftEdge = computeRectPosition(
      makeRect(10, 400, 56, 32),
      { width: 220, height: 120 },
      { placement: 'left', align: 'center', gap: 8, padding: 12, viewport: { width: 1440, height: 900 } },
    );
    expect(leftEdge?.placement).toBe('right');
    expect(leftEdge!.left).toBeGreaterThanOrEqual(12);
    expect(leftEdge!.left + 220).toBeLessThanOrEqual(1440 - 12);
  });

  it('never overflows any edge across corners and viewports (Desktop 1440x900 & Mobile 390x844)', () => {
    const viewports = [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ];
    const sides: Side[] = ['top', 'bottom', 'left', 'right'];
    const aligns: Align[] = ['start', 'center', 'end'];
    const padding = 12;

    for (const viewport of viewports) {
      const anchors: RectLike[] = [
        makeRect(4, 4, 44, 44),
        makeRect(viewport.width - 48, 4, 44, 44),
        makeRect(4, viewport.height - 48, 44, 44),
        makeRect(viewport.width - 48, viewport.height - 48, 44, 44),
        makeRect(viewport.width / 2 - 40, viewport.height / 2 - 16, 80, 32),
      ];

      for (const anchor of anchors) {
        for (const placement of sides) {
          for (const align of aligns) {
            const content = { width: 260, height: 220 };
            const pos = computeRectPosition(anchor, content, {
              placement,
              align,
              gap: 8,
              padding,
              viewport,
            });
            expect(pos).not.toBeNull();
            const effW = Math.min(content.width, pos!.maxWidth);
            const effH = Math.min(content.height, pos!.maxHeight);
            expect(pos!.left).toBeGreaterThanOrEqual(padding);
            expect(pos!.top).toBeGreaterThanOrEqual(padding);
            expect(pos!.left + effW).toBeLessThanOrEqual(viewport.width - padding);
            expect(pos!.top + effH).toBeLessThanOrEqual(viewport.height - padding);
          }
        }
      }
    }
  });

  it('clamps matchAnchorWidth to viewport maxWidth on narrow mobile screens', () => {
    const pos = computeRectPosition(
      makeRect(8, 200, 420, 44),
      { width: 200, height: 140 },
      { placement: 'bottom', matchAnchorWidth: true, padding: 12, viewport: { width: 390, height: 844 } },
    );
    expect(pos).not.toBeNull();
    expect(pos!.maxWidth).toBe(366);
    expect(pos!.minWidth).toBe(366);
    expect(pos!.left).toBe(12);
  });

  it('respects visualViewport offsetLeft and offsetTop when clamping', () => {
    const pos = computeRectPosition(
      makeRect(60, 120, 80, 32),
      { width: 220, height: 140 },
      {
        placement: 'bottom',
        align: 'start',
        gap: 8,
        padding: 12,
        viewport: { width: 390, height: 600, offsetLeft: 80, offsetTop: 100 },
      },
    );
    expect(pos).not.toBeNull();
    expect(pos!.left).toBeGreaterThanOrEqual(80 + 12);
    expect(pos!.top).toBeGreaterThanOrEqual(100 + 12);
    expect(pos!.left + 220).toBeLessThanOrEqual(80 + 390 - 12);
    expect(pos!.top + 140).toBeLessThanOrEqual(100 + 600 - 12);
  });

  it('measures Math.max(offsetHeight, scrollHeight) in computePopoverPosition', () => {
    const anchor = {
      getBoundingClientRect: () => makeRect(200, 680, 120, 32),
    } as unknown as HTMLElement;
    const content = {
      offsetWidth: 220,
      offsetHeight: 96,
      scrollHeight: 260,
    } as unknown as HTMLElement;
    const pos = computePopoverPosition(anchor, content, {
      placement: 'bottom',
      align: 'start',
      gap: 8,
      padding: 12,
      viewport: { width: 1440, height: 900 },
    });
    expect(pos).not.toBeNull();
    expect(pos!.placement).toBe('top');
    expect(pos!.top).toBe(680 - 260 - 8);
  });
});
