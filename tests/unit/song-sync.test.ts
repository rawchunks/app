// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Backdrop } from '../../src/components/song/backdrop';
import { AudioDeck } from '../../src/lib/audio/deck';
import {
  clearSongPrefetchCache,
  fetchLyricsDedup,
  fetchSongProjectDedup,
  prefetchSong,
} from '../../src/lib/api/songs';
import { api } from '../../src/lib/api/client';
import { Deck, type TimelineSlot } from '../../src/lib/video/deck';
import type { Song } from '../../src/lib/schema';

interface Stub {
  el: HTMLAudioElement;
  setReadyState: (n: number) => void;
  setDuration: (d: number) => void;
  setSeeking: (s: boolean) => void;
  setPaused: (p: boolean) => void;
  emit: (event: string) => void;
  loadSpy: ReturnType<typeof vi.fn>;
  playSpy: ReturnType<typeof vi.fn>;
  pauseSpy: ReturnType<typeof vi.fn>;
  seekHistory: number[];
}

function createFakeAudio(): Stub {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  let currentTime = 0;
  let duration = 0;
  let readyState = 0;
  let seeking = false;
  let paused = true;
  let src = '';
  let volume = 1;
  const seekHistory: number[] = [];

  const loadSpy = vi.fn();
  const pauseSpy = vi.fn(() => {
    paused = true;
  });
  const playSpy = vi.fn(async () => {
    paused = false;
  });

  const el: any = {
    crossOrigin: '',
    preload: '',
    loop: false,
    ended: false,
    get currentTime() {
      return currentTime;
    },
    set currentTime(val: number) {
      currentTime = val;
      seekHistory.push(val);
    },
    get duration() {
      return duration;
    },
    get readyState() {
      return readyState;
    },
    get seeking() {
      return seeking;
    },
    get paused() {
      return paused;
    },
    get volume() {
      return volume;
    },
    set volume(val: number) {
      volume = val;
    },
    get src() {
      return src;
    },
    set src(val: string) {
      src = val;
    },
    getAttribute(name: string) {
      return name === 'src' ? src : null;
    },
    setAttribute(name: string, val: string) {
      if (name === 'src') src = val;
    },
    removeAttribute(name: string) {
      if (name === 'src') src = '';
    },
    addEventListener(type: string, cb: (e: Event) => void, opts?: { once?: boolean }) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      if (opts?.once) {
        const wrapper = (ev: Event) => {
          listeners.get(type)?.delete(wrapper);
          cb(ev);
        };
        listeners.get(type)!.add(wrapper);
      } else {
        listeners.get(type)!.add(cb);
      }
    },
    removeEventListener(type: string, cb: (e: Event) => void) {
      listeners.get(type)?.delete(cb);
    },
    load: loadSpy,
    pause: pauseSpy,
    play: playSpy,
  };

  return {
    el: el as HTMLAudioElement,
    setReadyState: (n) => {
      readyState = n;
    },
    setDuration: (d) => {
      duration = d;
    },
    setSeeking: (s) => {
      seeking = s;
    },
    setPaused: (p) => {
      paused = p;
    },
    emit: (event) => {
      const ev = new Event(event);
      for (const cb of [...(listeners.get(event) ?? [])]) {
        cb(ev);
      }
    },
    loadSpy,
    playSpy,
    pauseSpy,
    seekHistory,
  };
}

