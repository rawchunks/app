// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioDeck } from '../../src/lib/audio/deck';

interface MockDeck {
  el: HTMLAudioElement;
  emit: (event: string) => void;
  setDuration: (value: number) => void;
  setReadyState: (value: number) => void;
  setPaused: (value: boolean) => void;
  setEnded: (value: boolean) => void;
  setPlayImpl: (impl: () => Promise<void>) => void;
  playSpy: ReturnType<typeof vi.fn>;
  pauseSpy: ReturnType<typeof vi.fn>;
  loadSpy: ReturnType<typeof vi.fn>;
}

function createMockAudio(): MockDeck {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  let srcVal = '';
  let durationVal = NaN;
  let readyStateVal = 0;
  let pausedVal = true;
  let endedVal = false;
  let volumeVal = 1;
  let currentTimeVal = 0;
  let playImpl: () => Promise<void> = async () => {
    pausedVal = false;
    endedVal = false;
  };

  const pauseSpy = vi.fn(() => {
    pausedVal = true;
  });
  const playSpy = vi.fn(() => playImpl());
  const loadSpy = vi.fn(() => {
    pausedVal = true;
  });

  const el = {
    crossOrigin: '',
    preload: '',
    seeking: false,
    get src() {
      return srcVal;
    },
    set src(v: string) {
      srcVal = v;
    },
    get duration() {
      return durationVal;
    },
    get readyState() {
      return readyStateVal;
    },
    get paused() {
      return pausedVal;
    },
    get ended() {
      return endedVal;
    },
    get volume() {
      return volumeVal;
    },
    set volume(v: number) {
      volumeVal = v;
    },
    get currentTime() {
      return currentTimeVal;
    },
    set currentTime(v: number) {
      currentTimeVal = v;
    },
    getAttribute(name: string) {
      return name === 'src' ? srcVal : null;
    },
    setAttribute(name: string, val: string) {
      if (name === 'src') srcVal = val;
    },
    removeAttribute(name: string) {
      if (name === 'src') srcVal = '';
    },
    addEventListener(type: string, cb: (e: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (e: Event) => void) {
      listeners.get(type)?.delete(cb);
    },
    pause: pauseSpy,
    play: playSpy,
    load: loadSpy,
  } as unknown as HTMLAudioElement;

  return {
    el,
    emit(event: string) {
      const evt = new Event(event);
      listeners.get(event)?.forEach((cb) => cb(evt));
    },
    setDuration(v: number) {
      durationVal = v;
    },
    setReadyState(v: number) {
      readyStateVal = v;
    },
    setPaused(v: boolean) {
      pausedVal = v;
    },
    setEnded(v: boolean) {
      endedVal = v;
    },
    setPlayImpl(impl: () => Promise<void>) {
      playImpl = impl;
    },
    playSpy,
    pauseSpy,
    loadSpy,
  };
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
}

describe('AudioDeck background visibility volume stability & mid-stream recovery', () => {
  let created: MockDeck[];
  let rafQueue: Array<(now: number) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
    rafQueue = [];
    setDocumentHidden(false);

    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          const mock = createMockAudio();
          created.push(mock);
          return mock.el as any;
        }
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps full masterVolume immediately when starting or auto-crossfading while document.hidden === true', () => {
    setDocumentHidden(true);
    const deck = new AudioDeck();
    const [deckA, deckB] = created;
    deck.setVolume(0.85);

    // Start track A while hidden: volume must NEVER drop to 0.22 * 0.85
    deck.load('https://api.rawchunks.space/api/generation/audio/a.wav');
    deckA.setReadyState(4);
    deck.play(0, 180);
    expect(deckA.el.volume).toBeCloseTo(0.85, 6);
    expect(rafQueue).toHaveLength(0);

    // Auto-overlap to track B while hidden: incoming must immediately be 0.85 (never 0.18 * 0.85) and outgoing stopped
    deckA.el.currentTime = 179.7;
    deck.load('https://api.rawchunks.space/api/generation/audio/b.wav', true);
    deckB.setReadyState(4);
    deck.play(0, 180);
    expect(deckB.el.volume).toBeCloseTo(0.85, 6);
    expect(deckA.el.paused).toBe(true);
    expect(deckA.el.volume).toBe(0);
    expect(rafQueue).toHaveLength(0);
  });

  it('snaps volume to full masterVolume immediately if user leaves the app mid-ramp (visibilitychange)', () => {
    const deck = new AudioDeck();
    const [deckA] = created;
    deck.setVolume(0.9);

    deck.load('https://api.rawchunks.space/api/generation/audio/a.wav');
    deckA.setReadyState(4);
    deck.play(0, 120);

    // Visible start begins gentle fade-in at 22% before rAF completes
    expect(deckA.el.volume).toBeCloseTo(0.9 * 0.22, 4);
    expect(rafQueue.length).toBeGreaterThan(0);

    // User switches tabs / locks screen BEFORE next animation frame
    setDocumentHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));

    // Volume must immediately snap to full 0.9 instead of staying frozen at 22%
    expect(deckA.el.volume).toBeCloseTo(0.9, 6);
  });

  it('pauses immediately while document.hidden === true (Sleep Timer / lock screen pause)', () => {
    const deck = new AudioDeck();
    const [deckA] = created;
    deck.setVolume(0.8);

    deck.load('https://api.rawchunks.space/api/generation/audio/a.wav');
    deckA.setReadyState(4);
    deck.play(0, 120);
    vi.advanceTimersByTime(250);
    expect(deckA.el.paused).toBe(false);
    expect(deckA.el.volume).toBeCloseTo(0.8, 6);

    setDocumentHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    deck.pause();
    expect(deckA.el.paused).toBe(true);
    expect(deckA.el.volume).toBeCloseTo(0.8, 6);
  });

  it('recovers via multi-attempt backoff, bypasses poisoned 206 cache on retry >= 2, and preserves presigned URLs', async () => {
    const deck = new AudioDeck();
    const [deckA] = created;
    const errors: Event[] = [];
    deck.setOnError((e) => errors.push(e));

    const url = 'https://api.rawchunks.space/api/generation/audio/deadbeef/1.wav';
    deck.load(url);
    deckA.setDuration(180);
    deckA.setReadyState(3);
    deck.play(43.5, 180);

    // Error #1 -> retry #1 at 400ms keeps clean URL
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(400);
    expect(deckA.el.src).toBe(url);

    // Error #2 -> retry #2 at 1000ms appends _r=2 cache buster
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(1000);
    expect(deckA.el.src).toBe(`${url}?_r=2`);

    // Playback resumes and advances >= 0.5s -> resets retry budget cleanly
    deckA.setReadyState(4);
    deckA.emit('canplay');
    deckA.el.currentTime = 44.2;
    deckA.emit('timeupdate');
    expect(errors).toHaveLength(0);
    expect(deck.getIsPlaying()).toBe(true);

    // Verify presigned URLs with X-Amz-Signature are NEVER mutated on retry >= 2
    const [, deckB] = created;
    const presigned = 'https://acct.r2.cloudflarestorage.com/songs/a.wav?X-Amz-Signature=abc123';
    deck.load(presigned);
    deckB.setReadyState(3);
    deck.play(10, 120);
    deckB.emit('error');
    await vi.advanceTimersByTimeAsync(400);
    deckB.emit('error');
    await vi.advanceTimersByTimeAsync(1000);
    expect(deckB.el.src).toBe(presigned);
  });

  it('recovers automatically from a silent 6s stall and from premature truncated ended mid-track', async () => {
    const deck = new AudioDeck();
    const [deckA] = created;
    const ended = vi.fn();
    const errors = vi.fn();
    deck.setOnEnd(ended);
    deck.setOnError(errors);

    deck.load('https://pub-test.r2.dev/generated/abc/1.wav');
    deckA.setDuration(180);
    deckA.setReadyState(3);
    deck.play(30, 180);

    // Silent stall for 6000ms triggers recovery at 30s without firing onError
    const loadsBeforeStall = deckA.loadSpy.mock.calls.length;
    deckA.el.currentTime = 30;
    deckA.emit('waiting');
    await vi.advanceTimersByTimeAsync(6400);
    expect(deckA.loadSpy.mock.calls.length).toBe(loadsBeforeStall + 1);
    expect(errors).not.toHaveBeenCalled();

    // Recover and advance
    deckA.setReadyState(4);
    deckA.emit('canplay');
    deckA.el.currentTime = 45;
    deckA.emit('timeupdate');

    // Premature truncated stream 'ended' at 45s out of 180s recovers instead of skipping song
    const loadsBeforeTrunc = deckA.loadSpy.mock.calls.length;
    deckA.setEnded(true);
    deckA.emit('ended');
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(deckA.loadSpy.mock.calls.length).toBe(loadsBeforeTrunc + 1);

    // Natural end at 179.5s out of 180s DOES fire onEnd
    deckA.setReadyState(4);
    deckA.emit('canplay');
    deckA.el.currentTime = 179.5;
    deckA.setEnded(true);
    deckA.emit('ended');
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('never calls onEnd on play() rejection and syncs external OS pauses cleanly', async () => {
    const deck = new AudioDeck();
    const [deckA] = created;
    const ended = vi.fn();
    const externalPause = vi.fn();
    deck.setOnEnd(ended);
    deck.setOnExternalPause(externalPause);

    deck.load('https://pub-test.r2.dev/generated/abc/1.wav');
    deckA.setReadyState(4);
    deckA.setPlayImpl(() => Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError')));
    deck.play(0, 120);
    await Promise.resolve();
    await Promise.resolve();

    expect(ended).not.toHaveBeenCalled();
    expect(externalPause).toHaveBeenCalledTimes(1);
    expect(deck.getIsPlaying()).toBe(false);

    // Normal play followed by external OS pause (e.g., Bluetooth disconnect)
    deckA.setPlayImpl(async () => {
      deckA.setPaused(false);
    });
    deck.play(0, 120);
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    expect(deck.getIsPlaying()).toBe(true);

    deckA.setPaused(true);
    deckA.emit('pause');
    expect(externalPause).toHaveBeenCalledTimes(2);
    expect(deck.getIsPlaying()).toBe(false);
  });
});
