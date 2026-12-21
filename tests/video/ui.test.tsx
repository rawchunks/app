// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import type { Song } from '../../src/lib/schema';
import type { Asset, Bundle, Event as StreamEvent, Score, Shot, Wip } from '../../src/lib/video/types';

const apiMocks = vi.hoisted(() => ({
  loadProject: vi.fn(),
  updateShot: vi.fn(),
  requestFrame: vi.fn(),
  runConcepts: vi.fn(),
  runRender: vi.fn(),
  discardProject: vi.fn(),
  clearCachedBundle: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../src/hooks/use-session', () => ({
  useSession: () => ({
    account: { address: '0x1111111111111111111111111111111111111111' },
    active: true,
    credits: 100,
    budgetRemaining: 100,
    refreshSession: vi.fn(async () => {}),
    refreshCredits: vi.fn(async () => {}),
  }),
}));

vi.mock('../../src/hooks/use-options', () => ({
  useOptions: () => ({
    data: {
      video: {
        defaultStyle: 'auto',
        styles: [
          {
            id: 'cinema',
            label: 'Cinema',
            desc: 'Live-action film movements',
            tags: [
              { id: 'noir', label: 'Film Noir', desc: 'Monochrome chiaroscuro' },
              { id: 'neo-noir', label: 'Neo-Noir', desc: 'Neon nocturnal cinema' },
            ],
          },
          {
            id: 'animation',
            label: 'Anime & 2D',
            desc: 'Drawn animation',
            tags: [{ id: 'anime', label: 'Modern Anime', desc: 'Crisp anime craft' }],
          },
        ],
      },
    },
  }),
}));

vi.mock('../../src/lib/gate', () => ({
  openGate: vi.fn(async () => true),
}));

vi.mock('@/components/auth/chip', () => ({
  AccountChip: () => <div data-testid="account-chip" />,
}));

vi.mock('@/components/session/trigger', () => ({
  Session: () => <div data-testid="session-chip" />,
}));

vi.mock('../../src/components/wave/preview', () => ({
  Preview: (props: { progress?: number; showPlayhead?: boolean; timelineDuration?: number }) => (
    <div
      data-testid="waveform"
      data-progress={String(props.progress ?? '')}
      data-show-playhead={String(props.showPlayhead ?? true)}
      data-duration={String(props.timelineDuration ?? '')}
    />
  ),
}));

vi.mock('../../src/lib/video/deck', () => {
  class MockDeck {
    bindSlots() {}
    setSource() {}
    setLoop() {}
    seek() {}
    play() { return Promise.resolve(); }
    pause() {}
    stop() {}
    dispose() {}
    getTime() { return 0; }
    isPlaying() { return false; }
  }
  return { Deck: MockDeck };
});

vi.mock('../../src/lib/video/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/video/api')>();
  return {
    ...actual,
    loadProject: apiMocks.loadProject,
    updateShot: apiMocks.updateShot,
    requestFrame: apiMocks.requestFrame,
    runConcepts: apiMocks.runConcepts,
    runRender: apiMocks.runRender,
    discardProject: apiMocks.discardProject,
  };
});

vi.mock('../../src/lib/video/cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/video/cache')>();
  return {
    ...actual,
    clearCachedBundle: apiMocks.clearCachedBundle,
  };
});

import { Video } from '../../src/pages/video';
import { clearAllVideoBundles, writeCachedVideoBundle } from '../../src/lib/video/cache';

const baseSong: Song = {
  id: 'song-vid-1',
  title: 'Neon Rain',
  creator: '0x1111111111111111111111111111111111111111',
  url: 'https://cdn.test/neon-rain.mp3',
  image: 'https://cdn.test/cover.jpg',
  duration: 40,
  tags: [],
  public: false,
  licenses: 10,
  stream_price: 0.01,
  license_price: 1,
  created_at: '2026-12-01T00:00:00Z',
};

