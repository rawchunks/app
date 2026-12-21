// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddLanePopover } from '@/components/daw/board/matrix';
import { StageWave } from '@/components/daw/clip/clip';
import { Deck } from '@/components/daw/deck/deck';
import { Palette } from '@/components/daw/editor/palette';
import { Browser, CHAIN_PRESETS_STORAGE_KEY } from '@/components/daw/toolbox/browser';
import { Drums } from '@/components/daw/toolbox/drums';
import { Keys } from '@/components/daw/toolbox/keys';
import {
  MIDI_NOTE_OPTIONS,
  Sampler,
  parseSfzZones,
  syncSamplerZonesToHost,
} from '@/components/daw/toolbox/sampler';
import { SpatialStage } from '@/components/daw/toolbox/spatial';
import { Toolbox } from '@/components/daw/toolbox/toolbox';
import { SessionContext, type SessionContextValue } from '@/contexts/session';
import { dspHost } from '@/lib/daw/host';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import { useDawStore } from '@/lib/daw/store';
import { DEFAULT_FX, type DAWTrack } from '@/lib/daw/types';

describe('Atomic Slice 1.2a — Adaptive Mobile Switcher, Deck Error Boundary, Drums 1/12T & 3D Stage UI', () => {
  beforeEach(() => {
    const tracks: DAWTrack[] = [
      {
        id: 'master',
        name: 'Master',
        type: 'master',
        color: 'var(--stem-master)',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        fx: DEFAULT_FX,
        clips: [],
      },
      {
        id: 'vox-1',
        name: 'Vocals',
        type: 'stem',
        stemType: 'vocals',
        color: 'var(--stem-vocals)',
        volume: 0.9,
        pan: 0,
        muted: false,
        solo: false,
        fx: DEFAULT_FX,
        clips: [],
      },
      {
        id: 'gtr-1',
        name: 'Guitar',
        type: 'stem',
        stemType: 'guitar',
        color: 'var(--stem-guitar)',
        volume: 0.85,
        pan: 0,
        muted: false,
        solo: false,
        fx: DEFAULT_FX,
        clips: [],
      },
      {
        id: 'drm-1',
        name: 'Drums',
        type: 'sequencer',
        color: 'var(--stem-drums)',
        volume: 0.9,
        pan: 0,
        muted: false,
        solo: false,
        fx: DEFAULT_FX,
        clips: [],
      },
    ];
    useDawStore.setState({
      songId: 'mobile-test-song',
      bpm: 120,
      duration: 60,
      selectedTrackId: 'vox-1',
      tracks,
      activeRightTab: 'create',
      activeWorkbenchTab: 'master',
    });
  });

  it('deletes split-brain mobileExpand / c1-mobile-restore-bar completely and locks unified 1 + [1+1] CONSOLE | AI EDITS switcher across all mobile <= 768px while hiding it on desktop > 768px', () => {
    const editorTsx = readFileSync(path.resolve(process.cwd(), 'src/pages/editor.tsx'), 'utf8');
    const toolboxTsx = readFileSync(path.resolve(process.cwd(), 'src/components/daw/toolbox/toolbox.tsx'), 'utf8');
    const editorCss = readFileSync(path.resolve(process.cwd(), 'src/styles/daw/editor.css'), 'utf8');
    const toolboxCss = readFileSync(path.resolve(process.cwd(), 'src/styles/daw/toolbox.css'), 'utf8');

    // Zero split-brain mobileExpand / restore-bar anywhere
    for (const src of [editorTsx, toolboxTsx, editorCss]) {
      expect(src).not.toContain('mobileExpand');
      expect(src).not.toContain('mobileExpanded');
      expect(src).not.toContain('onMobileExpandChange');
      expect(src).not.toContain('mobile-expand');
      expect(src).not.toContain('c1-mobile-restore');
      expect(src).not.toContain('SPLIT VIEW');
    }

    expect(editorTsx).toContain('c1-mobile-deck-bar');
    expect(editorTsx).toContain('<span>CONSOLE</span>');
    expect(editorTsx).toContain('<span>AI EDITS</span>');
    expect(editorTsx).not.toContain('AI DECK');

    // Desktop (> 768px) base rule MUST precede @media (max-width: 768px) so desktop keeps it hidden while <= 768px overrides cleanly
    const desktopHideIdx = editorCss.indexOf('.c1-mobile-deck-bar {\n    display: none;\n  }');
    const mobileMediaIdx = editorCss.indexOf('@media (max-width: 768px) {');
    const compactMediaIdx = editorCss.indexOf('@media (max-width: 768px) and (max-height: 719px) {');
    expect(desktopHideIdx).toBeGreaterThan(-1);
    expect(mobileMediaIdx).toBeGreaterThan(desktopHideIdx);
    expect(compactMediaIdx).toBeGreaterThan(mobileMediaIdx);

    const standardMobileCss = editorCss.slice(mobileMediaIdx, compactMediaIdx);
    const compactMobileCss = editorCss.slice(compactMediaIdx);

    // Standard mobile (<= 768px, e.g. 390x844): unified 1 + [1+1] switcher + 52/48 split + 36px bar
    expect(standardMobileCss).toContain('.c1-mobile-deck-bar {\n      height: 36px;\n      flex: 0 0 36px;\n      display: grid;\n      grid-template-columns: repeat(2, minmax(0, 1fr));\n      gap: 6px;\n      box-sizing: border-box;\n    }');
    expect(standardMobileCss).toContain('.c1-mobile-deck-pill {\n      height: 36px;');
    expect(standardMobileCss).toContain('.c1-upper-stage.is-multi,\n    .c1-upper-stage.is-pro {\n      flex: 52 1 0;\n      min-height: 0;\n      max-height: 54%;\n    }');
    expect(standardMobileCss).toContain('.c1-lower-workbench.is-multi,\n    .c1-lower-workbench.is-pro {\n      display: flex;\n      flex-direction: column;\n      gap: 6px;\n      flex: 48 1 0;');
    expect(standardMobileCss).toContain(".c1-studio-shell[data-mobile-focus='toolbox'] .c1-workbench-right");
    expect(standardMobileCss).toContain(".c1-studio-shell[data-mobile-focus='studio'] .c1-workbench-left");

    // Compact-height mobile (<= 768px and <= 719px, e.g. 390x664): 30px bar + 50/50 split
    expect(compactMobileCss).toContain('.c1-mobile-deck-bar {\n      height: 30px;\n      flex: 0 0 30px;\n      gap: 5px;\n    }');
    expect(compactMobileCss).toContain('.c1-mobile-deck-pill {\n      height: 30px;\n    }');
    expect(compactMobileCss).toContain('.c1-upper-stage.is-multi,\n    .c1-upper-stage.is-pro {\n      flex: 50 1 0;\n      min-height: 0;\n      max-height: 52%;\n    }');
    expect(compactMobileCss).toContain('.c1-lower-workbench.is-multi,\n    .c1-lower-workbench.is-pro {\n      gap: 4px;\n      flex: 50 1 0;\n      min-height: 0;\n    }');

    // Mobile FX internal fit strictly scoped to .wb-panel-card.is-mobile (zero desktop leakage)
    expect(toolboxCss).toContain('.wb-panel-card.is-mobile .wb-dev-split-scope {\n    grid-template-columns: minmax(0, 1fr);\n    align-items: start;\n    align-content: start;\n  }');
    expect(toolboxCss).toContain('.wb-panel-card.is-mobile .wb-param-grid-3,\n  .wb-panel-card.is-mobile .wb-param-grid-4:has(> :nth-child(5)) {\n    grid-template-columns: repeat(3, minmax(0, 1fr));');
  });

  it('cycles through MIX, EQ, FX, INSTR, 3D, AI EDITS, LYRICS, ASSISTANT on mobile without resetting console tabs or spawning restore bars', async () => {
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('max-width: 768px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });

    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const sessionCtx = {
        active: false,
        walletReady: false,
        fundingSource: null,
        preferredSource: null,
        setPreferredSource: () => {},
        creditsBalanceMicro: 0,
        refresh: async () => {},
        openModal: () => {},
        closeModal: () => {},
        modalOpen: false,
        requireSession: async () => false,
        isModalOpen: false,
      } as unknown as SessionContextValue;
      const onMobileFocus = vi.fn();
      const onFocusMobile = vi.fn();
      const { container } = render(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            SessionContext.Provider,
            { value: sessionCtx },
            React.createElement(Toolbox, {
              selectedTrackId: 'vox-1',
              onMobileFocus,
            }),
            React.createElement(Deck, {
              song: { id: 's1', title: 'Test Song', url: 'https://example.com/s.mp3', duration: 60 } as never,
              options: undefined,
              parameters: {},
              onParametersChange: vi.fn(),
              task: 'edit',
              onSelectTask: vi.fn(),
              prompt: '',
              onPromptChange: vi.fn(),
              selectedQuality: '',
              onQualityChange: vi.fn(),
              editMode: 'balanced',
              onEditModeChange: vi.fn(),
              editStrength: 0.5,
              onEditStrengthChange: vi.fn(),
              instrument: 'guitar',
              onInstrumentChange: vi.fn(),
              remixStrength: 0.5,
              onRemixStrengthChange: vi.fn(),
              remixMode: 'style',
              onRemixModeChange: vi.fn(),
              targetDuration: 30,
              onTargetDurationChange: vi.fn(),
              stemType: 'vocals',
              onStemTypeChange: vi.fn(),
              voices: [],
              onOpenVoiceModal: vi.fn(),
              onOpenStage: vi.fn(),
              onExecute: vi.fn(),
              onCancelJob: vi.fn(),
              onToggleLoop: vi.fn(),
              onUndo: vi.fn(),
              processing: false,
              progress: 0,
              selectedTrackId: 'vox-1',
              onFocusMobile,
            }),
          ),
        ),
      );

      // Cycle every CONSOLE tab: EQ -> FX -> INSTR -> 3D -> MIX
      for (const [label, expectedTab] of [
        ['EQ', 'eq'],
        ['FX', 'fx'],
        ['INSTR', 'instruments'],
        ['3D', 'stage'],
      ] as const) {
        const tabBtn = screen.getByRole('tab', { name: label });
        await act(async () => {
          fireEvent.click(tabBtn);
        });
        expect(useDawStore.getState().activeWorkbenchTab).toBe(expectedTab);
        expect(tabBtn.getAttribute('aria-selected')).toBe('true');
        expect(container.querySelector('.c1-mobile-restore-bar')).toBeNull();
      }

      // Cycle every AI DECK tab: LYRICS -> ASSISTANT -> AI EDITS — activeWorkbenchTab MUST NOT reset!
      const tabBeforeDeck = useDawStore.getState().activeWorkbenchTab;
      for (const [pattern, expectedRight] of [
        [/LYRICS/i, 'lyrics'],
        [/ASSISTANT|ASSIST/i, 'assistant'],
        [/AI EDITS|AI/i, 'create'],
      ] as const) {
        const deckTabs = Array.from(container.querySelectorAll('.deck-tab-group .deck-tab'));
        const target = deckTabs.find((el) => pattern.test(el.textContent || ''));
        expect(target).toBeTruthy();
        await act(async () => {
          fireEvent.click(target!);
        });
        expect(useDawStore.getState().activeRightTab).toBe(expectedRight);
        expect(useDawStore.getState().activeWorkbenchTab).toBe(tabBeforeDeck);
        expect(container.querySelector('.c1-mobile-restore-bar')).toBeNull();
      }

      // Return to MIX tab cleanly
      const mixTab = screen.getByRole('tab', { name: /^MIX\b/i });
      await act(async () => {
        fireEvent.click(mixTab);
      });
      expect(useDawStore.getState().activeWorkbenchTab).toBe('master');
      expect(mixTab.getAttribute('aria-selected')).toBe('true');
      cleanup();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: origMatchMedia,
      });
    }
  });

  it('sanitizes raw backend/checkpoint optionsError in Deck so internal stack strings never render', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(Deck, {
          song: { id: 's1', title: 'Test Song', url: 'https://example.com/s.mp3', duration: 60 } as never,
          options: undefined,
          optionsError: 'Failed loading /tmp/checkpoints/acestep_v1.safetensors in worker/retrain/serve.py (GCS Gate 4)',
          parameters: {},
          onParametersChange: vi.fn(),
          task: 'edit',
          onSelectTask: vi.fn(),
          prompt: '',
          onPromptChange: vi.fn(),
          selectedQuality: '',
          onQualityChange: vi.fn(),
          editMode: 'balanced',
          onEditModeChange: vi.fn(),
          editStrength: 0.65,
          onEditStrengthChange: vi.fn(),
          instrument: 'guitar',
          onInstrumentChange: vi.fn(),
          remixStrength: 0.5,
          onRemixStrengthChange: vi.fn(),
          remixMode: 'style',
          onRemixModeChange: vi.fn(),
          targetDuration: 30,
          onTargetDurationChange: vi.fn(),
          stemType: 'vocals',
          onStemTypeChange: vi.fn(),
          voices: [],
          onOpenVoiceModal: vi.fn(),
          onOpenStage: vi.fn(),
          onExecute: vi.fn(),
          onCancelJob: vi.fn(),
          onToggleLoop: vi.fn(),
          onUndo: vi.fn(),
          processing: false,
          progress: 0,
          selectedTrackId: 'vox-1',
        }),
      ),
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toContain('/tmp/');
    expect(alert.textContent).not.toContain('safetensors');
    expect(alert.textContent).not.toContain('worker/retrain');
    expect(alert.textContent).not.toContain('Gate 4');
    expect(alert.textContent).not.toContain('acestep');
    expect(alert.textContent).toBe('Editor tools are temporarily unavailable — please retry');
  });

  it('renders 5 functional multi-track 3D Stage presets and updates real spatial coordinates across tracks', async () => {
    render(React.createElement(SpatialStage, {}));

    for (const label of ['Wide', 'Intimate', 'Vocal Front', 'Hall', '360° Arena']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Vocal Front' }));
    });

    const tracks = useDawStore.getState().tracks;
    const vox = tracks.find((t) => t.id === 'vox-1');
    const gtr = tracks.find((t) => t.id === 'gtr-1');
    expect(vox?.spatial?.enabled).toBe(true);
    expect(vox?.spatial?.roomPreset).toBe('vocalFront');
    expect(vox?.spatial?.distance).toBeCloseTo(0.7, 1);
    expect(gtr?.spatial?.enabled).toBe(true);
    expect(gtr?.spatial?.distance).toBeGreaterThan(2.5);
  });

  it('renders 1/12T triplet rate selector in Drums and updates voice rate to trip', async () => {
    useDawStore.setState({ selectedTrackId: 'drm-1' });
    const drmTrack = useDawStore.getState().tracks.find((t) => t.id === 'drm-1');
    render(React.createElement(Drums, { track: drmTrack, inline: true }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /OPEN DRUMS/i }));
    });

    const tripBtn = screen.getByRole('button', { name: '1/12T' });
    expect(tripBtn).toBeTruthy();

    await act(async () => {
      fireEvent.click(tripBtn);
    });

    const updated = useDawStore.getState().tracks.find((t) => t.id === 'drm-1');
    const voices = updated?.drumPattern ?? updated?.sequencerVoices ?? [];
    expect(voices[0]?.rate).toBe('trip');
  });
});

