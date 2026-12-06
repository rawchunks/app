// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import type { Song } from '../src/lib/schema';
import type { Asset, Bundle, Score, Shot, StreamEvent, Wip } from '../src/lib/video';

const apiMocks = vi.hoisted(() => ({
  loadProject: vi.fn(),
  updateShot: vi.fn(),
  requestFrame: vi.fn(),
  runConcepts: vi.fn(),
  runRender: vi.fn(),
  discardProject: vi.fn(),
  clearCachedBundle: vi.fn(),
  ensureSongStemsInBackground: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../src/hooks/use-session', () => ({
  useSession: () => ({
    account: { address: '0x1111111111111111111111111111111111111111' },
    active: true,
    credits: 100,
    budgetRemaining: 100,
    refreshSession: vi.fn(async () => {}),
    refreshCredits: vi.fn(async () => {}),
  }),
}));

vi.mock('../src/lib/gate', () => ({
  openGate: vi.fn(async () => true),
}));

vi.mock('../src/components/account', () => ({
  AccountChip: () => <div data-testid="account-chip" />,
}));

vi.mock('../src/components/session', () => ({
  Session: () => <div data-testid="session-chip" />,
}));

vi.mock('../src/components/waveform', () => ({
  Waveform: () => <div data-testid="waveform" />,
}));

vi.mock('../src/lib/video', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/video')>();
  class MockDeck {
    bindSlots() {}
    setSource() {}
    setLoop() {}
    seek() {}
    play() { return Promise.resolve(); }
    pause() {}
    dispose() {}
    getTime() { return 0; }
    isPlaying() { return false; }
  }
  return {
    ...actual,
    Deck: MockDeck,
    loadProject: apiMocks.loadProject,
    updateShot: apiMocks.updateShot,
    requestFrame: apiMocks.requestFrame,
    runConcepts: apiMocks.runConcepts,
    runRender: apiMocks.runRender,
    discardProject: apiMocks.discardProject,
    clearCachedBundle: apiMocks.clearCachedBundle,
    ensureSongStemsInBackground: apiMocks.ensureSongStemsInBackground,
  };
});

import { Video } from '../src/pages/video';
import { clearAllVideoBundles, writeCachedVideoBundle } from '../src/lib/video';

const baseSong: Song = {
  id: 'song-vid-1',
  title: 'Neon Rain',
  creator: '0x1111111111111111111111111111111111111111',
  url: 'https://cdn.test/neon-rain.mp3',
  cover: 'https://cdn.test/cover.jpg',
  duration: 40,
  bpm: 120,
  created_at: '2026-12-01T00:00:00Z',
} as Song;