function instrumentVideo(video: HTMLVideoElement, initial: { duration: number; readyState: number; paused?: boolean }) {
  let currentTime = 0;
  let duration = initial.duration;
  let readyState = initial.readyState;
  let seeking = false;
  let paused = initial.paused ?? true;
  const seekHistory: number[] = [];

  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (v: number) => {
      currentTime = v;
      seekHistory.push(v);
    },
  });
  Object.defineProperty(video, 'duration', {
    configurable: true,
    get: () => duration,
  });
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    get: () => readyState,
  });
  Object.defineProperty(video, 'seeking', {
    configurable: true,
    get: () => seeking,
  });
  Object.defineProperty(video, 'paused', {
    configurable: true,
    get: () => paused,
  });

  const playSpy = vi.fn(async () => {
    paused = false;
  });
  const pauseSpy = vi.fn(() => {
    paused = true;
  });
  const loadSpy = vi.fn();
  video.play = playSpy;
  video.pause = pauseSpy;
  video.load = loadSpy;

  return {
    seekHistory,
    playSpy,
    pauseSpy,
    loadSpy,
    setSeeking: (s: boolean) => {
      seeking = s;
    },
    setReadyState: (r: number) => {
      readyState = r;
    },
    setDuration: (d: number) => {
      duration = d;
    },
    setPaused: (p: boolean) => {
      paused = p;
    },
    setCurrentTimeRaw: (t: number) => {
      currentTime = t;
    },
  };
}

const makeSong = (id: string, overrides: Partial<Song> = {}): Song => ({
  id,
  title: `Song ${id}`,
  creator: '0x1111111111111111111111111111111111111111',
  duration: 180,
  url: `https://pub-test.r2.dev/${id}.wav`,
  image: `https://pub-test.r2.dev/${id}.jpg`,
  video: `https://pub-test.r2.dev/${id}.mp4`,
  tags: ['Electronic'],
  genres: ['Electronic'],
  public: true,
  likes: 0,
  plays: 0,
  licenses: 10,
  license_price: 5,
  stream_price: 0,
  ...overrides,
});

