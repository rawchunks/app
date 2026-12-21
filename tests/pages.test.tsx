import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Pages } from '@/components/ui/pages';

function setMatchMedia(matchesMobile: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 768px') ? matchesMobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('<Pages> in-component snap-pagination primitive', () => {
  beforeEach(() => {
    setMatchMedia(false);
    Element.prototype.scrollTo = vi.fn();
  });

  it('uses vertical snap-scrolling on Desktop and renders the bottom .snap-pad when multi-page', () => {
    const items = Array.from({ length: 10 }, (_, i) => `Track ${i + 1}`);
    const onPageChange = vi.fn();
    const { container } = render(
      <Pages
        items={items}
        perPage={4}
        label="tracks"
        onPageChange={onPageChange}
        renderItem={(item) => <div key={item}>{item}</div>}
      />,
    );

    const track = container.querySelector('.snap-track') as HTMLElement;
    expect(track.getAttribute('data-snap-axis')).toBe('vertical');
    expect(track.getAttribute('data-snap-at-start')).toBe('true');
    expect(track.getAttribute('data-snap-at-end')).toBe('false');

    const pad = container.querySelector('.snap-pad');
    expect(pad).toBeTruthy();

    const dots = container.querySelectorAll('.snap-pad-dot');
    expect(dots.length).toBe(3);
    expect(dots[0].getAttribute('aria-current')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Next tracks page' }));
    expect(onPageChange).toHaveBeenCalledWith(1, 3);
    expect(dots[1].getAttribute('aria-current')).toBe('true');
    expect(track.getAttribute('data-snap-at-start')).toBe('false');

    fireEvent.click(dots[2]);
    expect(onPageChange).toHaveBeenCalledWith(2, 3);
    expect(track.getAttribute('data-snap-at-end')).toBe('true');
  });

  it('switches to horizontal snap-scrolling on Mobile (<= 768px)', () => {
    setMatchMedia(true);
    const items = Array.from({ length: 8 }, (_, i) => `Item ${i + 1}`);
    const { container } = render(
      <Pages
        items={items}
        perPage={4}
        label="songs"
        renderItem={(item) => <div key={item}>{item}</div>}
      />,
    );

    const track = container.querySelector('.snap-track') as HTMLElement;
    expect(track.getAttribute('data-snap-axis')).toBe('horizontal');
  });

  it('auto-hides .snap-pad when all items fit on a single page', () => {
    const items = ['One', 'Two', 'Three'];
    const { container } = render(
      <Pages
        items={items}
        perPage={5}
        label="items"
        renderItem={(item) => <div key={item}>{item}</div>}
      />,
    );

    expect(container.querySelector('.snap-pad')).toBeNull();
  });

  it('steps pages via mouse wheel on Desktop and blocks outer scroll leak', () => {
    const items = Array.from({ length: 9 }, (_, i) => `Row ${i + 1}`);
    const onPageChange = vi.fn();
    const { container } = render(
      <Pages
        items={items}
        perPage={3}
        label="rows"
        onPageChange={onPageChange}
        renderItem={(item) => <div key={item}>{item}</div>}
      />,
    );

    const root = container.querySelector('.snap-pages') as HTMLElement;
    const wheelEv = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    root.dispatchEvent(wheelEv);

    expect(wheelEv.defaultPrevented).toBe(true);
    expect(onPageChange).toHaveBeenCalledWith(1, 3);
  });
});