const baseScore: Score = {
  songId: baseSong.id,
  title: baseSong.title,
  prompt: '',
  genres: [],
  mood: [],
  production: [],
  vocal: [],
  durationSec: 40,
  bpm: 120,
  pulseBpm: 120,
  meter: 4,
  keyScale: 'C minor',
  vocalLanguage: 'en',
  beats: [
    { index: 0, bar: 0, beatInBar: 0, t: 0, strength: 1 },
    { index: 1, bar: 0, beatInBar: 1, t: 0.5, strength: 0.6 },
    { index: 2, bar: 0, beatInBar: 2, t: 1, strength: 0.8 },
  ],
  bars: [],
  hits: [],
  segments: [],
  stems: { vocals: 'https://cdn.test/v.mp3' },
  sections: [{ id: 'sec-1', label: 'Verse 1', startSec: 0, endSec: 20, startBar: 0, endBar: 10, energy: 0.7, tags: ['verse'], cues: [], lyrics: [] }],
  tags: [],
};

function makeAsset(idx: number, userProvided = false): Asset {
  return {
    id: `asset-${idx}`,
    label: `Ref ${idx}`,
    role: idx % 2 === 1 ? 'character' : 'world',
    url: `https://cdn.test/ref-${idx}.jpg`,
    key: `assets/ref-${idx}.jpg`,
    prompt: `Detailed description for Ref ${idx}`,
    source: userProvided ? 'uploaded' : 'generated',
    userProvided,
  };
}

function makeShot(overrides: Partial<Shot> = {}): Shot {
  return {
    id: 'shot-1',
    sectionId: 'sec-1',
    index: 0,
    startSec: 0,
    endSec: 6,
    startFrameIdx: 0,
    endFrameIdx: 144,
    renderSec: 6,
    primaryHitSec: null,
    prompt: 'Original motion prompt',
    startFramePrompt: 'Original start frame prompt',
    endFramePrompt: '',
    camera: '35mm',
    motion: 'slow dolly',
    mode: 'image',
    transition: 'cut',
    accent: 'none',
    startFrame: {
      url: 'https://cdn.test/start-1.jpg',
      key: 'frames/start-1.jpg',
      prompt: 'Original start frame prompt',
      source: 'generated',
    },
    assetIds: ['asset-1', 'asset-2', 'asset-3', 'asset-4'],
    status: 'draft',
    resolution: '720p',
    editTurns: 0,
    ...overrides,
  };
}

function mockMatchMedia() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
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