beforeEach(() => {
  localStorage.clear();
  clearSongPrefetchCache();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Backdrop immediate video preview & seek sync', () => {
  it('mounts <video> immediately on open with poster and applies 0.001 first-frame nudge once', () => {
    const view = render(
      React.createElement(Backdrop, {
        videoUrl: 'https://pub-test.r2.dev/clip.mp4',
        coverSrc: 'https://pub-test.r2.dev/cover.jpg',
        currentSec: 0,
        isPlaying: false,
      }),
    );

    const video = view.container.querySelector('video') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.getAttribute('src')).toBe('https://pub-test.r2.dev/clip.mp4');
    expect(video.getAttribute('poster')).toBe('https://pub-test.r2.dev/cover.jpg');
    expect(video.getAttribute('preload')).toBe('auto');
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.playsInline).toBe(true);

    const ctrl = instrumentVideo(video, { duration: 120, readyState: 1 });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(0.001);
    expect(ctrl.seekHistory).toEqual([0.001]);

    // Subsequent loadeddata / canplay events must not nudge again for the same URL
    ctrl.setReadyState(3);
    fireEvent.loadedData(video);
    fireEvent.canPlay(video);
    expect(ctrl.seekHistory).toEqual([0.001]);
  });

  it('does not tear down src/load under React StrictMode for the same videoUrl, and cleans up on unmount', async () => {
    const removeAttrSpy = vi.spyOn(HTMLVideoElement.prototype, 'removeAttribute');
    const loadSpy = vi.spyOn(HTMLVideoElement.prototype, 'load').mockImplementation(() => {});
    const pauseSpy = vi.spyOn(HTMLVideoElement.prototype, 'pause').mockImplementation(() => {});

    const view = render(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(Backdrop, {
          videoUrl: 'https://pub-test.r2.dev/strict.mp4',
          coverSrc: 'https://pub-test.r2.dev/cover.jpg',
          currentSec: 0,
          isPlaying: false,
        }),
      ),
    );

    await Promise.resolve();
    expect(removeAttrSpy).not.toHaveBeenCalledWith('src');
    expect(loadSpy).not.toHaveBeenCalled();

    view.unmount();
    await Promise.resolve();
    expect(pauseSpy).toHaveBeenCalled();
    expect(removeAttrSpy).toHaveBeenCalledWith('src');
    expect(loadSpy).toHaveBeenCalledTimes(1);
  });

  it('guards v.seeking and applies ONE clean follow-up seek in onSeeked, snaps small explicit seeks, and pauses on audioBuffering', () => {
    const view = render(
      React.createElement(Backdrop, {
        videoUrl: 'https://pub-test.r2.dev/sync.mp4',
        coverSrc: null,
        currentSec: 10,
        isPlaying: true,
        seekSeq: 0,
        audioBuffering: false,
      }),
    );

    const video = view.container.querySelector('video') as HTMLVideoElement;
    const ctrl = instrumentVideo(video, { duration: 120, readyState: 3, paused: false });
    ctrl.setCurrentTimeRaw(10);

    // Small explicit seek (0.12s <= 0.35s) snaps immediately when seekSeq increments
    view.rerender(
      React.createElement(Backdrop, {
        videoUrl: 'https://pub-test.r2.dev/sync.mp4',
        coverSrc: null,
        currentSec: 10.12,
        isPlaying: true,
        seekSeq: 1,
        audioBuffering: false,
      }),
    );
    expect(ctrl.seekHistory).toEqual([10.12]);

    // While v.seeking is true, rapid seeks must NOT overwrite v.currentTime
    ctrl.setSeeking(true);
    ctrl.setCurrentTimeRaw(20);
    view.rerender(
      React.createElement(Backdrop, {
        videoUrl: 'https://pub-test.r2.dev/sync.mp4',
        coverSrc: null,
        currentSec: 45,
        isPlaying: true,
        seekSeq: 2,
        audioBuffering: false,
      }),
    );
    expect(ctrl.seekHistory).toEqual([10.12]);

    // When seeked fires, Backdrop performs ONE follow-up seek to 45
    ctrl.setSeeking(false);
    ctrl.setPaused(true);
    fireEvent.seeked(video);
    expect(ctrl.seekHistory).toEqual([10.12, 45]);
    expect(ctrl.playSpy).not.toHaveBeenCalled();

    // After the follow-up seek completes, Backdrop resumes video playback
    fireEvent.seeked(video);
    expect(ctrl.playSpy).toHaveBeenCalledTimes(1);

    // When audioBuffering turns true, video pauses immediately
    view.rerender(
      React.createElement(Backdrop, {
        videoUrl: 'https://pub-test.r2.dev/sync.mp4',
        coverSrc: null,
        currentSec: 45,
        isPlaying: true,
        seekSeq: 2,
        audioBuffering: true,
      }),
    );
    expect(ctrl.pauseSpy).toHaveBeenCalled();
  });
});

