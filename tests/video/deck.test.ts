// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bus } from '../../src/lib/bus';
import { Deck, type DeckVisualState, type TimelineSlot } from '../../src/lib/video/deck';

interface MockAudioHandle {
  src: string;
  crossOrigin: string;
  preload: string;
  loop: boolean;
  currentTime: number;
  duration: number;
  readyState: number;
  paused: boolean;
  ended: boolean;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  addEventListener: (event: string, fn: () => void) => void;
  dispatch: (event: string) => void;
}

interface MockVideoSlot {
  el: HTMLVideoElement;
  setReady: (duration: number, readyState?: number, width?: number) => void;
  emit: (event: string) => void;
  playSpy: ReturnType<typeof vi.fn>;
  pauseSpy: ReturnType<typeof vi.fn>;
  loadSpy: ReturnType<typeof vi.fn>;
}

function createMockAudio(duration = 30): MockAudioHandle {
  const listeners = new Map<string, Set<() => void>>();
  const handle: MockAudioHandle = {
    src: '',
    crossOrigin: '',
    preload: '',
    loop: false,
    currentTime: 0,
    duration,
    readyState: 4,
    paused: true,
    ended: false,
    play: vi.fn(async () => {
      handle.paused = false;
      handle.ended = false;
    }),
    pause: vi.fn(() => {
      handle.paused = true;
    }),
    addEventListener(event: string, fn: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    dispatch(event: string) {
      listeners.get(event)?.forEach((fn) => fn());
    },
  };
  return handle;
}

function createMockVideoSlot(): MockVideoSlot {
  const el = document.createElement('video');
  let paused = true;
  let duration = 0;
  let readyState = 0;
  let videoWidth = 0;
  let seeking = false;
  let currentTime = 0;

  const playSpy = vi.fn(async () => {
    paused = false;
  });
  const pauseSpy = vi.fn(() => {
    paused = true;
  });
  const loadSpy = vi.fn();

  Object.defineProperties(el, {
    paused: { get: () => paused, configurable: true },
    duration: { get: () => duration, configurable: true },
    readyState: { get: () => readyState, configurable: true },
    videoWidth: { get: () => videoWidth, configurable: true },
    seeking: { get: () => seeking, set: (v: boolean) => { seeking = v; }, configurable: true },
    currentTime: {
      get: () => currentTime,
      set: (v: number) => {
        currentTime = v;
      },
      configurable: true,
    },
    play: { value: playSpy, configurable: true },
    pause: { value: pauseSpy, configurable: true },
    load: { value: loadSpy, configurable: true },
  });

  return {
    el,
    playSpy,
    pauseSpy,
    loadSpy,
    setReady(dur: number, rs = 4, width = 1280) {
      duration = dur;
      readyState = rs;
      videoWidth = width;
    },
    emit(event: string) {
      el.dispatchEvent(new Event(event));
    },
  };
}

function makeSlot(overrides: Partial<TimelineSlot> = {}): TimelineSlot {
  return {
    id: 'shot-1',
    sectionId: 'sec-1',
    startSec: 0,
    endSec: 6,
    clipUrl: 'https://cdn.test/clip-1.mp4',
    trimInSec: 0,
    startFrameUrl: null,
    status: 'ready',
    transition: 'cut',
    ...overrides,
  };
}

describe('Video Deck dual-slot audio/video synchronizer', () => {
  let mockAudio: MockAudioHandle;
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }>;
  let nextRafId: number;
  let originalAudio: typeof globalThis.Audio;

  beforeEach(() => {
    mockAudio = createMockAudio(30);
    originalAudio = globalThis.Audio;
    (globalThis as unknown as { Audio: unknown }).Audio = vi.fn(function () {
      return mockAudio;
    });

    rafQueue = [];
    nextRafId = 1;
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
  });

  afterEach(() => {
    (globalThis as unknown as { Audio: unknown }).Audio = originalAudio;
    bus.release('video');
    vi.restoreAllMocks();
  });

  function flushRaf() {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const item of batch) {
      item.cb(performance.now());
    }
  }

  it('plays assembled master MP4 on active slot, hides standby slot, and drives 60fps direct rAF ticks', async () => {
    const ticks: Array<[number, boolean]> = [];
    const visuals: DeckVisualState[] = [];
    const deck = new Deck(
      'https://cdn.test/song.mp3',
      (t, playing) => ticks.push([t, playing]),
      (v) => visuals.push(v),
    );
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    slotA.setReady(30, 4, 1280);
    deck.bindSlots(slotA.el, slotB.el);

    deck.setSource({
      mode: 'master',
      masterUrl: 'https://cdn.test/master.mp4',
      timeline: [makeSlot({ id: 'shot-1', sectionId: 'sec-1', startSec: 0, endSec: 10 })],
    });

    expect(slotA.el.src).toBe('https://cdn.test/master.mp4');
    expect(slotA.el.dataset.active).toBe('true');
    expect(slotB.el.dataset.active).toBe('false');
    expect(visuals[visuals.length - 1]).toEqual({
      activeShotId: 'shot-1',
      activeSectionId: 'sec-1',
      hasVideo: true,
    });

    await deck.play();
    expect(deck.isPlaying()).toBe(true);
    expect(bus.getDomain()).toBe('video');
    expect(slotA.playSpy).toHaveBeenCalled();

    mockAudio.currentTime = 4.25;
    flushRaf();
    expect(slotA.el.currentTime).toBeCloseTo(4.25, 2);
    expect(ticks[ticks.length - 1]).toEqual([4.25, true]);

    deck.dispose();
  });

  it('pre-warms the next clip into standby slot and performs smooth dissolve swap across shot cuts', async () => {
    const visuals: DeckVisualState[] = [];
    const deck = new Deck(
      'https://cdn.test/song.mp3',
      () => {},
      (v) => visuals.push(v),
    );
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    slotA.setReady(8, 4, 1280);
    slotB.setReady(8, 4, 1280);
    deck.bindSlots(slotA.el, slotB.el);

    deck.setSource({
      mode: 'timeline',
      timeline: [
        makeSlot({
          id: 'shot-1',
          sectionId: 'sec-1',
          startSec: 0,
          endSec: 5,
          clipUrl: 'https://cdn.test/s1.mp4',
          trimInSec: 0.5,
        }),
        makeSlot({
          id: 'shot-2',
          sectionId: 'sec-2',
          startSec: 5,
          endSec: 10,
          clipUrl: 'https://cdn.test/s2.mp4',
          trimInSec: 0.25,
          syncNudgeMs: 100,
          transition: 'dissolve',
        }),
      ],
    });

    // Slot A holds shot-1 while standby Slot B pre-warms shot-2
    expect(slotA.el.src).toBe('https://cdn.test/s1.mp4');
    expect(slotB.el.src).toBe('https://cdn.test/s2.mp4');
    expect(slotA.el.dataset.active).toBe('true');
    expect(slotB.el.dataset.active).toBe('false');

    // Advance playhead across cut into shot-2
    await deck.play();
    mockAudio.currentTime = 6.0;
    flushRaf();

    expect(slotA.el.dataset.active).toBe('false');
    expect(slotA.el.dataset.fade).toBe('true');
    expect(slotB.el.dataset.active).toBe('true');
    expect(slotB.el.dataset.fade).toBe('true');
    // localT = 6.0 - 5.0 + 0.25 + 0.1 = 1.35
    expect(slotB.el.currentTime).toBeCloseTo(1.35, 2);
    expect(visuals[visuals.length - 1]).toEqual({
      activeShotId: 'shot-2',
      activeSectionId: 'sec-2',
      hasVideo: true,
    });

    deck.dispose();
  });

  it('hides both video slots over unrendered gaps without stopping audio and pre-warms upcoming ready clip', async () => {
    const visuals: DeckVisualState[] = [];
    const deck = new Deck(
      'https://cdn.test/song.mp3',
      () => {},
      (v) => visuals.push(v),
    );
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    slotA.setReady(6, 4, 1280);
    slotB.setReady(6, 4, 1280);
    deck.bindSlots(slotA.el, slotB.el);

    deck.setSource({
      mode: 'timeline',
      timeline: [
        makeSlot({ id: 'gap', sectionId: 'sec-1', startSec: 0, endSec: 4, clipUrl: null, status: 'draft' }),
        makeSlot({ id: 'ready-next', sectionId: 'sec-1', startSec: 4, endSec: 9, clipUrl: 'https://cdn.test/next.mp4' }),
      ],
    });

    await deck.play();
    mockAudio.currentTime = 2.0;
    flushRaf();

    expect(deck.isPlaying()).toBe(true);
    expect(slotA.el.dataset.active).toBe('false');
    expect(slotB.el.dataset.active).toBe('false');
    expect(slotA.el.src).toBe('https://cdn.test/next.mp4');
    expect(visuals[visuals.length - 1]).toEqual({
      activeShotId: 'gap',
      activeSectionId: 'sec-1',
      hasVideo: false,
    });

    deck.dispose();
  });

  it('enforces locked single-shot bounds, loop rewind, and clip-end boundary pause guard', async () => {
    const ticks: Array<[number, boolean]> = [];
    const deck = new Deck('https://cdn.test/song.mp3', (t, playing) => ticks.push([t, playing]));
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    slotA.setReady(3.0, 4, 1280);
    deck.bindSlots(slotA.el, slotB.el);

    deck.setSource({
      mode: 'timeline',
      lockedShotId: 'shot-2',
      timeline: [
        makeSlot({ id: 'shot-1', startSec: 0, endSec: 5, clipUrl: 'https://cdn.test/s1.mp4' }),
        makeSlot({ id: 'shot-2', startSec: 5, endSec: 10, clipUrl: 'https://cdn.test/s2.mp4', trimInSec: 0 }),
      ],
    });

    // Starting outside locked shot jumps to locked.startSec
    mockAudio.currentTime = 1.0;
    await deck.play();
    expect(mockAudio.currentTime).toBe(5);

    // Clip-end boundary guard holds video paused at duration - 0.08 instead of looping back to 0
    mockAudio.currentTime = 8.5; // localT = 3.5 >= 3.0 - 0.08
    flushRaf();
    expect(slotA.el.paused).toBe(true);
    expect(slotA.el.currentTime).toBeCloseTo(2.92, 2);

    // Reaching locked.endSec without loop stops playback cleanly
    mockAudio.currentTime = 9.98;
    flushRaf();
    expect(deck.isPlaying()).toBe(false);
    expect(ticks[ticks.length - 1]).toEqual([10, false]);

    // With loop enabled, reaching locked.endSec rewinds to locked.startSec and stays playing
    deck.setLoop(true);
    await deck.play();
    mockAudio.currentTime = 9.98;
    flushRaf();
    expect(deck.isPlaying()).toBe(true);
    expect(mockAudio.currentTime).toBe(5);

    // stop() pauses and seeks back to locked shot start
    deck.stop();
    expect(deck.isPlaying()).toBe(false);
    expect(deck.getTime()).toBe(5);

    deck.dispose();
  });

  it('pauses on AudioBus preemption by another domain and releases cleanly on dispose', async () => {
    const deck = new Deck('https://cdn.test/song.mp3', () => {});
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    deck.bindSlots(slotA.el, slotB.el);

    await deck.play();
    expect(deck.isPlaying()).toBe(true);
    expect(bus.getDomain()).toBe('video');

    // Claiming another domain must stop the video deck via bus.registerVideo
    bus.request('player');
    expect(deck.isPlaying()).toBe(false);
    expect(mockAudio.pause).toHaveBeenCalled();

    await deck.play();
    expect(deck.isPlaying()).toBe(true);
    deck.dispose();
    expect(bus.getDomain()).toBe('none');
    expect(mockAudio.src).toBe('');
  });

  it('uses playbackRate lock for small drift and never enters an onSeeked re-seek loop during HTTP buffering', async () => {
    const deck = new Deck('https://cdn.test/song.mp3', () => {});
    const slotA = createMockVideoSlot();
    const slotB = createMockVideoSlot();
    slotA.setReady(175, 4, 1280);
    deck.bindSlots(slotA.el, slotB.el);

    deck.setSource({
      mode: 'master',
      masterUrl: 'https://cdn.test/master.mp4',
      timeline: [makeSlot({ id: 'shot-1', sectionId: 'sec-1', startSec: 0, endSec: 175 })],
    });

    await deck.play();
    slotA.el.currentTime = 10.0;
    mockAudio.currentTime = 10.2; // 200ms drift -> must smoothly nudge playbackRate, NOT hard-seek
    flushRaf();
    expect(slotA.el.currentTime).toBeCloseTo(10.0, 2);
    expect(slotA.el.playbackRate).toBeGreaterThan(1.0);
    expect(slotA.el.playbackRate).toBeLessThanOrEqual(1.06);

    // Simulate an in-flight HTTP 206 seek while audio keeps advancing by 180ms
    (slotA.el as unknown as { seeking: boolean }).seeking = true;
    mockAudio.currentTime = 10.38;
    flushRaf();
    (slotA.el as unknown as { seeking: boolean }).seeking = false;
    slotA.playSpy.mockClear();
    slotA.emit('seeked');
    // onSeeked must resume playback instead of re-seeking back to 10.38 in an infinite loop
    expect(slotA.el.currentTime).toBeCloseTo(10.0, 2);
    expect(slotA.el.playbackRate).toBe(1);

    deck.dispose();
  });
});