describe('Atomic Slice 1.5 — UI/Toolbox/Palette/Spatial/Browser/Sampler/Clip/Matrix & 390x664 CSS', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    window.localStorage.clear();
    useDawStore.setState({
      songId: 'slice15-song',
      bpm: 120,
      duration: 60,
      selectedTrackId: 'vox-1',
      activeRightTab: 'create',
      activeWorkbenchTab: 'master',
      tracks: [
        {
          id: 'master',
          name: 'Master',
          type: 'master',
          color: 'var(--stem-master)',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [],
          devices: [],
        },
        {
          id: 'vox-1',
          name: 'Vocals',
          type: 'stem',
          stemType: 'vocals',
          color: 'var(--stem-vocals)',
          volume: 0.9,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [
            {
              id: 'clip-1',
              name: 'Vox Take',
              url: 'https://example.test/vox.wav',
              startTime: 0,
              offset: 0,
              duration: 12,
              devices: [],
            },
          ],
          devices: [
            {
              id: 'wclap-1',
              kind: 'wclap',
              pluginId: 'space.rawchunks.tape',
              name: 'Tape',
              enabled: true,
              bypassed: false,
              stateBase64: 'UkNTVA==',
              params: { '0': 0.42 },
            },
          ],
        },
        {
          id: 'keys-1',
          name: 'Keys',
          type: 'pianoroll',
          instrumentKind: 'keys',
          color: 'var(--stem-keys)',
          volume: 0.9,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [],
          devices: [],
        },
        {
          id: 'drm-1',
          name: 'Drums',
          type: 'sequencer',
          instrumentKind: 'drums',
          color: 'var(--stem-drums)',
          volume: 0.9,
          pan: 0,
          muted: false,
          solo: false,
          fx: DEFAULT_FX,
          clips: [],
          devices: [],
        },
      ],
    });
  });

  it('enforces exact approved 390x664 CSS rules in editor.css and board.css and prunes dead max-height: 540px selectors', () => {
    const editorCss = readFileSync(path.resolve(process.cwd(), 'src/styles/daw/editor.css'), 'utf8');
    const boardCss = readFileSync(path.resolve(process.cwd(), 'src/styles/daw/board.css'), 'utf8');

    expect(editorCss).toContain('.c1-mobile-deck-bar {\n      height: 30px;\n      flex: 0 0 30px;');
    expect(editorCss).toContain('.c1-mobile-deck-pill {\n      height: 30px;');
    expect(editorCss).toContain('.c1-upper-stage.is-multi,\n    .c1-upper-stage.is-pro {\n      flex: 50 1 0;\n      min-height: 0;\n      max-height: 52%;\n    }');
    expect(editorCss).toContain('.c1-lower-workbench.is-multi,\n    .c1-lower-workbench.is-pro {\n      gap: 4px;\n      flex: 50 1 0;\n      min-height: 0;\n    }');

    expect(boardCss).toContain('.c1-track-lane.is-multi-track .c1-lane-hdr {\n      padding: 2px 5px;\n      gap: 2px;\n      overflow: hidden;\n    }');
    expect(boardCss).toContain('.c1-track-lane.is-multi-track .c1-stem-badge {\n      height: 18px;\n      min-height: 18px;\n      line-height: 1;\n      padding: 0 5px;\n      font-size: var(--font-xs);\n    }');
    expect(boardCss).toContain('.c1-track-lane.is-multi-track .c1-msr-btn {\n      height: 18px;\n      min-height: 18px;\n      line-height: 1;\n      font-size: var(--font-xs);\n    }');
    expect(boardCss).not.toContain('.c1-ruler-row');
    expect(boardCss).not.toContain('.c1-sections-row');
    expect(boardCss).not.toContain('.c1-lane-fader');
  });

  it('palette.tsx routes view-eq to eq and view-master to master bus', async () => {
    const onOpenTool = vi.fn();
    const onSelectTrack = vi.fn();
    render(
      React.createElement(Palette, {
        isOpen: true,
        onClose: vi.fn(),
        selectedTrackId: 'vox-1',
        bpm: 120,
        onBpmChange: vi.fn(),
        onSelectTrack,
        onAddTrack: vi.fn(),
        onOpenTool,
        onTogglePlay: vi.fn(),
        onStop: vi.fn(),
        onReturnToZero: vi.fn(),
        onToggleLoop: vi.fn(),
        onUndo: vi.fn(),
        onRedo: vi.fn(),
        onCut: vi.fn(),
        onCopy: vi.fn(),
        onPaste: vi.fn(),
        onDelete: vi.fn(),
        onIsolateStems: vi.fn(),
        onOpenCommit: vi.fn(),
        onOpenBranches: vi.fn(),
        onOpenLive: vi.fn(),
        onOpenExport: vi.fn(),
        onOpenShortcuts: vi.fn(),
        onRevertAll: vi.fn(),
        onSelectTask: vi.fn(),
      }),
    );

    const search = screen.getByRole('textbox');
    await act(async () => {
      fireEvent.change(search, { target: { value: 'Masking EQ' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Open Masking EQ (EQ)'));
    });
    expect(onOpenTool).toHaveBeenLastCalledWith('mixer');
    expect(useDawStore.getState().activeWorkbenchTab).toBe('eq');

    await act(async () => {
      fireEvent.change(search, { target: { value: 'Master Bus' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Open Master Bus (MST)'));
    });
    expect(onSelectTrack).toHaveBeenCalledWith('master');
    expect(onOpenTool).toHaveBeenLastCalledWith('mixer');
    expect(useDawStore.getState().activeWorkbenchTab).toBe('bus');
  });

  it('spatial.tsx keeps stereo mode distinctly stereo without mapping to binaural', async () => {
    render(React.createElement(SpatialStage, {}));
    const stereoBtn = screen.getByRole('button', { name: 'Stereo' });
    await act(async () => {
      fireEvent.click(stereoBtn);
    });
    const vox = useDawStore.getState().tracks.find((t) => t.id === 'vox-1');
    expect(vox?.spatial?.mode).toBe('stereo');
    expect(vox?.spatial?.binaural).toBe(false);
    expect(vox?.spatial?.enabled).toBe(false);
    expect(stereoBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('browser.tsx uses chainPresets storage key without project prefix and preserves WCLAP slots on save/load', async () => {
    expect(CHAIN_PRESETS_STORAGE_KEY).toBe('chainPresets');
    const vox = useDawStore.getState().tracks.find((t) => t.id === 'vox-1')!;
    render(React.createElement(Browser, { mode: 'presets', track: vox }));

    const saveBtn = screen.getByRole('button', { name: /SAVE/i });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(saveBtn);
    });

    const savedRaw = window.localStorage.getItem('chainPresets');
    expect(savedRaw).toBeTruthy();
    expect(window.localStorage.getItem('rawchunks.chainPresets')).toBeNull();
    const parsed = JSON.parse(savedRaw!);
    expect(parsed[0].devices).toHaveLength(1);
    expect(parsed[0].devices[0]).toMatchObject({
      kind: 'wclap',
      pluginId: 'space.rawchunks.tape',
      stateBase64: 'UkNTVA==',
      params: { '0': 0.42 },
    });

    // Apply saved WCLAP preset to clean master track
    cleanup();
    const mst = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    render(React.createElement(Browser, { mode: 'presets', track: mst }));
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'USER' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Vocals Chain'));
    });
    const updatedMst = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    const loadedWclap = updatedMst.devices?.find((d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.tape');
    expect(loadedWclap).toBeTruthy();
    expect(loadedWclap?.stateBase64).toBe('UkNTVA==');
    expect(loadedWclap?.params['0']).toBe(0.42);
  });

  it('sampler.tsx unlocks full 0..127 MIDI key range, mounts strictly one sfzInputRef, pushes native pingpong/velocity/RR via clearSamplerZones + setSamplerZone without buffer duplication, and parses SFZ RR groups cleanly', async () => {
    expect(MIDI_NOTE_OPTIONS).toHaveLength(128);
    expect(MIDI_NOTE_OPTIONS[0]).toBe(0);
    expect(MIDI_NOTE_OPTIONS[127]).toBe(127);

    const { container } = render(React.createElement(Sampler, {}));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /OPEN SAMPLER/i }));
    });
    expect(container.querySelectorAll('input[aria-label="Import SFZ zone map"]')).toHaveLength(1);

    const uploadSpy = vi.spyOn(dspHost, 'uploadClip');
    const clearSpy = vi.spyOn(dspHost, 'clearSamplerZones').mockImplementation(() => {});
    const setZoneSpy = vi.spyOn(dspHost, 'setSamplerZone').mockImplementation(() => {});

    syncSamplerZonesToHost(
      'smp-1',
      [
        {
          id: 'z-vel',
          name: 'Soft PP',
          startSample: 0,
          endSample: 4096,
          rootNote: 60,
          lowKey: 0,
          highKey: 127,
          lowVel: 0,
          highVel: 0.5,
          gainDb: 0,
          pan: 0,
          loopMode: 'pingpong',
          playMode: 'pingpong',
          reversed: true,
          rrGroup: 2,
          rrIndex: 1,
        },
        {
          id: 'z-full',
          name: 'Full PP',
          startSample: 0,
          endSample: 4096,
          rootNote: 60,
          lowKey: 0,
          highKey: 127,
          lowVel: 0,
          highVel: 1,
          gainDb: 0,
          pan: 0,
          loopMode: 'pingpong',
          playMode: 'pingpong',
        },
      ],
      10,
      'dev-smp-1',
    );
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(clearSpy).toHaveBeenCalledWith('smp-1', 'dev-smp-1');
    expect(setZoneSpy).toHaveBeenCalledTimes(2);
    expect(setZoneSpy).toHaveBeenNthCalledWith(
      1,
      'smp-1',
      0,
      expect.objectContaining({
        clipId: 10,
        lowVel: 0,
        highVel: 0.5,
        loopMode: 'pingpong',
        reversed: true,
        rrGroup: 2,
        rrIndex: 1,
      }),
      'dev-smp-1',
    );

    // SFZ RR parser: seq_length=1 disables RR; distinct key/vel regions get distinct rrGroups
    const sfz = [
      '<region> key=60 seq_length=1 seq_position=1 sample=single.wav',
      '<region> key=62 seq_length=2 seq_position=1 sample=snare1.wav',
      '<region> key=62 seq_length=2 seq_position=2 sample=snare2.wav',
      '<region> key=64 seq_length=2 seq_position=1 sample=hat1.wav',
      '<region> key=64 seq_length=2 seq_position=2 sample=hat2.wav',
    ].join('\n');
    const parsed = parseSfzZones(sfz, 48000);
    expect(parsed).toHaveLength(5);
    expect(parsed[0].rrGroup).toBeUndefined();
    expect(parsed[1].rrGroup).toBe(1);
    expect(parsed[1].rrIndex).toBe(0);
    expect(parsed[2].rrGroup).toBe(1);
    expect(parsed[2].rrIndex).toBe(1);
    expect(parsed[3].rrGroup).toBe(2);
    expect(parsed[4].rrGroup).toBe(2);
  });

  it('drums.tsx exposes per-voice volume and mute controls in pad inspector; keys.tsx exposes all 28 Synth params; matrix.tsx passes createNew: true; clip.tsx exposes all 7 Per-Clip FX params', async () => {
    // 1. Drums per-voice volume & mute
    useDawStore.setState({ selectedTrackId: 'drm-1' });
    const drmTrack = useDawStore.getState().tracks.find((t) => t.id === 'drm-1');
    render(React.createElement(Drums, { track: drmTrack, inline: true }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /OPEN DRUMS/i }));
    });
    const volSlider = screen.getByLabelText('Pad Volume') as HTMLInputElement;
    const muteBtn = screen.getByRole('button', { name: 'Mute Pad' });
    await act(async () => {
      fireEvent.change(volSlider, { target: { value: '0.6' } });
      fireEvent.click(muteBtn);
    });
    const updatedDrm = useDawStore.getState().tracks.find((t) => t.id === 'drm-1');
    const drmVoices = updatedDrm?.drumPattern ?? updatedDrm?.sequencerVoices ?? [];
    expect(drmVoices[0]?.volume).toBeCloseTo(0.6, 2);
    expect(drmVoices[0]?.muted).toBe(true);
    cleanup();

    // 2. Keys exposes all 28 Synth params across compact tabbed banks
    useDawStore.setState({ selectedTrackId: 'keys-1' });
    const keysTrack = useDawStore.getState().tracks.find((t) => t.id === 'keys-1');
    render(React.createElement(Keys, { track: keysTrack }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /OPEN KEYS/i }));
    });
    const bankChecks: Array<[string, string[]]> = [
      ['OSC', ['Synth engine', 'Synth shape', 'Synth osc mix', 'Synth detune', 'Synth sub', 'Synth noise']],
      ['FILT', ['Synth filter mode', 'Synth filter cutoff', 'Synth resonance', 'Synth filter env depth', 'Synth keytrack']],
      ['AMP', ['Synth amp attack', 'Synth amp decay', 'Synth sustain', 'Synth release']],
      ['F-ENV', ['Synth filter attack', 'Synth filter decay', 'Synth filter sustain', 'Synth filter release']],
      ['FX', ['Synth drive', 'Synth chorus', 'Synth gain']],
      ['MOD', ['Synth LFO rate', 'Synth LFO depth', 'Synth LFO shape', 'Synth LFO target', 'Synth glide', 'Synth voice mode']],
    ];
    let exposedCount = 0;
    for (const [tabLabel, labels] of bankChecks) {
      await act(async () => {
        fireEvent.click(screen.getByRole('tab', { name: tabLabel }));
      });
      for (const lbl of labels) {
        expect(screen.getByLabelText(lbl)).toBeTruthy();
        exposedCount += 1;
      }
    }
    expect(exposedCount).toBe(28);
    cleanup();

    // 3. AddLanePopover (`+`) passes `{ createNew: true }`
    const onAddTrack = vi.fn();
    render(
      React.createElement(AddLanePopover, {
        open: true,
        onOpenChange: vi.fn(),
        onAddTrack,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByText('KEYS SYNTH').closest('button')!);
    });
    expect(onAddTrack).toHaveBeenCalledWith('pianoroll', { createNew: true });
    cleanup();

    // 4. Clip FX popover exposes editable params for all 7 Per-Clip FX
    const voxTrack = useDawStore.getState().tracks.find((t) => t.id === 'vox-1')!;
    render(
      React.createElement(StageWave, {
        songId: 'slice15-song',
        track: voxTrack,
        trackId: 'vox-1',
        clips: voxTrack.clips,
        totalDuration: 12,
        viewStart: 0,
        viewEnd: 12,
        color: 'var(--stem-vocals)',
        isFocused: true,
      }),
    );
    // Open Clip FX popover via hover/focus button when stage width >= 132
    const clipSrc = readFileSync(path.resolve(process.cwd(), 'src/components/daw/clip/clip.tsx'), 'utf8');
    for (const label of [
      'Clip FX gain',
      'Clip FX compressor threshold',
      'Clip FX saturation drive',
      'Clip FX exciter air',
      'Clip FX filter mode',
      'Clip FX delay feedback',
      'Clip FX reverb decay',
    ]) {
      expect(clipSrc).toContain(label);
    }
  });
});