describe('AudioDeck float duration, seek position stability & transient error retry', () => {
  it('keeps exact float duration, returns target position during pending/active seek, tracks buffering, and retries once on error', async () => {
    vi.useFakeTimers();
    const created: Stub[] = [];
    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          const fake = createFakeAudio();
          created.push(fake);
          return fake.el as any;
        }
      },
    );

    const deck = new AudioDeck();
    const [deckA] = created;
    const durations: number[] = [];
    const bufferingStates: boolean[] = [];
    const errors: Event[] = [];

    deck.setOnDuration((d) => durations.push(d));
    deck.setOnBuffering((b) => bufferingStates.push(b));
    deck.setOnError((e) => errors.push(e));

    deck.load('https://pub-test.r2.dev/track.wav');
    deck.play(15.5, 0);
    // Before readyState >= 1, position() returns pendingSeek instead of null or 0
    expect(deck.position()).toBe(15.5);

    // Exact float duration preserved (no Math.round!)
    deckA.setDuration(183.427);
    deckA.setReadyState(2);
    deckA.emit('loadedmetadata');
    expect(deck.getDuration()).toBe(183.427);
    expect(durations).toContain(183.427);

    // While activeDeck.seeking is true, position() returns lastSeekTarget until seeked fires
    deckA.setSeeking(true);
    deck.seek(42.25);
    deckA.el.currentTime = 15.5; // simulate stale browser currentTime mid-seek
    expect(deck.position()).toBe(42.25);

    deckA.emit('waiting');
    expect(deck.isBuffering()).toBe(true);
    deckA.setSeeking(false);
    deckA.el.currentTime = 42.25;
    deckA.emit('seeked');
    expect(deck.isBuffering()).toBe(false);
    expect(deck.position()).toBe(42.25);
    expect(bufferingStates).toContain(true);
    expect(bufferingStates.at(-1)).toBe(false);

    // First error triggers automatic backoff retry (400ms) without calling onError yet
    const loadsBeforeError = deckA.loadSpy.mock.calls.length;
    deckA.emit('error');
    expect(errors).toHaveLength(0);
    expect(deck.getIsPlaying()).toBe(true);

    await vi.advanceTimersByTimeAsync(400);
    expect(deckA.loadSpy.mock.calls.length).toBe(loadsBeforeError + 1);

    // Exhaust remaining retry budget (attempts 2, 3, 4 -> 5th error terminates)
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(1000);
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(2200);
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(4000);
    expect(errors).toHaveLength(0);

    deckA.emit('error');
    expect(errors).toHaveLength(1);
    expect(deck.getIsPlaying()).toBe(false);
  });

  it('recovers from a single transient error when retry reaches canplay and swaps onto preloaded standby without reloading', async () => {
    vi.useFakeTimers();
    const created: Stub[] = [];
    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          const fake = createFakeAudio();
          created.push(fake);
          return fake.el as any;
        }
      },
    );

    const deck = new AudioDeck();
    const [deckA, deckB] = created;
    const errors: Event[] = [];
    deck.setOnError((e) => errors.push(e));

    deck.load('https://pub-test.r2.dev/a.wav');
    deck.play(5, 120);
    deckA.emit('error');
    await vi.advanceTimersByTimeAsync(400);

    // Retry succeeds via canplay: clears error budget and resumes at 5s
    deckA.setDuration(120.25);
    deckA.setReadyState(3);
    deckA.emit('canplay');
    expect(errors).toHaveLength(0);
    expect(deck.getIsPlaying()).toBe(true);
    expect(deckA.el.currentTime).toBe(5);

    // Standby preload + instant zero-reload swap on load()
    deck.preloadNext('https://pub-test.r2.dev/b.wav');
    expect(deckB.el.src).toBe('https://pub-test.r2.dev/b.wav');
    const standbyLoadsBeforeSwap = deckB.loadSpy.mock.calls.length;

    deck.pause();
    deckA.setPaused(true);
    deck.load('https://pub-test.r2.dev/b.wav');
    // Swapped directly onto prebuffered deckB without calling deckB.load() again
    expect(deckB.loadSpy.mock.calls.length).toBe(standbyLoadsBeforeSwap);
  });
});

