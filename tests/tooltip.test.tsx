// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Tooltip } from '../src/components/daw/Tooltip';

let hoveredNode: Element | null = null;
const nativeMatches = Element.prototype.matches;

function mockDesktopPointer(isCoarse = false) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: isCoarse && (query.includes('hover: none') || query.includes('pointer: coarse')),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function enterHover(el: Element) {
  hoveredNode = el;
  fireEvent.mouseEnter(el);
}

function leaveHover(el: Element) {
  if (hoveredNode === el) hoveredNode = null;
  fireEvent.mouseLeave(el);
}

describe('Tooltip', () => {
  beforeEach(() => {
    hoveredNode = null;
    vi.useFakeTimers();
    mockDesktopPointer(false);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tooltip') return new DOMRect(100, 50, 120, 32);
      return new DOMRect(100, 100, 80, 32);
    });
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      if (selector === ':hover') return hoveredNode !== null && (this === hoveredNode || this.contains(hoveredNode));
      return nativeMatches.call(this, selector);
    });
  });

  afterEach(() => {
    hoveredNode = null;
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits 320ms for deliberate hover and ignores brief cursor passes', () => {
    render(
      <Tooltip title="Play" shortcut="Space">
        <button type="button">Play</button>
      </Tooltip>,
    );
    const wrapper = screen.getByRole('button', { name: 'Play' }).parentElement!;

    enterHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();

    leaveHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();

    enterHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getByRole('tooltip').textContent).toContain('Play');
  });

  it('dismisses synchronously at 0ms on leave and under continuous pointermove outside', () => {
    render(
      <div>
        <Tooltip title="Cut">
          <button type="button">Cut</button>
        </Tooltip>
        <div data-testid="outside">Outside</div>
      </div>,
    );
    const wrapper = screen.getByRole('button', { name: 'Cut' }).parentElement!;
    const outside = screen.getByTestId('outside');

    enterHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getByRole('tooltip')).toBeTruthy();

    // Continuous pointermove outside must dismiss immediately (never reset a hide timer)
    hoveredNode = outside;
    fireEvent.pointerMove(outside, { clientX: 500, clientY: 500 });
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Also verify instant 0ms dismissal on mouseLeave without advancing timers
    enterHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getByRole('tooltip')).toBeTruthy();
    leaveHover(wrapper);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('enforces a strict global singleton so sibling tooltips never overlap', () => {
    render(
      <div>
        <Tooltip title="First">
          <button type="button">First</button>
        </Tooltip>
        <Tooltip title="Second">
          <button type="button">Second</button>
        </Tooltip>
      </div>,
    );
    const first = screen.getByRole('button', { name: 'First' }).parentElement!;
    const second = screen.getByRole('button', { name: 'Second' }).parentElement!;

    enterHover(first);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getAllByRole('tooltip')).toHaveLength(1);
    expect(screen.getByRole('tooltip').textContent).toContain('First');

    // Entering second immediately dismisses first, even before second's delay elapses
    enterHover(second);
    expect(screen.queryAllByRole('tooltip')).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.getAllByRole('tooltip')).toHaveLength(1);
    expect(screen.getByRole('tooltip').textContent).toContain('Second');
  });

  it('dismisses immediately on pointerdown, click, scroll, wheel, Escape, and document mouseleave', () => {
    render(
      <Tooltip title="Merge">
        <button type="button">Merge</button>
      </Tooltip>,
    );
    const btn = screen.getByRole('button', { name: 'Merge' });
    const wrapper = btn.parentElement!;

    const open = () => {
      enterHover(wrapper);
      act(() => {
        vi.advanceTimersByTime(320);
      });
      expect(screen.getByRole('tooltip')).toBeTruthy();
    };

    open();
    fireEvent.pointerDown(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();

    open();
    fireEvent.click(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();

    open();
    fireEvent.scroll(window);
    expect(screen.queryByRole('tooltip')).toBeNull();

    open();
    fireEvent.wheel(window);
    expect(screen.queryByRole('tooltip')).toBeNull();

    open();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    open();
    fireEvent(document, new MouseEvent('mouseleave'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('never renders tooltips on coarse/touch-primary devices', () => {
    mockDesktopPointer(true);
    render(
      <Tooltip title="Close" shortcut="Esc">
        <button type="button">Close</button>
      </Tooltip>,
    );
    const wrapper = screen.getByRole('button', { name: 'Close' }).parentElement!;

    enterHover(wrapper);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