describe('Video Page UI Flows', () => {
  beforeEach(() => {
    clearAllVideoBundles();
    localStorage.clear();
    mockMatchMedia();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    clearAllVideoBundles();
    localStorage.clear();
  });

  it('displays all concept references (>2) and plannedRefs chips without .slice(0, 2) truncation', async () => {
    const wip: Wip = {
      songId: baseSong.id,
      stage: 'concepts',
      quality: '720p',
      plan: null,
      concepts: {
        editsUsed: 0,
        maxFreeEdits: 3,
        messages: [],
        selectedId: 'concept-1',
        options: [
          {
            id: 'concept-1',
            title: 'Glass Corridor',
            tagline: 'Rain-soaked neon reflections',
            bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain' },
            sectionArcs: [],
            assets: [makeAsset(1, true), makeAsset(2, true), makeAsset(3, false), makeAsset(4, false)],
            plannedRefs: [
              { label: 'Arcade Alley', role: 'world', prompt: 'Wet neon alley' },
              { label: 'Chrome Mic', role: 'prop', prompt: 'Vintage microphone' },
            ],
            openingPrompt: 'Wide shot',
            openingFrame: { url: 'https://cdn.test/open-1.jpg', key: 'open-1.jpg', prompt: 'Wide shot', source: 'generated' },
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 3,
      updatedAt: Date.now(),
    };
    const bundle: Bundle = { song: baseSong, score: baseScore, wip };
    apiMocks.loadProject.mockResolvedValueOnce(bundle);

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText('Glass Corridor').length).toBeGreaterThan(0);
    });

    expect(screen.getByAltText('Ref 1')).toBeTruthy();
    expect(screen.getByAltText('Ref 2')).toBeTruthy();
    expect(screen.getByAltText('Ref 3')).toBeTruthy();
    expect(screen.getByAltText('Ref 4')).toBeTruthy();

    const refsGrid = document.querySelector('.video-concept-refs');
    expect(refsGrid?.getAttribute('data-count')).toBe('4');

    expect(screen.getAllByText('Yours')).toHaveLength(2);
    expect(screen.getByText('+LOC · Arcade Alley')).toBeTruthy();
    expect(screen.getByText('+PROP · Chrome Mic')).toBeTruthy();
  });

  it('flushes pending shot PATCH before requesting a fresh keyframe and sends the freshly edited frame prompt', async () => {
    const initialShot = makeShot();
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: {
          concept: 'c',
          look: 'l',
          palette: 'p',
          lens: '35mm',
          lighting: 'neon',
          motif: 'rain',
          assets: [makeAsset(1), makeAsset(2), makeAsset(3), makeAsset(4), makeAsset(5), makeAsset(6)],
        },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [initialShot],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });

    const callOrder: string[] = [];
    let resolvePatch!: (w: Wip) => void;
    apiMocks.updateShot.mockImplementationOnce(() => {
      callOrder.push('patch:start');
      return new Promise<Wip>((resolve) => {
        resolvePatch = (nextWip) => {
          callOrder.push('patch:done');
          resolve(nextWip);
        };
      });
    });

    apiMocks.requestFrame.mockImplementationOnce(async () => {
      callOrder.push('frame:request');
      return { ...initialWip, rev: 7 };
    });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Edit Shot/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^Prompt$/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^Start$/i }));

    const textarea = screen.getByLabelText('Start frame prompt') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Original start frame prompt');

    fireEvent.change(textarea, { target: { value: 'Fresh crimson silhouette under rain' } });
    fireEvent.blur(textarea);

    fireEvent.click(screen.getByRole('tab', { name: /^Frames$/i }));
    fireEvent.click(screen.getByRole('button', { name: '2K' }));
    fireEvent.click(screen.getByRole('button', { name: 'New start frame' }));

    await waitFor(() => {
      expect(apiMocks.updateShot).toHaveBeenCalledWith(baseSong.id, 'shot-1', {
        startFramePrompt: 'Fresh crimson silhouette under rain',
      });
    });
    expect(apiMocks.requestFrame).not.toHaveBeenCalled();

    const patchedWip: Wip = structuredClone(initialWip);
    patchedWip.rev = 6;
    patchedWip.plan!.sections[0].shots[0].startFramePrompt = 'Fresh crimson silhouette under rain';
    resolvePatch(patchedWip);

    await waitFor(() => {
      expect(apiMocks.requestFrame).toHaveBeenCalledTimes(1);
    });

    expect(callOrder).toEqual(['patch:start', 'patch:done', 'frame:request']);
    expect(apiMocks.requestFrame).toHaveBeenCalledWith(baseSong.id, {
      target: 'start',
      shotId: 'shot-1',
      prompt: 'Fresh crimson silhouette under rain',
      edit: false,
      imageSize: '2K',
    });
  });

  it('allows attaching >4 (up to 6) refs per shot and regenerating an existing ref at 6/6 slots', async () => {
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: {
          concept: 'c',
          look: 'l',
          palette: 'p',
          lens: '35mm',
          lighting: 'neon',
          motif: 'rain',
          assets: [makeAsset(1), makeAsset(2), makeAsset(3), makeAsset(4), makeAsset(5), makeAsset(6)],
        },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [makeShot({ assetIds: ['asset-1', 'asset-2', 'asset-3', 'asset-4'] })],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });
    apiMocks.updateShot.mockResolvedValueOnce({ ...initialWip, rev: 6 });
    apiMocks.requestFrame.mockResolvedValueOnce({ ...initialWip, rev: 7 });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Refs \(6\/6\)/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Ref 5' }));

    await waitFor(() => {
      expect(apiMocks.updateShot).toHaveBeenCalledWith(baseSong.id, 'shot-1', {
        assetIds: ['asset-1', 'asset-2', 'asset-3', 'asset-4', 'asset-5'],
      });
    });

    fireEvent.click(screen.getByRole('tab', { name: /Refs \(6\/6\)/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit Ref 1' }));

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    const refTextarea = screen.getByLabelText('Reference prompt') as HTMLTextAreaElement;
    expect(refTextarea.value).toBe('Detailed description for Ref 1');

    fireEvent.click(screen.getByRole('button', { name: /Regenerate · 0\.5 CR/i }));

    await waitFor(() => {
      expect(apiMocks.requestFrame).toHaveBeenCalledWith(baseSong.id, {
        target: 'asset',
        assetId: 'asset-1',
        label: 'Ref 1',
        role: 'character',
        prompt: 'Detailed description for Ref 1',
        edit: false,
        imageSize: '2K',
      });
    });
  });

  it('clears cached bundle and resets revision tracking on discard', async () => {
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [makeShot({ assetIds: [] })],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 12,
      updatedAt: Date.now(),
    };
    const emptyIdleWip: Wip = {
      songId: baseSong.id,
      stage: 'idle',
      quality: '720p',
      plan: null,
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 0,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });
    apiMocks.discardProject.mockResolvedValueOnce(emptyIdleWip);

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Discard draft' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'DISCARD DRAFT' }));

    await waitFor(() => {
      expect(apiMocks.discardProject).toHaveBeenCalledWith(baseSong.id);
      expect(apiMocks.clearCachedBundle).toHaveBeenCalledWith(baseSong.id);
    });
  });

  it('resets inline frame edit state when switching to another shot', async () => {
    const shot1 = makeShot({ id: 'shot-1', index: 0, startSec: 0, endSec: 6 });
    const shot2 = makeShot({ id: 'shot-2', index: 1, startSec: 6, endSec: 12, prompt: 'Second shot' });
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [shot1, shot2],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Edit Shot/i })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit start image' }));
    expect(screen.getByPlaceholderText(/Edit start image/i)).toBeTruthy();

    fireEvent.click(screen.getByText('Second shot'));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(/Edit start image/i)).toBeNull();
    });
  });

  it('prevents a slower async loadProject response from rolling back newer wip edits', async () => {
    const cachedWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [
              makeShot({
                startFrame: {
                  url: 'https://cdn.test/stale-start.jpg',
                  key: 'frames/stale-start.jpg',
                  prompt: 'Old frame',
                  source: 'generated',
                },
              }),
            ],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    writeCachedVideoBundle(baseSong.id, baseScore, cachedWip);

    let resolveInitialLoad!: (b: Bundle) => void;
    apiMocks.loadProject.mockImplementationOnce(
      () =>
        new Promise<Bundle>((resolve) => {
          resolveInitialLoad = resolve;
        }),
    );

    const freshWip: Wip = structuredClone(cachedWip);
    freshWip.rev = 7;
    freshWip.plan!.sections[0].shots[0].startFrame = {
      url: 'https://cdn.test/fresh-start.jpg',
      key: 'frames/fresh-start.jpg',
      prompt: 'Fresh frame',
      source: 'generated',
    };
    apiMocks.requestFrame.mockResolvedValueOnce(freshWip);

    render(<Video song={baseSong} onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('button', { name: 'New start frame' }));

    await waitFor(() => {
      const startImg = screen.getByAltText('start keyframe') as HTMLImageElement;
      expect(startImg.getAttribute('src')).toBe('https://cdn.test/fresh-start.jpg');
    });

    resolveInitialLoad({ song: baseSong, score: baseScore, wip: cachedWip });

    await waitFor(() => {
      expect(apiMocks.loadProject).toHaveBeenCalledTimes(1);
    });
    const startImgAfter = screen.getByAltText('start keyframe') as HTMLImageElement;
    expect(startImgAfter.getAttribute('src')).toBe('https://cdn.test/fresh-start.jpg');
  });

  it('surfaces T1/T2 take pills in both Player bar and Shot Inspector header and switches activeTakeId', async () => {
    const multiTakeShot = makeShot({
      status: 'ready',
      clipUrl: 'https://cdn.test/take-1.mp4',
      clipKey: 'clips/take-1.mp4',
      activeTakeId: 'take-1',
      takes: [
        { id: 'take-1', url: 'https://cdn.test/take-1.mp4', key: 'clips/take-1.mp4', resolution: '720p', createdAt: 1000 },
        { id: 'take-2', url: 'https://cdn.test/take-2.mp4', key: 'clips/take-2.mp4', resolution: '1080p', createdAt: 2000 },
      ],
    });
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [multiTakeShot],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 8,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });
    const switchedWip: Wip = structuredClone(initialWip);
    switchedWip.rev = 9;
    switchedWip.plan!.sections[0].shots[0].activeTakeId = 'take-2';
    switchedWip.plan!.sections[0].shots[0].clipUrl = 'https://cdn.test/take-2.mp4';
    apiMocks.updateShot.mockResolvedValueOnce(switchedWip);

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      const playerBarLeft = document.querySelector('.video-player-bar-left') as HTMLElement | null;
      expect(playerBarLeft).toBeTruthy();
      expect(within(playerBarLeft!).getByRole('button', { name: 'T1' })).toBeTruthy();
      expect(within(playerBarLeft!).getByRole('button', { name: 'T2' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    const inspectorTitle = document.querySelector('.video-inspector-title') as HTMLElement | null;
    expect(inspectorTitle).toBeTruthy();
    const t2Button = within(inspectorTitle!).getByRole('button', { name: 'T2' });
    fireEvent.click(t2Button);

    await waitFor(() => {
      expect(apiMocks.updateShot).toHaveBeenCalledWith(baseSong.id, 'shot-1', { activeTakeId: 'take-2' });
    });
  });

  it('displays live concept-generation step progress inside the Director Activity Log', async () => {
    const idleWip: Wip = {
      songId: baseSong.id,
      stage: 'idle',
      quality: '720p',
      plan: null,
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 0,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: idleWip });

    let finishConcepts!: () => void;
    apiMocks.runConcepts.mockImplementationOnce(
      (_params: unknown, onEvent: (ev: StreamEvent) => void) =>
        new Promise<void>((resolve) => {
          onEvent({
            type: 'step',
            stepId: 'paint-refs',
            label: 'Painting concept refs',
            detail: '2 / 6',
            status: 'running',
          });
          finishConcepts = () => {
            onEvent({ type: 'done', wip: { ...idleWip, rev: 1 } });
            resolve();
          };
        }),
    );

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const planBtn = await screen.findByRole('button', { name: /Start Concepts/i });
    fireEvent.click(planBtn);

    await waitFor(() => {
      expect(screen.getByText('Painting concept refs')).toBeTruthy();
      expect(screen.getByText('2 / 6')).toBeTruthy();
    });

    finishConcepts();
    await waitFor(() => {
      expect(apiMocks.runConcepts).toHaveBeenCalledTimes(1);
    });
  });

  it('surfaces an informative toast instead of silent 0/N ready when render finishes with 0 completed and 0 failed', async () => {
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: { concept: 'c', look: 'l', palette: 'p', lens: '35mm', lighting: 'neon', motif: 'rain', assets: [] },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [makeShot()],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });
    apiMocks.runRender.mockImplementationOnce(
      async (_songId: string, _opts: unknown, onEvent: (ev: StreamEvent) => void) => {
        onEvent({ type: 'done', completed: 0, failed: 0, wip: initialWip });
      },
    );

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const renderBtn = await screen.findByRole('button', { name: 'Render Clips' });
    fireEvent.click(renderBtn);

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledWith('No unlocked shots needed rendering');
    });
  });

  it('bounds inline Director Notes and binds the paginated Detail modal live to streaming thoughts', async () => {
    const idleWip: Wip = {
      songId: baseSong.id,
      stage: 'idle',
      quality: '720p',
      plan: null,
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 0,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: idleWip });

    let emitThought!: (text: string) => void;
    let finishStream!: () => void;
    apiMocks.runConcepts.mockImplementationOnce(
      (_params: unknown, onEvent: (ev: StreamEvent) => void) =>
        new Promise<void>((resolve) => {
          emitThought = (text: string) => onEvent({ type: 'thought', text });
          finishStream = () => {
            onEvent({ type: 'done', wip: { ...idleWip, rev: 1 } });
            resolve();
          };
          onEvent({
            type: 'step',
            stepId: 'concept-draft',
            label: 'Drafting concepts',
            status: 'running',
          });
          onEvent({
            type: 'thought',
            text: `${'Opening establishing shots across rain-lit concrete alleys and rooftop neon silhouettes. '.repeat(8)}\n\nInitial visual cue marker.`,
          });
        }),
    );

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const planBtn = await screen.findByRole('button', { name: /Start Concepts/i });
    fireEvent.click(planBtn);

    const expandNotesBtn = await screen.findByRole('button', { name: 'Inspect full Director notes' });
    // Chat composer remains mounted alongside Director notes
    expect(document.querySelector('.video-chat-composer')).toBeTruthy();

    fireEvent.click(expandNotesBtn);

    const dialog = await screen.findByRole('dialog', { name: 'Director Notes' });
    expect(within(dialog).getByText(/Initial visual cue marker/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Previous details page' })).toBeTruthy();

    // Stream an additional live thought chunk while modal is open — must update live (no stale snapshot!)
    emitThought('\n\nLive appended bridge transition.');
    await waitFor(() => {
      expect(within(dialog).getByText(/Live appended bridge transition/)).toBeTruthy();
    });

    finishStream();
  });

  it('renders Concept cards as accessible divs with tooltip anchors and an Expand view showing bible, arcs & refs', async () => {
    const wip: Wip = {
      songId: baseSong.id,
      stage: 'concepts',
      quality: '720p',
      plan: null,
      concepts: {
        editsUsed: 0,
        maxFreeEdits: 3,
        messages: [],
        selectedId: 'concept-1',
        options: [
          {
            id: 'concept-1',
            title: 'Glass Corridor',
            tagline: 'Rain-soaked neon reflections across midnight transit platforms',
            bible: {
              concept: 'Nocturnal mirror world synced to pulse transitions',
              look: 'Anamorphic 35mm film grain with cyan halation',
              palette: 'Cobalt black, electric amber, sodium vapor',
              lens: '40mm anamorphic prime',
              lighting: 'Wet asphalt bounce and rim tungsten',
              motif: 'Reflected headlights fracturing in rain',
            },
            sectionArcs: [
              { sectionId: 'sec-1', arc: 'Slow walk through empty glass station', location: 'Central Platform' },
            ],
            assets: [makeAsset(1, true), makeAsset(2, false)],
            plannedRefs: [
              { label: 'Arcade Alley', role: 'world', prompt: 'Wet neon alley with flickering signage' },
            ],
            openingPrompt: 'Wide anamorphic push into rain-beaded station glass',
            openingFrame: { url: 'https://cdn.test/open-1.jpg', key: 'open-1.jpg', prompt: 'Wide shot', source: 'generated' },
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 3,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const card = await screen.findByRole('radio', { name: 'Glass Corridor' });
    expect(card.tagName).toBe('DIV');

    // Planned chip uses Tooltip (data-tooltip-anchor) instead of raw HTML title attribute
    const plannedChip = screen.getByText('+LOC · Arcade Alley');
    expect(plannedChip.getAttribute('title')).toBeNull();
    expect(plannedChip.closest('[data-tooltip-anchor]')).toBeTruthy();

    // Expand button opens In-Modal Expanded Concept View with bible, openingPrompt, arcs, and refs
    const expandBtn = screen.getByRole('button', { name: 'Expand Glass Corridor' });
    fireEvent.click(expandBtn);

    const expandedDialog = await screen.findByRole('dialog', { name: /Concept 01 · Glass Corridor/i });
    expect(within(expandedDialog).getByText('Nocturnal mirror world synced to pulse transitions')).toBeTruthy();
    expect(within(expandedDialog).getByText('Anamorphic 35mm film grain with cyan halation')).toBeTruthy();
    expect(within(expandedDialog).getAllByText(/Wide anamorphic push into rain-beaded station glass/).length).toBeGreaterThan(0);

    fireEvent.click(within(expandedDialog).getByRole('tab', { name: /Arcs \(1\)/i }));
    expect(within(expandedDialog).getByText('Verse 1')).toBeTruthy();
    expect(within(expandedDialog).getByText('Central Platform')).toBeTruthy();
    expect(within(expandedDialog).getByText('Slow walk through empty glass station')).toBeTruthy();

    fireEvent.click(within(expandedDialog).getByRole('tab', { name: /Refs \(3\)/i }));
    expect(within(expandedDialog).getByText('Detailed description for Ref 1')).toBeTruthy();
    expect(within(expandedDialog).getByText('Wet neon alley with flickering signage')).toBeTruthy();

    // Back button returns cleanly to concept cards grid
    fireEvent.click(within(expandedDialog).getByRole('button', { name: 'Back to all concepts' }));
    expect(screen.getByRole('radio', { name: 'Glass Corridor' })).toBeTruthy();

    // Clicking a reference artwork opens Expanded Concept View directly focused on that reference
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Ref 1 reference' }));
    const refExpandedDialog = await screen.findByRole('dialog', { name: /Concept 01 · Glass Corridor/i });
    expect(within(refExpandedDialog).getByText(/Detailed description for Ref 1/)).toBeTruthy();
  });

  it('paginates Director chat without internal scroll, fixes post-approve Storyboard CTA, and uses clean creator terminology', async () => {
    const approvedNoPlanWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      concepts: {
        editsUsed: 0,
        maxFreeEdits: 3,
        messages: [],
        approvedId: 'concept-1',
        options: [],
      },
      plan: null,
      messages: Array.from({ length: 6 }, (_, i) => ({
        id: `m-${i + 1}`,
        role: i % 2 === 0 ? ('user' as const) : ('director' as const),
        text: `Direction note #${i + 1}`,
        createdAt: 1000 + i * 100,
      })),
      edl: {
        rev: 2,
        createdAt: 2000,
        summary: 'Tightened beat cuts across chorus transitions.',
        cuts: [],
      },
      previewRev: 0,
      jobs: [],
      rev: 4,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: approvedNoPlanWip });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    // Post-approve fallback toolbar CTA shows Build Storyboard (2 CR) instead of Start Concepts (5 CR)
    expect(await screen.findByRole('button', { name: /Build Storyboard \(2 CR\)/i })).toBeTruthy();

    // Clean Final Cut terminology (zero "Producer" leak)
    expect(screen.getByText('Final Cut #2')).toBeTruthy();
    expect(screen.queryByText(/Producer/i)).toBeNull();

    // Paginated Director Chat shows latest page first & navigates Earlier/Newer
    expect(await screen.findByText('Direction note #6')).toBeTruthy();
    expect(screen.queryByText('Direction note #1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Earlier messages' }));
    expect(await screen.findByText('Direction note #1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Jump to latest messages' })).toBeTruthy();

    // Master waveform passes progress, duration, and showPlayhead=false so external 60fps DOM playhead is never duplicated
    const wave = screen.getByTestId('waveform');
    expect(wave.getAttribute('data-show-playhead')).toBe('false');
    expect(wave.getAttribute('data-progress')).toBe('0');
    expect(wave.getAttribute('data-duration')).toBe('40');
  });

  it('flips shot card immediately from queued to rendering on wip-less shot stream events', async () => {
    const shot1 = makeShot({ id: 'shot-1', index: 0, status: 'draft' });
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'review',
      quality: '720p',
      plan: {
        bible: {
          concept: 'c',
          look: 'l',
          palette: 'p',
          lens: '35mm',
          lighting: 'neon',
          motif: 'rain',
          assets: [],
        },
        sections: [
          {
            id: 'sec-1',
            label: 'Verse 1',
            tags: ['verse'],
            startSec: 0,
            endSec: 20,
            energy: 0.7,
            notes: '',
            shots: [shot1],
          },
        ],
      },
      messages: [],
      previewRev: 0,
      jobs: [],
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });

    let emitStartRendering!: () => void;
    const queuedGate = new Promise<void>((resolve) => {
      emitStartRendering = resolve;
    });
    let releaseRender!: () => void;
    const renderGate = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    apiMocks.runRender.mockImplementationOnce(async (_songId, _opts, onEvent) => {
      const queuedWip: Wip = structuredClone(initialWip);
      queuedWip.rev = 6;
      queuedWip.stage = 'rendering';
      queuedWip.plan!.sections[0].shots[0].status = 'queued';
      onEvent({ type: 'wip', wip: queuedWip });
      await queuedGate;
      onEvent({ type: 'shot', shotId: 'shot-1', status: 'rendering' });
      await renderGate;
      const doneWip: Wip = structuredClone(queuedWip);
      doneWip.rev = 7;
      doneWip.stage = 'review';
      doneWip.plan!.sections[0].shots[0].status = 'ready';
      doneWip.plan!.sections[0].shots[0].clipUrl = 'https://cdn.example.com/shot-1.mp4';
      onEvent({ type: 'shot', shotId: 'shot-1', status: 'ready', wip: doneWip });
      onEvent({ type: 'done', completed: 1, failed: 0, wip: doneWip });
    });

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const renderBtn = await screen.findByRole('button', { name: 'Render Clips' });
    fireEvent.click(renderBtn);
    await waitFor(() => {
      expect(apiMocks.runRender).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole('tab', { name: /Storyboard/i }));

    await waitFor(() => {
      expect(screen.getAllByText(/Queued/i).length).toBeGreaterThan(0);
    });
    emitStartRendering();
    await waitFor(() => {
      expect(screen.getAllByText(/Rendering/i).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/Queued/i)).toBeNull();
    releaseRender();
    await waitFor(() => {
      expect(screen.queryByText(/Rendering/i)).toBeNull();
    });
  });
});
