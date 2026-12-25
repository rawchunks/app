// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useStudio, type StudioController } from '../../src/hooks/use-studio';
import type { VibeEvent, VibeRequest } from '../../src/lib/studio/vibe';

const mocks = vi.hoisted(() => ({
  runVibeStream: vi.fn<
    (req: VibeRequest, onEvent: (event: VibeEvent) => void) => Promise<void>
  >(),
  openGate: vi.fn(async () => true),
  generateCover: vi.fn(async () => 'https://cdn.test/cover.png'),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  optionsData: undefined as
    | {
        generation?: {
          limits?: {
            genres?: number;
            production?: number;
            mood?: number;
            vocal?: number;
            instruments?: number;
          };
        };
      }
    | undefined,
}));

vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

vi.mock('../../src/lib/studio/vibe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/studio/vibe')>();
  return {
    ...actual,
    runVibeStream: mocks.runVibeStream,
  };
});

vi.mock('../../src/lib/gate', () => ({
  openGate: mocks.openGate,
}));

vi.mock('../../src/lib/api/media', () => ({
  generateCover: mocks.generateCover,
  uploadCover: vi.fn(),
}));

vi.mock('../../src/hooks/use-address', () => ({
  useSelectedUserAddress: () => ({
    userAddress: '0x1111111111111111111111111111111111111111',
    readAddress: '0x1111111111111111111111111111111111111111',
    addresses: ['0x1111111111111111111111111111111111111111'],
  }),
}));

vi.mock('../../src/hooks/use-options', () => ({
  useOptions: () => ({ data: mocks.optionsData, error: null }),
}));

vi.mock('../../src/hooks/use-albums', () => ({
  useCreatorAlbums: () => ({ data: [] }),
  createAlbumApi: vi.fn(),
  invalidateAlbumRelatedCaches: vi.fn(),
}));

vi.mock('../../src/hooks/use-session', () => ({
  useSession: () => ({
    refreshSession: vi.fn(async () => {}),
    refreshCredits: vi.fn(async () => {}),
  }),
}));

vi.mock('../../src/hooks/use-voices', () => ({
  useVoices: () => ({
    voices: [],
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
    remember: vi.fn((v) => v),
    remove: vi.fn(),
  }),
  voiceReady: () => false,
}));

vi.mock('../../src/hooks/use-public', () => ({
  usePublic: () => ({ toggle: vi.fn(), pending: null }),
}));

interface MountedStudio {
  getCtrl: () => StudioController;
  getRenderCount: () => number;
  unmount: () => void;
}

function mountStudio(): MountedStudio {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let latest!: StudioController;
  let renders = 0;

  function Harness() {
    renders += 1;
    latest = useStudio();
    return null;
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <Harness />
    </QueryClientProvider>,
  );

  return {
    getCtrl: () => latest,
    getRenderCount: () => renders,
    unmount: () => view.unmount(),
  };
}