describe('Player store setPlayhead ordering, initialOffsetSec & immediate standby preload', () => {
  it('calls audio.seek before store subscribers run, keeps float duration, supports initialOffsetSec, and preloads next track immediately', async () => {
    vi.resetModules();
    let mockPos = 0;
    let onDurationCb: ((d: number) => void) | null = null;
    let onErrorCb: ((e: Event) => void) | null = null;
    const playSpy = vi.fn((offset = 0) => {
      mockPos = offset;
    });
    const seekSpy = vi.fn((t: number) => {
      mockPos = t;
    });
    const preloadNextSpy = vi.fn();

    vi.doMock('../../src/lib/audio/deck', () => ({
      audio: {
        load: vi.fn(() => {
          mockPos = 0;
        }),
        play: playSpy,
        pause: vi.fn(),
        seek: seekSpy,
        reset: vi.fn(),
        stopImmediate: vi.fn(),
        preloadNext: preloadNextSpy,
        setVolume: vi.fn(),
        hasSource: () => true,
        position: () => mockPos,
        isBuffering: () => false,
        setOnTimeUpdate: vi.fn(),
        setOnDuration: (cb: (d: number) => void) => {
          onDurationCb = cb;
        },
        setOnEnd: vi.fn(),
        setOnBuffering: vi.fn(() => () => {}),
        setOnError: (cb: (e: Event) => void) => {
          onErrorCb = cb;
          return () => {};
        },
      },
    }));

    const { store } = await import('../../src/lib/store');
    store.clearUserWorkspace(false);

    const songA = makeSong('sync-a', { stream_price: 0 });
    const songB = makeSong('sync-b', { stream_price: 0 });

    // Start songA with initialOffsetSec = 37.5 and context [songA, songB]
    const started = await store.playSong(songA, [songA, songB], null, 'song:sync-a', false, undefined, 37.5);
    expect(started).toBe(true);
    expect(playSpy).toHaveBeenCalledWith(37.5, expect.any(Number));
    // Standby preload fires immediately (not waiting for remaining <= 4.5s)
    expect(preloadNextSpy).toHaveBeenCalledWith(songB.url);

    // Verify setPlayhead calls audio.seek BEFORE store.subscribe callbacks execute
    const observedPositionsInSubscriber: number[] = [];
    const unsubscribe = store.subscribe(() => {
      observedPositionsInSubscriber.push(mockPos);
    });
    observedPositionsInSubscriber.length = 0;

    store.setPlayhead(64.2);
    expect(seekSpy).toHaveBeenCalledWith(64.2);
    expect(observedPositionsInSubscriber).toEqual([64.2]);
    unsubscribe();

    // Verify float duration is NOT rounded
    onDurationCb?.(183.427);
    expect(store.getState().duration).toBe(183.427);

    // Verify audio error callback resets isPlaying cleanly
    onErrorCb?.(new Event('error'));
    expect(store.getState().isPlaying).toBe(false);
    vi.doUnmock('../../src/lib/audio/deck');
  });
});