const baseScore: Score = {
  songId: baseSong.id,
  durationSec: 40,
  bpm: 120,
  beats: [0, 0.5, 1],
  downbeats: [0],
  peaks: [0.4, 0.7],
  stems: { vocals: 'https://cdn.test/v.mp3' },
  sections: [{ id: 'sec-1', label: 'Verse 1', startSec: 0, endSec: 20, energy: 0.7, tags: ['verse'] }],
  lyrics: [],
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
      rev: 3,
      updatedAt: Date.now(),
    };
    const bundle: Bundle = { song: baseSong, score: baseScore, wip };
    apiMocks.loadProject.mockResolvedValueOnce(bundle);

    render(<Video song={baseSong} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText('Glass Corridor').length).toBeGreaterThan(0);
    });

    // All 4 concept assets are rendered (zero .slice(0, 2) truncation)
    expect(screen.getByAltText('Ref 1')).toBeTruthy();
    expect(screen.getByAltText('Ref 2')).toBeTruthy();
    expect(screen.getByAltText('Ref 3')).toBeTruthy();
    expect(screen.getByAltText('Ref 4')).toBeTruthy();

    const refsGrid = document.querySelector('.video-concept-refs');
    expect(refsGrid?.getAttribute('data-count')).toBe('4');

    // User-provided refs get the "Yours" badge and plannedRefs appear as compact chips
    expect(screen.getAllByText('Yours')).toHaveLength(2);
    expect(screen.getByText('+LOC · Arcade Alley')).toBeTruthy();
    expect(screen.getByText('+PROP · Chrome Mic')).toBeTruthy();
  });

  it('flushes pending shot PATCH before requesting a fresh keyframe and sends the freshly edited frame prompt', async () => {
    const initialShot = makeShot();
    const initialWip: Wip = {
      songId: baseSong.id,
      stage: 'storyboard',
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

    // Open Edit Shot -> Prompt -> Start tab
    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^Prompt$/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^Start$/i }));

    const textarea = screen.getByLabelText('Start frame prompt') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Original start frame prompt');

    fireEvent.change(textarea, { target: { value: 'Fresh crimson silhouette under rain' } });
    fireEvent.blur(textarea);

    // Switch to Frames tab, pick 2K, and click "New start frame" BEFORE updateShot resolves
    fireEvent.click(screen.getByRole('tab', { name: /^Frames$/i }));
    fireEvent.click(screen.getByRole('button', { name: '2K' }));
    fireEvent.click(screen.getByRole('button', { name: 'New start frame' }));

    // PATCH must be in flight and requestFrame must wait for it
    await waitFor(() => {
      expect(apiMocks.updateShot).toHaveBeenCalledWith(baseSong.id, 'shot-1', {
        startFramePrompt: 'Fresh crimson silhouette under rain',
      });
    });
    expect(apiMocks.requestFrame).not.toHaveBeenCalled();

    // Now finish the PATCH and assert requestFrame runs strictly AFTER with the updated prompt and 2K size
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
      stage: 'storyboard',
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

    // Attach 5th reference to shot (exceeding legacy cap of 4)
    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Ref 5' }));

    await waitFor(() => {
      expect(apiMocks.updateShot).toHaveBeenCalledWith(baseSong.id, 'shot-1', {
        assetIds: ['asset-1', 'asset-2', 'asset-3', 'asset-4', 'asset-5'],
      });
    });

    // Open Refs tab (at 6/6 slots) and trigger in-place Regenerate on Ref 1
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
      stage: 'storyboard',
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
      rev: 12,
      updatedAt: Date.now(),
    };
    const emptyIdleWip: Wip = {
      songId: baseSong.id,
      stage: 'idle',
      quality: '720p',
      plan: null,
      messages: [],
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
      stage: 'storyboard',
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

    // Switch to shot 2 via filmstrip card
    fireEvent.click(screen.getByText('Second shot'));

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(/Edit start image/i)).toBeNull();
    });
  });

  it('prevents a slower async loadProject response from rolling back newer wip edits', async () => {
    const cachedWip: Wip = {
      songId: baseSong.id,
      stage: 'storyboard',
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
      rev: 5,
      updatedAt: Date.now(),
    };
    writeCachedVideoBundle(baseSong.id, baseScore, cachedWip);

    let resolveInitialLoad!: (b: Bundle) => void;
    apiMocks.loadProject.mockImplementationOnce(
      () =>
        new Promise<Bundle>((resolve) => {
          resolveInitialLoad = resolve;
        })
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

    // Open Edit Shot and regenerate start frame BEFORE initial loadProject resolves
    fireEvent.click(screen.getByRole('tab', { name: /Edit Shot/i }));
    fireEvent.click(screen.getByRole('button', { name: 'New start frame' }));

    await waitFor(() => {
      const startImg = screen.getByAltText('start keyframe') as HTMLImageElement;
      expect(startImg.getAttribute('src')).toBe('https://cdn.test/fresh-start.jpg');
    });

    // Now the slower initial loadProject resolves with stale rev=5 — must NOT roll back to stale-start.jpg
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

    // Player bar surfaces T1 / T2 pills directly
    await waitFor(() => {
      const playerBarLeft = document.querySelector('.video-player-bar-left') as HTMLElement | null;
      expect(playerBarLeft).toBeTruthy();
      expect(within(playerBarLeft!).getByRole('button', { name: 'T1' })).toBeTruthy();
      expect(within(playerBarLeft!).getByRole('button', { name: 'T2' })).toBeTruthy();
    });

    // Edit Shot header surfaces T1 / T2 directly on the default Frames subtab (no need to visit Cut subtab)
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
        })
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
      stage: 'storyboard',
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
      rev: 5,
      updatedAt: Date.now(),
    };
    apiMocks.loadProject.mockResolvedValueOnce({ song: baseSong, score: baseScore, wip: initialWip });
    apiMocks.runRender.mockImplementationOnce(
      async (_songId: string, _opts: unknown, onEvent: (ev: StreamEvent) => void) => {
        onEvent({ type: 'done', completed: 0, failed: 0, wip: initialWip });
      }
    );

    render(<Video song={baseSong} onBack={vi.fn()} />);

    const renderBtn = await screen.findByRole('button', { name: 'Render Clips' });
    fireEvent.click(renderBtn);

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledWith('No unlocked shots needed rendering');
    });
  });
});
