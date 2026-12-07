// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Deck, type DeckStage } from '../src/components/ui/deck';

type TestStageId = 'pulse' | 'discovery' | 'collections';

const TEST_STAGES: readonly DeckStage<TestStageId>[] = [
  { id: 'pulse', label: '01 Pulse', className: 'stage-pulse', content: <div>Stage One</div> },
  { id: 'discovery', label: '02 Discovery', className: 'stage-discovery', content: <div>Stage Two</div> },
  { id: 'collections', label: '03 Collections', className: 'stage-collections', content: <div>Stage Three</div> },
];

function Harness({ initial = 'pulse' as TestStageId }: { initial?: TestStageId }) {
  const [active, setActive] = useState<TestStageId>(initial);
  return (
    <div>
      <nav aria-label="Stage pills">
        {TEST_STAGES.map((s) => (
          <button
            key={s.id}
            type="button"
            data-active={active === s.id ? 'true' : 'false'}
            onClick={() => setActive(s.id)}
          >
            {s.label}
          </button>
        ))}
      </nav>
      <Deck
        active={active}
        stages={TEST_STAGES}
        onChange={setActive}
        className="market-snap-deck"
        stageClassName="market-snap-stage"
        ariaLabel="Market stages"
        dataGuide="profile-sections"
      />
    </div>
  );
}

function stubDeckGeometry(deck: HTMLElement, stageHeight = 600) {
  let scrollTop = 0;
  Object.defineProperty(deck, 'clientHeight', { configurable: true, value: stageHeight });
  Object.defineProperty(deck, 'scrollHeight', { configurable: true, value: stageHeight * TEST_STAGES.length });
  Object.defineProperty(deck, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  const scrollTo = vi.fn((opts?: ScrollToOptions | number, y?: number) => {
    if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
      scrollTop = opts.top;
    } else if (typeof y === 'number') {
      scrollTop = y;
    }
  });
  deck.scrollTo = scrollTo as unknown as typeof deck.scrollTo;
  return {
    scrollTo,
    getScrollTop: () => scrollTop,
    setScrollTop: (v: number) => {
      scrollTop = v;
    },
  };
}

describe('Deck vertical snap-scroll container', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('mounts all stages inside the vertical snap deck with exact attributes', () => {
    render(<Harness />);
    const deck = screen.getByLabelText('Market stages');
    expect(deck.getAttribute('data-active-stage')).toBe('pulse');
    expect(deck.getAttribute('data-guide')).toBe('profile-sections');
    const sections = deck.querySelectorAll('section[data-stage]');
    expect(sections).toHaveLength(3);
    expect([...sections].map((el) => el.getAttribute('data-stage'))).toEqual([
      'pulse',
      'discovery',
      'collections',
    ]);
    expect(screen.getByText('Stage One')).toBeTruthy();
    expect(screen.getByText('Stage Two')).toBeTruthy();
    expect(screen.getByText('Stage Three')).toBeTruthy();
  });

  it('snaps one stage per wheel flick via useSnapDeck and absorbs trackpad inertia tails', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    render(<Harness />);
    const deck = screen.getByLabelText('Market stages');
    const { scrollTo } = stubDeckGeometry(deck, 600);

    // Deliberate downward wheel flick (> 72px) steps 0 -> 1
    fireEvent.wheel(deck, { deltaY: 90, deltaMode: 0 });
    expect(deck.getAttribute('data-active-stage')).toBe('discovery');
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 600, behavior: 'smooth' });

    // Trackpad inertia tail immediately after should be absorbed without skipping Stage 02
    now += 20;
    fireEvent.wheel(deck, { deltaY: 85, deltaMode: 0 });
    now += 20;
    fireEvent.wheel(deck, { deltaY: 50, deltaMode: 0 });
    expect(deck.getAttribute('data-active-stage')).toBe('discovery');
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // After deliberate pause (>= 480ms & gap >= 160ms), second flick steps 1 -> 2
    now += 600;
    fireEvent.wheel(deck, { deltaY: 90, deltaMode: 0 });
    expect(deck.getAttribute('data-active-stage')).toBe('collections');
    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1200, behavior: 'smooth' });

    // Reversing upward after minLockMs steps cleanly 2 -> 1
    now += 520;
    fireEvent.wheel(deck, { deltaY: -90, deltaMode: 0 });
    expect(deck.getAttribute('data-active-stage')).toBe('discovery');
    expect(scrollTo).toHaveBeenCalledTimes(3);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 600, behavior: 'smooth' });
  });

  it('smoothly scrolls to clicked stage pills without bouncing on intermediate scroll frames', () => {
    render(<Harness />);
    const deck = screen.getByLabelText('Market stages');
    const { scrollTo, setScrollTop } = stubDeckGeometry(deck, 600);

    // Prevent instant mock mutation so we can simulate mid-flight smooth scroll frames
    scrollTo.mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: '03 Collections' }));
    expect(deck.getAttribute('data-active-stage')).toBe('collections');
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1200, behavior: 'smooth' });

    // Simulate intermediate smooth-scroll frames (passing through Stage 01 & Stage 02)
    setScrollTop(120);
    fireEvent.scroll(deck);
    expect(deck.getAttribute('data-active-stage')).toBe('collections');

    setScrollTop(600);
    fireEvent.scroll(deck);
    expect(deck.getAttribute('data-active-stage')).toBe('collections');

    // Arrival at target stage clears programmatic lock without redundant scrollTo calls
    setScrollTop(1200);
    fireEvent.scroll(deck);
    expect(deck.getAttribute('data-active-stage')).toBe('collections');
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('syncs active stage back to parent on native touch/scroll without feedback scrollTo loop', () => {
    render(<Harness />);
    const deck = screen.getByLabelText('Market stages');
    const { scrollTo, setScrollTop } = stubDeckGeometry(deck, 600);

    // Simulate native touch scroll down to Stage 02
    fireEvent.touchStart(deck);
    setScrollTop(600);
    fireEvent.scroll(deck);

    expect(deck.getAttribute('data-active-stage')).toBe('discovery');
    expect(screen.getByRole('button', { name: '02 Discovery' }).getAttribute('data-active')).toBe('true');
    // Must not fight native scroll by calling scrollTo back
    expect(scrollTo).not.toHaveBeenCalled();

    // Native scroll down to Stage 03
    setScrollTop(1200);
    fireEvent.scroll(deck);
    expect(deck.getAttribute('data-active-stage')).toBe('collections');
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