describe('useStudio handleVibe streaming & media lifecycle', () => {
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let cancelAnimationFrameSpy: ReturnType<typeof vi.fn>;

  const flushRaf = () => {
    const callbacks = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of callbacks) {
      cb(performance.now());
    }
  };

  beforeEach(() => {
    localStorage.clear();
    rafQueue = new Map();
    nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    cancelAnimationFrameSpy = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameSpy);
    mocks.runVibeStream.mockReset();
    mocks.openGate.mockReset().mockResolvedValue(true);
    mocks.generateCover.mockReset().mockResolvedValue('https://cdn.test/cover.png');
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    mocks.toastInfo.mockReset();
    mocks.optionsData = undefined;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves vibeImage and vibeAudio during mid-stream events and on stream error', async () => {
    const imageData = 'data:image/jpeg;base64,imgdata';
    const audioData = 'data:audio/wav;base64,audiodata';
    let emitEvent!: (ev: VibeEvent) => void;
    let resolveStream!: () => void;

    mocks.runVibeStream.mockImplementation(
      (_req, onEvent) =>
        new Promise<void>((resolve) => {
          emitEvent = onEvent;
          resolveStream = resolve;
        }),
    );

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({
        vibeImage: imageData,
        vibeImageName: 'cover.jpg',
        vibeAudio: audioData,
        vibeAudioDuration: 8,
      });
    });

    let vibePromise!: Promise<void>;
    await act(async () => {
      vibePromise = mounted.getCtrl().handleVibe();
      await Promise.resolve();
    });

    act(() => {
      emitEvent({ type: 'status', step: 'Reading image and audio...' });
      emitEvent({ type: 'field', field: 'title', value: 'Midnight Rain' });
      emitEvent({ type: 'lyrics_start' });
      emitEvent({ type: 'lyrics_delta', delta: '[Verse 1]\nCold glass' });
    });

    // Media must remain intact while stream is in progress
    expect(mounted.getCtrl().state.vibeImage).toBe(imageData);
    expect(mounted.getCtrl().state.vibeImageName).toBe('cover.jpg');
    expect(mounted.getCtrl().state.vibeAudio).toBe(audioData);
    expect(mounted.getCtrl().state.vibeAudioDuration).toBe(8);

    // Mid-stream error flushes buffered partial lyrics and keeps user media intact for retry
    act(() => {
      emitEvent({ type: 'error', message: 'Upstream timeout' });
      resolveStream();
    });
    await act(async () => {
      await vibePromise;
    });

    expect(mounted.getCtrl().state.lyrics).toBe('[Verse 1]\nCold glass');
    expect(mounted.getCtrl().state.vibeImage).toBe(imageData);
    expect(mounted.getCtrl().state.vibeImageName).toBe('cover.jpg');
    expect(mounted.getCtrl().state.vibeAudio).toBe(audioData);
    expect(mounted.getCtrl().state.vibeAudioDuration).toBe(8);
    expect(mocks.toastError).toHaveBeenCalledWith('Upstream timeout');
  });

  it('preserves vibeImage and vibeAudio when runVibeStream throws a network error', async () => {
    const imageData = 'data:image/jpeg;base64,photo';
    const audioData = 'data:audio/wav;base64,hum';
    mocks.runVibeStream.mockRejectedValueOnce(new Error('Network dropped'));

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({
        vibeImage: imageData,
        vibeImageName: 'photo.jpg',
        vibeAudio: audioData,
        vibeAudioDuration: 5,
      });
    });

    await act(async () => {
      await mounted.getCtrl().handleVibe();
    });

    expect(mounted.getCtrl().state.vibeImage).toBe(imageData);
    expect(mounted.getCtrl().state.vibeAudio).toBe(audioData);
    expect(mounted.getCtrl().state.isVibing).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith('Network dropped');
  });

  it('clears vibeImage and vibeAudio only when done arrives without error', async () => {
    const imageData = 'data:image/jpeg;base64,doneimg';
    const audioData = 'data:audio/wav;base64,doneaud';

    mocks.runVibeStream.mockImplementation(async (_req, onEvent) => {
      onEvent({ type: 'status', step: 'Shaping sound...' });
      onEvent({ type: 'field', field: 'title', value: 'Velvet Highway' });
      onEvent({ type: 'lyrics_start' });
      onEvent({ type: 'lyrics_delta', delta: '[Chorus]\nHold the wheel' });
      onEvent({ type: 'songwriter_ready' });
      onEvent({ type: 'done' });
    });

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({
        vibeImage: imageData,
        vibeImageName: 'road.jpg',
        vibeAudio: audioData,
        vibeAudioDuration: 12,
      });
    });

    await act(async () => {
      await mounted.getCtrl().handleVibe();
    });

    expect(mounted.getCtrl().state.vibeImage).toBeNull();
    expect(mounted.getCtrl().state.vibeImageName).toBeNull();
    expect(mounted.getCtrl().state.vibeAudio).toBeNull();
    expect(mounted.getCtrl().state.vibeAudioDuration).toBe(0);
    expect(mounted.getCtrl().state.lyrics).toBe('[Chorus]\nHold the wheel');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Song details ready');
  });

  it('coalesces rapid lyrics_delta bursts into a single rAF render and flushes synchronously before songwriter_ready', async () => {
    let emitEvent!: (ev: VibeEvent) => void;
    let resolveStream!: () => void;

    mocks.runVibeStream.mockImplementation(
      (_req, onEvent) =>
        new Promise<void>((resolve) => {
          emitEvent = onEvent;
          resolveStream = resolve;
        }),
    );

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({ prompt: 'late night soul ballad' });
    });

    let vibePromise!: Promise<void>;
    await act(async () => {
      vibePromise = mounted.getCtrl().handleVibe();
      await Promise.resolve();
    });

    act(() => {
      emitEvent({ type: 'lyrics_start' });
    });

    const rendersBeforeBurst = mounted.getRenderCount();

    // Emit 12 rapid token chunks inside a single frame
    const tokens = ['[Verse 1]\n', 'Rain ', 'on ', 'the ', 'copper ', 'roof, ', 'tea ', 'getting ', 'cold ', 'by ', 'the ', 'door'];
    act(() => {
      for (const tok of tokens) {
        emitEvent({ type: 'lyrics_delta', delta: tok });
      }
    });

    // Zero React renders triggered until the single scheduled rAF fires
    expect(mounted.getRenderCount()).toBe(rendersBeforeBurst);
    expect(rafQueue.size).toBe(1);
    expect(mounted.getCtrl().state.lyrics).toBe('');

    // Firing the single rAF flushes all 12 chunks in exact order with 1 render
    act(() => {
      flushRaf();
    });
    expect(mounted.getRenderCount()).toBe(rendersBeforeBurst + 1);
    expect(mounted.getCtrl().state.lyrics).toBe(tokens.join(''));

    // Emit tail tokens right before songwriter_ready (without rAF firing yet)
    act(() => {
      emitEvent({ type: 'lyrics_delta', delta: '\n[Chorus]\nStay ' });
      emitEvent({ type: 'lyrics_delta', delta: 'til morning' });
      expect(rafQueue.size).toBe(1);
      emitEvent({ type: 'songwriter_ready' });
    });

    // songwriter_ready canceled the pending rAF and synchronously flushed the exact tail
    expect(rafQueue.size).toBe(0);
    expect(cancelAnimationFrameSpy).toHaveBeenCalled();
    expect(mounted.getCtrl().state.isVibing).toBe(false);
    expect(mounted.getCtrl().state.lyrics).toBe(`${tokens.join('')}\n[Chorus]\nStay til morning`);

    act(() => {
      emitEvent({ type: 'done' });
      resolveStream();
    });
    await act(async () => {
      await vibePromise;
    });
  });

  it('cancels pending lyrics animation frame cleanly on unmount', async () => {
    let emitEvent!: (ev: VibeEvent) => void;
    let aborted = false;

    mocks.runVibeStream.mockImplementation(
      (req, onEvent) =>
        new Promise<void>((resolve) => {
          emitEvent = onEvent;
          req.signal.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        }),
    );

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({ prompt: 'warm folk tune' });
    });

    await act(async () => {
      void mounted.getCtrl().handleVibe();
      await Promise.resolve();
    });

    act(() => {
      emitEvent({ type: 'lyrics_start' });
      emitEvent({ type: 'lyrics_delta', delta: 'Buffered line' });
    });
    expect(rafQueue.size).toBe(1);

    mounted.unmount();

    expect(aborted).toBe(true);
    expect(rafQueue.size).toBe(0);
    expect(cancelAnimationFrameSpy).toHaveBeenCalled();
  });

  it('resets stale prior-song fields including activeInstruments at handleVibe start while preserving prompt, voice, album, and advancedOpen', async () => {
    mocks.runVibeStream.mockImplementation(async (_req, onEvent) => {
      onEvent({ type: 'field', field: 'title', value: 'Fresh Morning' });
      onEvent({ type: 'field', field: 'prompt', value: 'Acoustic folk guitar with warm strings' });
      onEvent({ type: 'field', field: 'instrumental', value: false });
      onEvent({ type: 'field', field: 'genres', value: ['Folk'] });
      onEvent({ type: 'lyrics_start' });
      onEvent({ type: 'lyrics_delta', delta: '[Verse 1]\nOpen window' });
      onEvent({ type: 'songwriter_ready' });
      onEvent({ type: 'done' });
    });

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({
        title: 'Old Song',
        prompt: 'bright acoustic folk song',
        lyrics: '[Verse 1]\nStale lyrics from prior song',
        instrumental: true,
        selectedLanguage: 'es',
        activeGenres: ['Techno'],
        activeProduction: ['Lo-Fi'],
        activeMoods: ['Dark'],
        activeVocals: ['Raspy'],
        activeInstruments: ['808 Bass'],
        bpm: 148,
        timeSignature: '3',
        keyScale: 'F# minor',
        selectedRootNote: 'F#',
        selectedScaleMode: 'minor',
        audioDurationSeconds: 210,
        useVoice: true,
        selectedVoiceId: 'voice-keep',
        selectedAlbumId: 'album-keep',
        advancedOpen: true,
      });
    });

    await act(async () => {
      await mounted.getCtrl().handleVibe();
    });

    const s = mounted.getCtrl().state;
    // New fields applied; omitted fields reset cleanly (no leak from prior song)
    expect(s.title).toBe('Fresh Morning');
    expect(s.instrumental).toBe(false);
    expect(s.selectedLanguage).toBeNull();
    expect(s.activeGenres).toEqual(['Folk']);
    expect(s.activeProduction).toEqual([]);
    expect(s.activeMoods).toEqual([]);
    expect(s.activeVocals).toEqual([]);
    expect(s.activeInstruments).toEqual([]);
    expect(s.bpm).toBeNull();
    expect(s.timeSignature).toBeNull();
    expect(s.keyScale).toBe('');
    expect(s.selectedRootNote).toBe('');
    expect(s.selectedScaleMode).toBe('minor');
    expect(s.audioDurationSeconds).toBeNull();
    expect(s.lyrics).toBe('[Verse 1]\nOpen window');
    // User workspace preferences preserved
    expect(s.useVoice).toBe(true);
    expect(s.selectedVoiceId).toBe('voice-keep');
    expect(s.selectedAlbumId).toBe('album-keep');
    expect(s.advancedOpen).toBe(true);
  });

  it('clears React lyrics, activeVocals, and selectedLanguage when instrumental=true arrives while preserving instruments', async () => {
    mocks.runVibeStream.mockImplementation(async (_req, onEvent) => {
      onEvent({ type: 'field', field: 'vocalLanguage', value: 'fr' });
      onEvent({ type: 'field', field: 'vocal', value: ['Warm Alto'] });
      onEvent({ type: 'field', field: 'instruments', value: ['808 Bass'] });
      onEvent({ type: 'lyrics_start' });
      onEvent({ type: 'lyrics_delta', delta: 'Should vanish' });
      onEvent({ type: 'field', field: 'instrumental', value: true });
      onEvent({ type: 'field', field: 'vocal', value: ['Should Be Ignored'] });
      onEvent({ type: 'field', field: 'vocalLanguage', value: 'es' });
      onEvent({ type: 'field', field: 'instruments', value: ['808 Bass', 'Piano'] });
      onEvent({ type: 'songwriter_ready' });
      onEvent({ type: 'done' });
    });

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({ prompt: 'instrumental jazz trio' });
    });

    await act(async () => {
      await mounted.getCtrl().handleVibe();
    });

    const s = mounted.getCtrl().state;
    expect(s.instrumental).toBe(true);
    expect(s.lyrics).toBe('');
    expect(s.activeVocals).toEqual([]);
    expect(s.selectedLanguage).toBeNull();
    expect(s.activeInstruments).toEqual(['808 Bass', 'Piano']);
    expect(mocks.generateCover).toHaveBeenCalledWith(
      expect.objectContaining({
        instruments: ['808 Bass', 'Piano'],
      }),
      expect.any(Object),
    );
  });

  it('does not toast success when done arrives after an error event', async () => {
    mocks.runVibeStream.mockImplementation(async (_req, onEvent) => {
      onEvent({ type: 'error', message: 'Upstream failed' });
      onEvent({ type: 'done' });
    });

    const mounted = mountStudio();
    act(() => {
      mounted.getCtrl().patch({ prompt: 'soul ballad' });
    });

    await act(async () => {
      await mounted.getCtrl().handleVibe();
    });

    expect(mocks.toastError).toHaveBeenCalledWith('Upstream failed');
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('uses live generation limits when options load after initial mount', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let latest!: StudioController;

    function Harness({ tick: _tick }: { tick: number }) {
      latest = useStudio();
      return null;
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <Harness tick={0} />
      </QueryClientProvider>,
    );

    mocks.optionsData = {
      generation: { limits: { genres: 2, production: 1, mood: 2, vocal: 1, instruments: 2 } },
    };
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Harness tick={1} />
      </QueryClientProvider>,
    );

    mocks.runVibeStream.mockImplementation(async (_req, onEvent) => {
      onEvent({ type: 'field', field: 'genres', value: ['Jazz', 'Soul', 'Funk'] });
      onEvent({ type: 'field', field: 'production', value: ['Warm', 'Crisp'] });
      onEvent({ type: 'field', field: 'mood', value: ['Calm', 'Bright', 'Playful'] });
      onEvent({ type: 'field', field: 'vocal', value: ['Alto', 'Tenor'] });
      onEvent({
        type: 'field',
        field: 'instruments',
        value: ['808 Bass', 'Piano', 'Acoustic Guitar'],
      });
      onEvent({ type: 'done' });
    });

    act(() => {
      latest.patch({ prompt: 'warm jazz groove' });
    });

    await act(async () => {
      await latest.handleVibe();
    });

    expect(latest.state.activeGenres).toEqual(['Jazz', 'Soul']);
    expect(latest.state.activeProduction).toEqual(['Warm']);
    expect(latest.state.activeMoods).toEqual(['Calm', 'Bright']);
    expect(latest.state.activeVocals).toEqual(['Alto']);
    expect(latest.state.activeInstruments).toEqual(['808 Bass', 'Piano']);
  });
});