describe('API dedup helpers (prefetchSong + SongPage)', () => {
  it('deduplicates concurrent song project and lyrics requests between prefetchSong and SongPage', async () => {
    const song = makeSong('dedup-1');
    let resolveSong!: (res: Response) => void;
    let resolveLyrics!: (res: Response) => void;

    const fetchSpy = vi.spyOn(api, 'fetch').mockImplementation((path: string) => {
      if (path.startsWith('/api/songs/')) {
        return new Promise<Response>((r) => {
          resolveSong = r;
        });
      }
      if (path.startsWith('/api/lyrics/')) {
        return new Promise<Response>((r) => {
          resolveLyrics = r;
        });
      }
      return Promise.resolve(Response.json({}));
    });

    prefetchSong(null, song);
    const songReq = fetchSongProjectDedup(song.id);
    const lyricsReq = fetchLyricsDedup(song.id);

    // Exactly 1 /api/songs/:id and 1 /api/lyrics/:id fired despite concurrent prefetch + page load
    expect(fetchSpy.mock.calls.filter((c) => String(c[0]).startsWith('/api/songs/'))).toHaveLength(1);
    expect(fetchSpy.mock.calls.filter((c) => String(c[0]).startsWith('/api/lyrics/'))).toHaveLength(1);

    resolveSong(
      Response.json({
        song,
        takes: [{ is_active: true, provenance: { parameters: { bpm: 124, keyScale: 'C minor' } } }],
      }),
    );
    resolveLyrics(
      Response.json({
        songId: song.id,
        status: 'cached',
        alignment: null,
      }),
    );

    const [{ song: loadedSong, meta }, lyrics] = await Promise.all([songReq, lyricsReq]);
    expect(loadedSong.id).toBe(song.id);
    expect(meta).toEqual({ bpm: 124, keyScale: 'C minor' });
    expect(lyrics?.status).toBe('cached');

    // Subsequent calls hit cache with zero network requests
    const cachedSongRes = await fetchSongProjectDedup(song.id);
    const cachedLyricsRes = await fetchLyricsDedup(song.id);
    expect(cachedSongRes.meta.bpm).toBe(124);
    expect(cachedLyricsRes?.status).toBe('cached');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('Video Studio Deck seek sync', () => {
  it('queues pendingAudioSeek before audio metadata, applies pendingSlotSeek on seeked, and pauses video on audio waiting', async () => {
    let fakeAudio!: Stub;
    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          fakeAudio = createFakeAudio();
          return fakeAudio.el as any;
        }
      },
    );

    const ticks: Array<{ t: number; playing: boolean }> = [];
    const deck = new Deck('https://pub-test.r2.dev/master.wav', (t, playing) => {
      ticks.push({ t, playing });
    });

    const slotA = document.createElement('video');
    const slotB = document.createElement('video');
    const ctrlA = instrumentVideo(slotA, { duration: 10, readyState: 0, paused: true });
    instrumentVideo(slotB, { duration: 10, readyState: 0, paused: true });

    const timeline: TimelineSlot[] = [
      {
        id: 'shot-1',
        sectionId: 'sec-1',
        startSec: 0,
        endSec: 10,
        clipUrl: 'https://pub-test.r2.dev/shot1.mp4',
        trimInSec: 0,
        startFrameUrl: null,
        status: 'ready',
      },
    ];

    deck.setSource({ mode: 'timeline', masterUrl: null, timeline, lockedShotId: null });
    deck.bindSlots(slotA, slotB);

    // Seek BEFORE audio readyState >= 1 queues pendingAudioSeek and reflects immediately in getTime()
    deck.seek(4.5);
    expect(deck.getTime()).toBe(4.5);

    // When audio metadata arrives, pendingAudioSeek is applied cleanly
    fakeAudio.setDuration(60);
    fakeAudio.setReadyState(2);
    fakeAudio.emit('loadedmetadata');
    expect(fakeAudio.el.currentTime).toBe(4.5);

    // Move playhead to 6.0 before video metadata arrives: onLoadedMeta must compute FRESH target (6.0), not stale 0/4.5
    deck.seek(6.0);
    ctrlA.setReadyState(3);
    slotA.dispatchEvent(new Event('loadedmetadata'));
    expect(slotA.currentTime).toBe(6.0);

    // Rapid scrub while slotA.seeking === true saves pendingSlotSeek and applies it on seeked
    ctrlA.setSeeking(true);
    const historyLenBeforeScrub = ctrlA.seekHistory.length;
    deck.seek(7.2);
    deck.seek(8.4);
    expect(ctrlA.seekHistory.length).toBe(historyLenBeforeScrub);

    ctrlA.setSeeking(false);
    slotA.dispatchEvent(new Event('seeked'));
    expect(slotA.currentTime).toBe(8.4);

    // Audio waiting pauses active video slot, and playing resumes it
    await deck.play();
    expect(ctrlA.playSpy).toHaveBeenCalled();
    fakeAudio.emit('waiting');
    expect(ctrlA.pauseSpy).toHaveBeenCalled();

    const playCountBeforeResume = ctrlA.playSpy.mock.calls.length;
    fakeAudio.emit('playing');
    expect(ctrlA.playSpy.mock.calls.length).toBe(playCountBeforeResume + 1);

    // Steady-state drift <= 0.10s does NOT trigger redundant re-seek
    ctrlA.setCurrentTimeRaw(6.0);
    fakeAudio.el.currentTime = 6.08;
    const seeksBeforeSteady = ctrlA.seekHistory.length;
    deck.setSource({ mode: 'timeline', masterUrl: null, timeline, lockedShotId: null });
    expect(ctrlA.seekHistory.length).toBe(seeksBeforeSteady);

    deck.dispose();
  });
});

describe('SongPage immediate video mount, cache hydration & background abort', () => {
  it('mounts <video> immediately before Play, aborts background waveform fetches, and skips redundant GET /api/songs/:id on cached track switch', async () => {
    vi.resetModules();
    vi.spyOn(HTMLVideoElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLVideoElement.prototype, 'load').mockImplementation(() => {});

    const abortBgSpy = vi.fn();
    const fetchSpy = vi.fn(async () => Response.json({}));

    vi.doMock('../../src/lib/audio/fetch', () => ({
      abortBackgroundAudioFetches: abortBgSpy,
    }));
    vi.doMock('../../src/lib/api/client', () => ({
      api: { fetch: fetchSpy },
      API_URL: 'https://api.rawchunks.space',
      hasStreamBudget: () => true,
      hasPromoCreditsOnly: () => false,
      captureStreamBilling: () => [],
      streamOptions: () => ({}),
      registerAddressGetter: vi.fn(),
    }));
    vi.doMock('../../src/hooks/use-address', () => ({
      useSelectedUserAddress: () => ({
        readAddress: '0x1111111111111111111111111111111111111111',
        evmAddress: '0x1111111111111111111111111111111111111111',
        svmAddress: null,
      }),
    }));
    vi.doMock('../../src/hooks/use-session', () => ({
      useSession: () => ({ hasStreamBudget: true }),
    }));
    vi.doMock('../../src/hooks/use-songs', () => ({
      useSongs: () => ({ data: [] }),
    }));
    vi.doMock('../../src/hooks/use-albums', () => ({
      usePublicAlbums: () => ({ data: [] }),
    }));
    vi.doMock('../../src/hooks/use-profile', () => ({
      useProfile: () => ({ nickname: 'creator', avatar: null }),
    }));
    vi.doMock('../../src/hooks/use-social', () => ({
      useCreatorSocial: () => ({ stats: { isFollowed: false }, toggleFollow: vi.fn() }),
      useSongComments: () => ({ comments: [], addComment: vi.fn(), isPosting: false, deleteComment: vi.fn() }),
    }));
    vi.doMock('../../src/hooks/use-viewport', () => ({
      useMobile: () => false,
      useViewport: () => ({ width: 1440, height: 900 }),
    }));
    const stagePropsHistory: Array<{ hasSavedVideo: boolean; songId: string }> = [];
    vi.doMock('../../src/components/song/console', () => ({
      SongConsole: () => null,
    }));
    vi.doMock('../../src/components/song/stage', () => ({
      SongStage: (props: { hasSavedVideo: boolean; song: Song }) => {
        stagePropsHistory.push({ hasSavedVideo: props.hasSavedVideo, songId: props.song.id });
        return props.hasSavedVideo
          ? React.createElement('div', { 'data-testid': 'video-stage' })
          : React.createElement('div', { 'data-testid': 'hero-cover' });
      },
    }));
    vi.doMock('../../src/components/song/topbar', () => ({
      SongTopbar: () => null,
    }));
    vi.doMock('../../src/components/song/notes', () => ({
      NotesPane: () => null,
    }));
    vi.doMock('../../src/components/share/modal', () => ({
      ShareModal: () => null,
    }));

    const songsApi = await import('../../src/lib/api/songs');
    songsApi.clearSongPrefetchCache();

    const songA = makeSong('page-cached-a', {
      video: 'https://pub-test.r2.dev/instant-a.mp4',
      image: 'https://pub-test.r2.dev/cover-a.jpg',
    });
    const songB = makeSong('page-cached-b', {
      video: null,
      snippet: {
        url: 'https://pub-test.r2.dev/snip-b.mp3',
        video: 'https://pub-test.r2.dev/instant-b.mp4',
        start: 10,
        end: 28,
        duration: 18,
        peaks: [0.5],
        source: 'hash-b',
      },
      image: 'https://pub-test.r2.dev/cover-b.jpg',
    });

    songsApi.setCachedSongRecord(songA);
    songsApi.setCachedSongMeta(songA.id, { bpm: 128, keyScale: 'A minor' });
    songsApi.setCachedLyrics(songA.id, { songId: songA.id, status: 'none', alignment: null });
    songsApi.setCachedSongRecord(songB);
    songsApi.setCachedSongMeta(songB.id, { bpm: 118, keyScale: 'D major' });
    songsApi.setCachedLyrics(songB.id, { songId: songB.id, status: 'none', alignment: null });

    const { SongPage } = await import('../../src/pages/song');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const view = render(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(SongPage, {
          creatorSlug: 'creator',
          songSlug: 'song-page-cached-a',
          songId: songA.id,
          onBack: vi.fn(),
        }),
      ),
    );

    await act(async () => {
      await Promise.resolve();
    });

    // <video> mounts IMMEDIATELY on open without pressing Play
    const videoA = view.container.querySelector('video.song-bg-video') as HTMLVideoElement | null;
    expect(videoA).not.toBeNull();
    expect(videoA?.getAttribute('src')).toBe('https://pub-test.r2.dev/instant-a.mp4');
    expect(videoA?.getAttribute('poster')).toBe('https://pub-test.r2.dev/cover-a.jpg');
    expect(view.container.querySelector('.song-page')?.classList.contains('has-video')).toBe(true);
    expect(stagePropsHistory.at(-1)).toEqual({ hasSavedVideo: true, songId: songA.id });
    expect(abortBgSpy).toHaveBeenCalledWith(true);

    // Switch to cached songB (audio-only with snippet.video share card and NO song.video):
    // keeps hasSavedVideo === false (<HeroCover /> visible, NO <video>), aborts background fetches, ZERO /api/songs/:id fetch!
    const abortsBeforeSwitch = abortBgSpy.mock.calls.length;
    view.rerender(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(SongPage, {
          creatorSlug: 'creator',
          songSlug: 'song-page-cached-b',
          songId: songB.id,
          onBack: vi.fn(),
        }),
      ),
    );

    await act(async () => {
      await Promise.resolve();
    });

    const videoB = view.container.querySelector('video.song-bg-video') as HTMLVideoElement | null;
    expect(videoB).toBeNull();
    expect(view.container.querySelector('[data-testid="hero-cover"]')).not.toBeNull();
    expect(view.container.querySelector('img.song-bg-ambient')?.getAttribute('src')).toBe(
      'https://pub-test.r2.dev/cover-b.jpg',
    );
    expect(view.container.querySelector('.song-page')?.classList.contains('has-video')).toBe(false);
    expect(stagePropsHistory.at(-1)).toEqual({ hasSavedVideo: false, songId: songB.id });
    expect(abortBgSpy.mock.calls.length).toBeGreaterThan(abortsBeforeSwitch);

    const songDetailCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).startsWith('/api/songs/'),
    );
    const lyricsCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).startsWith('/api/lyrics/'),
    );
    expect(songDetailCalls).toHaveLength(0);
    expect(lyricsCalls).toHaveLength(0);

    vi.doUnmock('../../src/lib/audio/fetch');
    vi.doUnmock('../../src/lib/api/client');
    vi.doUnmock('../../src/hooks/use-address');
    vi.doUnmock('../../src/hooks/use-session');
    vi.doUnmock('../../src/hooks/use-songs');
    vi.doUnmock('../../src/hooks/use-albums');
    vi.doUnmock('../../src/hooks/use-profile');
    vi.doUnmock('../../src/hooks/use-social');
    vi.doUnmock('../../src/hooks/use-viewport');
    vi.doUnmock('../../src/components/song/console');
    vi.doUnmock('../../src/components/song/stage');
    vi.doUnmock('../../src/components/song/topbar');
    vi.doUnmock('../../src/components/song/notes');
    vi.doUnmock('../../src/components/share/modal');
  });
});
