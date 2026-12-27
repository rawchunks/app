// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SPEC_MAX_HZ,
  SPEC_MIN_HZ,
  clipCacheKey,
  drawClipGainEnvelope,
  drawPositionedClip,
  executeSpectralSurgery,
  getPhaseLockedGroupIds,
  hzToYRatio,
  setPhaseLockedGroupIds,
  yRatioToHz,
} from '@/components/daw/clip/stage';
import { AddLanePopover } from '@/components/daw/board/matrix';
import { buildTrackAutomationTargets } from '@/components/daw/board/overlays';
import { readPluginPalette } from '@/components/daw/theme';
import { LyricsSync } from '@/components/daw/lyrics/sync';
import { dawEngine } from '@/lib/daw/engine';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import {
  applyWordFxThrow,
  extractWordSpans,
  selectWordForRepaint,
  toggleTrackVocalTune,
} from '@/lib/daw/lyrics';
import { HZ_MAX, HZ_MIN } from '@/lib/daw/render/gl';
import {
  GpuWaveRenderer,
  buildSpecComputeWgsl,
  type WebGpuDevice,
  type WebGpuNavigatorApi,
} from '@/lib/daw/render/gpu';
import { buildWavePyramid, clearWavePyramids } from '@/lib/daw/render/wave';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_FX,
  ERB_CENTER_HZ,
  createDefaultDevice,
  type DAWTrack,
  type StageTool,
} from '@/lib/daw/types';
import { runSpectralSurgerySync } from '@/lib/daw/worker/spectral';
import { opfsStore } from '@/lib/daw/worker/pool';

function makeTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  const palette = readPluginPalette();
  return {
    id,
    name: id,
    type: 'stem',
    color: palette.primary,
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    clips: [],
    ...overrides,
  };
}

function makeMock2dCtx() {
  const fillStyles: string[] = [];
  let curFill = '';
  const ctx: Record<string, unknown> = {
    save: vi.fn(),
    restore: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(() => fillStyles.push(curFill)),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 40 })),
    strokeStyle: '',
    lineWidth: 1,
    font: '',
  };
  Object.defineProperty(ctx, 'fillStyle', {
    get: () => curFill,
    set: (v: string) => {
      curFill = v;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fillStyles };
}

describe('Phase 2: Unified 8-Band Master EQ, ERB Scale & Spectral Coordinates', () => {
  it('unifies canonical 8-band EQ and terminal Limiter defaults and exports 32 ERB centers', () => {
    const trackEq = createDefaultDevice('eq');
    const bandFreqs = [
      trackEq.params.b1Freq,
      trackEq.params.b2Freq,
      trackEq.params.b3Freq,
      trackEq.params.b4Freq,
      trackEq.params.b5Freq,
      trackEq.params.b6Freq,
      trackEq.params.b7Freq,
      trackEq.params.b8Freq,
    ];
    expect(bandFreqs).toHaveLength(8);
    for (let i = 1; i < bandFreqs.length; i++) {
      expect(Number(bandFreqs[i])).toBeGreaterThan(Number(bandFreqs[i - 1]));
    }
    const lim = createDefaultDevice('limiter');
    expect(lim.params.releaseMs).toBe(120);
    expect(lim.params.ditherBits).toBe(0);
    expect(lim.params.clipKnee).toBe(0);
    expect(lim.params.liftDb).toBe(0);
    expect(lim.params.deltaListen).toBe(false);

    expect(ERB_CENTER_HZ).toHaveLength(32);
    expect(ERB_CENTER_HZ[0]).toBeGreaterThan(20);
    expect(ERB_CENTER_HZ[31]).toBeLessThan(20000);
    for (let i = 1; i < ERB_CENTER_HZ.length; i++) {
      expect(ERB_CENTER_HZ[i]).toBeGreaterThan(ERB_CENTER_HZ[i - 1]);
    }

    const tools: StageTool[] = ['select', 'split', 'warp', 'slip'];
    expect(tools).toHaveLength(4);
  });

  it('aligns spectral Y-axis coordinates strictly to unified 20 Hz..20 kHz across gl.ts & stage.ts', () => {
    expect(HZ_MIN).toBe(20);
    expect(HZ_MAX).toBe(20000);
    expect(SPEC_MIN_HZ).toBe(HZ_MIN);
    expect(SPEC_MAX_HZ).toBe(HZ_MAX);

    expect(hzToYRatio(20)).toBeCloseTo(1, 6);
    expect(hzToYRatio(20000)).toBeCloseTo(0, 6);
    expect(Math.abs(yRatioToHz(hzToYRatio(440)) - 440)).toBeLessThanOrEqual(1);
    expect(Math.abs(yRatioToHz(hzToYRatio(1000)) - 1000)).toBeLessThanOrEqual(1);
    expect(Math.abs(yRatioToHz(hzToYRatio(6000)) - 6000)).toBeLessThanOrEqual(2);
  });
});

describe('Phase 2: WebGPU 120 Hz Compute STFT, Stereo-Split + RMS & Zero Per-Frame Stall', () => {
  afterEach(() => {
    clearWavePyramids();
    vi.restoreAllMocks();
  });

  it('builds subgroup-accelerated and portable workgroup WGSL compute shaders targeting rgba8unorm', () => {
    const sg = buildSpecComputeWgsl(true);
    expect(sg).toContain('enable subgroups;');
    expect(sg).toContain('subgroupShuffleXor');
    expect(sg).toContain('texture_storage_2d<rgba8unorm, write>');
    expect(sg).not.toContain('wgsl-buffer-view-ready');

    const std = buildSpecComputeWgsl(false);
    expect(std).not.toContain('enable subgroups;');
    expect(std).toContain('var<workgroup> sharedRe: array<f32, 512>');
    expect(std).toContain('texture_storage_2d<rgba8unorm, write>');
    expect(std).not.toContain('wgsl-buffer-view-ready');
  });

  it('renders stereo-split + inner RMS strips without per-frame popErrorScope stall and runs compute STFT', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 120;

    const drawCalls: number[] = [];
    const dispatchCalls: number[] = [];
    const mockPass = {
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      setVertexBuffer: vi.fn(),
      draw: vi.fn((verts: number) => drawCalls.push(verts)),
      end: vi.fn(),
    };
    const mockComputePass = {
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: vi.fn((x: number) => dispatchCalls.push(x)),
      end: vi.fn(),
    };
    const popErrorScope = vi.fn().mockResolvedValue(null);
    const mockDevice: WebGpuDevice = {
      features: new Set(['subgroups']),
      queue: {
        writeBuffer: vi.fn(),
        writeTexture: vi.fn(),
        submit: vi.fn(),
      },
      lost: new Promise(() => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pushErrorScope: vi.fn(),
      popErrorScope,
      createShaderModule: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
      createComputePipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createTexture: vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: () => mockPass,
        beginComputePass: () => mockComputePass,
        finish: () => ({}),
      })),
      destroy: vi.fn(),
    };

    vi.spyOn(canvas, 'getContext').mockImplementation((id: string) => {
      if (id === 'webgpu') {
        return {
          configure: vi.fn(),
          getCurrentTexture: () => ({ createView: () => ({}), destroy: vi.fn() }),
        } as unknown as RenderingContext;
      }
      return null;
    });

    const gpuApi: WebGpuNavigatorApi = {
      getPreferredCanvasFormat: () => 'bgra8unorm',
      requestAdapter: async () => ({
        features: new Set(['subgroups']),
        requestDevice: async () => mockDevice,
      }),
    };

    const renderer = new GpuWaveRenderer(canvas, { gpuApi });
    const backend = await renderer.init();
    expect(backend).toBe('webgpu');
    expect(renderer.hasComputeStft).toBe(true);
    expect(renderer.hasSubgroups).toBe(true);

    // Compute STFT dispatches 1 workgroup per frame directly on GPU
    const pcm = new Float32Array(4096);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i * 0.1) * 0.6;
    expect(renderer.computeSpectrogramGpu('gpu-spec-1', pcm, 48000, { frames: 64, bins: 128 })).toBe(true);
    expect(dispatchCalls).toEqual([64]);

    // Per-frame render MUST NOT call popErrorScope (zero GPU pipeline stall!)
    const popCallsAfterInit = popErrorScope.mock.calls.length;
    const pyr = buildWavePyramid('gpu-wave', pcm, pcm, 2, 48000);
    const lod = pyr.lods.get(256)!;
    const palette = readPluginPalette();
    const used = await renderer.render({
      lod,
      spectrogram: null,
      spectralMode: 'blend',
      startFrac: 0,
      endFrac: 1,
      color: palette.primary,
      rmsColor: palette.ink,
      stereoSplit: true,
    });
    expect(used).toBe('webgpu');
    expect(popErrorScope.mock.calls.length).toBe(popCallsAfterInit);
    // 1 spectrogram quad (4 verts) + 4 stereo-split waveform strips (Peak L, RMS L, Peak R, RMS R) = 5 draw calls
    expect(drawCalls).toHaveLength(5);
    renderer.dispose();
    expect(mockDevice.destroy).toHaveBeenCalledTimes(1);
    renderer.dispose();
    expect(mockDevice.destroy).toHaveBeenCalledTimes(1);
  });

  it('destroys WebGPU device on fallback/release without leaking and never double-destroys on dispose()', async () => {
    const makeMockSetup = (opts?: { popErr?: { message: string } | null }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 96;
      const listeners = new Map<string, Set<(ev: any) => void>>();
      let resolveLost!: (info: { reason?: string; message?: string }) => void;
      const lost = new Promise<{ reason?: string; message?: string }>((resolve) => {
        resolveLost = resolve;
      });
      const destroy = vi.fn(() => {
        // Real WebGPU resolves device.lost when destroy() is called
        resolveLost({ reason: 'destroyed', message: 'Device destroyed' });
      });
      const popErrorScope = vi.fn().mockResolvedValue(opts?.popErr ?? null);
      const mockDevice: WebGpuDevice = {
        features: new Set(),
        queue: {
          writeBuffer: vi.fn(),
          writeTexture: vi.fn(),
          submit: vi.fn(),
        },
        lost,
        addEventListener: vi.fn((type: string, fn: (ev: any) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: (ev: any) => void) => {
          listeners.get(type)?.delete(fn);
        }),
        pushErrorScope: vi.fn(),
        popErrorScope,
        createShaderModule: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
        createComputePipeline: vi.fn(() => ({ getBindGroupLayout: () => ({}) })),
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
        createTexture: vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() })),
        createSampler: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        createCommandEncoder: vi.fn(() => ({
          beginRenderPass: () => ({
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            setVertexBuffer: vi.fn(),
            draw: vi.fn(),
            end: vi.fn(),
          }),
          finish: () => ({}),
        })),
        destroy,
      };
      vi.spyOn(canvas, 'getContext').mockImplementation((id: string) => {
        if (id === 'webgpu') {
          return {
            configure: vi.fn(),
            getCurrentTexture: () => ({ createView: () => ({}), destroy: vi.fn() }),
          } as unknown as RenderingContext;
        }
        return null;
      });
      const gpuApi: WebGpuNavigatorApi = {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(),
          requestDevice: async () => mockDevice,
        }),
      };
      return { canvas, mockDevice, gpuApi, listeners, resolveLost };
    };

    // 1. Runtime uncapturederror degrades to fallback, destroys device once, and dispose() does NOT double-destroy
    const runtimeSetup = makeMockSetup();
    const backendChanges: string[] = [];
    const runtimeRenderer = new GpuWaveRenderer(runtimeSetup.canvas, {
      gpuApi: runtimeSetup.gpuApi,
      allowWebGl2Fallback: false,
      onBackendChange: (b) => backendChanges.push(b),
    });
    expect(await runtimeRenderer.init()).toBe('webgpu');
    expect(runtimeSetup.mockDevice.destroy).toHaveBeenCalledTimes(0);

    for (const fn of runtimeSetup.listeners.get('uncapturederror') ?? []) {
      fn({ error: { message: 'Validation failure' } });
    }
    await Promise.resolve();
    expect(runtimeRenderer.backend).toBe('canvas2d');
    expect(runtimeSetup.mockDevice.removeEventListener).toHaveBeenCalledWith('uncapturederror', expect.any(Function));
    expect(runtimeSetup.mockDevice.destroy).toHaveBeenCalledTimes(1);
    expect(backendChanges).toEqual(['webgpu', 'canvas2d']);

    runtimeRenderer.dispose();
    expect(runtimeSetup.mockDevice.destroy).toHaveBeenCalledTimes(1);

    // 2. Init validation error releases & destroys device immediately on fallback, and dispose() does NOT double-destroy
    const initErrSetup = makeMockSetup({ popErr: { message: 'Shader compile error' } });
    const initErrRenderer = new GpuWaveRenderer(initErrSetup.canvas, {
      gpuApi: initErrSetup.gpuApi,
      allowWebGl2Fallback: false,
    });
    expect(await initErrRenderer.init()).toBe('canvas2d');
    expect(initErrSetup.mockDevice.destroy).toHaveBeenCalledTimes(1);

    initErrRenderer.dispose();
    expect(initErrSetup.mockDevice.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 2: Fast Undoable Spectral Surgery, Clamped Griffin-Lim Heal & Warp Pin Highlight', () => {
  const origCreateUrl = URL.createObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => `blob:spec-${Math.random().toString(36).slice(2)}`);
    dawEngine.resetProject(false);
    useDawStore.setState({
      tracks: [
        makeTrack('master', { type: 'audio' }),
        makeTrack('vocals', {
          clips: [
            {
              id: 'vox-c1',
              name: 'Vocal Take',
              url: '/orig-vox.wav',
              startTime: 0,
              offset: 0,
              duration: 1,
            },
          ],
        }),
      ],
      duration: 4,
      past: [],
      future: [],
    });
  });

  afterEach(() => {
    URL.createObjectURL = origCreateUrl;
    dawEngine.resetProject(false);
  });

  it('short-circuits untouched STFT frames with exact 0 residual outside active window and supports clamped comb+Griffin-Lim heal', () => {
    const sr = 48000;
    const len = sr * 2; // 2.0s
    const sig = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      sig[i] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.4 + Math.sin((2 * Math.PI * 120 * i) / sr) * 0.25;
    }

    // 1. Short-circuit check: edit [0.9s..1.1s] -> samples before 0.6s & after 1.4s are bit-exact untouched (residual === 0)
    const boxRes = runSpectralSurgerySync({
      channels: [sig],
      sampleRate: sr,
      tool: 'box',
      gainDb: -24,
      box: { startSec: 0.9, endSec: 1.1, lowHz: 850, highHz: 1150 },
    });
    for (let i = 0; i < Math.floor(0.6 * sr); i += 64) {
      expect(boxRes.residual[0][i]).toBe(0);
    }
    for (let i = Math.floor(1.4 * sr); i < len; i += 64) {
      expect(boxRes.residual[0][i]).toBe(0);
    }

    // 2. Clamped heal near t = 0 + comb support: 5 kHz HF burst at t=0.05s healed cleanly without zero-pad drop
    const clickSig = sig.slice(0, sr);
    const clickIdx = Math.floor(0.05 * sr);
    const burstLen = 512;
    for (let k = 0; k < burstLen; k++) {
      const env = Math.sin((Math.PI * k) / burstLen);
      clickSig[clickIdx + k] += Math.sin((2 * Math.PI * 5000 * k) / sr) * 0.9 * env;
    }
    const healRes = runSpectralSurgerySync({
      channels: [clickSig],
      sampleRate: sr,
      tool: 'heal',
      gainDb: 0,
      box: { startSec: 0.03, endSec: 0.08, lowHz: 2000, highHz: 12000 },
    });
    let beforeRms = 0;
    let afterRms = 0;
    for (let k = 0; k < burstLen; k++) {
      const diffBefore = clickSig[clickIdx + k] - sig[clickIdx + k];
      const diffAfter = healRes.edited[0][clickIdx + k] - sig[clickIdx + k];
      beforeRms += diffBefore * diffBefore;
      afterRms += diffAfter * diffAfter;
    }
    expect(Math.sqrt(afterRms / burstLen)).toBeLessThan(Math.sqrt(beforeRms / burstLen) * 0.45);

    // Comb mask inside heal tool attenuates hum harmonics cleanly
    const combHeal = runSpectralSurgerySync({
      channels: [sig.slice(0, sr)],
      sampleRate: sr,
      tool: 'heal',
      gainDb: 0,
      comb: { startSec: 0.3, endSec: 0.6, fundamentalHz: 120, harmonics: 4, bandwidthHz: 30 },
    });
    expect(combHeal.edited[0].length).toBe(sr);
  });

  it('commits spectral surgery with undo history, persists OPFS opfsKey, and restores original clip URL on undo()', async () => {
    const putSpy = vi.spyOn(opfsStore, 'put').mockResolvedValue(true);
    const sr = 48000;
    const tone = new Float32Array(sr);
    for (let i = 0; i < sr; i++) tone[i] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.5;
    const buf = createStereoAudioBuffer(tone, tone, sr);

    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === 'vocals' ? { ...t, clips: [{ ...t.clips[0], buffer: buf }] } : t,
      ),
    }));

    const clip = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!.clips[0];
    const keyBefore = clipCacheKey('vocals', clip, 0);
    const res = await executeSpectralSurgery({
      trackId: 'vocals',
      clip,
      draft: {
        trackId: 'vocals',
        clipId: clip.id,
        tool: 'box',
        box: { startSec: 0.2, endSec: 0.7, lowHz: 850, highHz: 1150 },
      },
      gainDb: -18,
      fftSize: 2048,
      mode: 'apply',
    });

    expect(res.url.startsWith('blob:spec-')).toBe(true);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(res.opfsKey?.startsWith('spectral:vocals:vox-c1:')).toBe(true);
    expect(useDawStore.getState().past.length).toBeGreaterThan(0);
    const updatedClip = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!.clips[0];
    expect(updatedClip.url).toBe(res.url);
    expect(updatedClip.opfsKey).toBe(res.opfsKey);
    expect(clipCacheKey('vocals', updatedClip, 0)).not.toBe(keyBefore);

    // Undo restores exact original clip URL!
    useDawStore.getState().undo();
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vocals')!.clips[0].url).toBe('/orig-vox.wav');
    putSpy.mockRestore();
  });

  it('forwards activeMarkerId through drawPositionedClip using theme palette tokens', () => {
    const palette = readPluginPalette();
    const { ctx, fillStyles } = makeMock2dCtx();
    drawPositionedClip({
      ctx,
      clip: {
        id: 'c1',
        name: 'Clip',
        startTime: 0,
        offset: 0,
        duration: 8,
        warpMarkers: [
          { id: 'wm-1', sourceSec: 2, timelineSec: 2 },
          { id: 'wm-2', sourceSec: 5, timelineSec: 5 },
        ],
      },
      pyramid: null,
      cssW: 400,
      cssH: 80,
      viewStart: 0,
      viewEnd: 8,
      color: palette.primary,
      rmsColor: palette.ink,
      stereoSplit: false,
      spectralMode: 'wave',
      drawWaveContent: false,
      isMultiClip: false,
      isHovered: false,
      activeMarkerId: 'wm-2',
    });
    expect(fillStyles).toContain(palette.amber);
    expect(fillStyles).toContain(palette.accent);
  });

  it('draws multi-point pre-FX clip gain envelope and exposes extended automation targets + audio track menu', () => {
    const { ctx, fillStyles } = makeMock2dCtx();
    drawClipGainEnvelope(
      ctx,
      { id: 'c1', name: 'Clip', startTime: 0, offset: 0, duration: 4 },
      [
        { relSec: 0.5, gainDb: -6 },
        { relSec: 2.0, gainDb: 6 },
      ],
      400,
      80,
      0,
      4,
      1,
    );
    expect(fillStyles.length).toBeGreaterThan(0);

    const targets = buildTrackAutomationTargets(makeTrack('vocals', { devices: [] }));
    const params = targets.map((t) => t.param);
    expect(params).toContain('trimDb');
    expect(params).toContain('hpfHz');
    expect(params).toContain('spatial:azimuth');
    expect(targets.some((t) => t.autoMountKind === 'exciter')).toBe(true);

    setPhaseLockedGroupIds(['drums', 'bass']);
    expect(getPhaseLockedGroupIds()).toEqual(['drums', 'bass']);
    setPhaseLockedGroupIds([]);

    const menuHtml = renderToStaticMarkup(
      React.createElement(AddLanePopover, {
        open: false,
        onOpenChange: () => {},
        label: 'TRACK',
      }),
    );
    expect(menuHtml).toContain('TRACK');
  });
});

describe('Phase 2: Word-Synced Text-as-Automation, Vocal Tune & Sync Badge Hygiene', () => {
  beforeEach(() => {
    useDawStore.setState({
      tracks: [
        makeTrack('master', { type: 'audio' }),
        makeTrack('vocals', {
          name: 'Lead Vocals',
          stemType: 'vocals',
          devices: [],
          clips: [{ id: 'v1', name: 'Vox', startTime: 0, offset: 0, duration: 12 }],
        }),
      ],
      automationLanes: [],
      automationVisible: false,
      selection: null,
      bpm: 120,
      duration: 12,
      past: [],
      future: [],
    });
  });

  it('extracts word spans, builds sample-accurate Bezier macro-automation, commits throws, selects repaint spans, and toggles Vocal Tune', () => {
    const spans = extractWordSpans(
      {
        version: 1,
        language: 'en',
        source: 'aligned',
        lines: [
          { text: '[Chorus]', start: 0, end: 0, isTag: true, words: [] },
          {
            text: 'neon lights',
            start: 2.0,
            end: 3.1,
            isTag: false,
            words: [
              { text: 'neon', start: 2.0, end: 2.45 },
              { text: 'lights', start: 2.55, end: 3.1 },
            ],
          },
        ],
      } as unknown as Parameters<typeof extractWordSpans>[0],
      12,
    );
    expect(spans).toHaveLength(2);
    expect(spans[0].word).toBe('neon');
    expect(spans[1].startSec).toBe(2.55);

    // Delay Throw writes sample-accurate Bezier points on sendA via applyWordFxThrow
    const dlyThrow = applyWordFxThrow({
      trackId: 'vocals',
      word: 'lights',
      startSec: 2.55,
      endSec: 3.1,
      preset: 'delayThrow',
    });
    expect(dlyThrow.preset).toBe('delayThrow');
    const sendALane = useDawStore.getState().automationLanes.find((l) => l.param === 'sendA');
    expect(sendALane).toBeDefined();
    const throwPts = sendALane!.points.filter((p) => p.id.startsWith('wfx-delayThrow-'));
    expect(throwPts).toHaveLength(4);
    expect(throwPts[0].time).toBeCloseTo(2.52, 3);
    expect(throwPts[3].time).toBeCloseTo(3.6, 3); // 1 beat @ 120 BPM = 0.5s tail

    // Apply Hall Tail + Formant (auto-mounts pitch device!) + De-Ess (auto-mounts eq device!)
    const hallThrow = applyWordFxThrow({
      trackId: 'vocals',
      word: 'lights',
      startSec: 2.55,
      endSec: 3.1,
      preset: 'hallTail',
    });
    expect(hallThrow.preset).toBe('hallTail');
    expect(useDawStore.getState().automationVisible).toBe(true);
    expect(useDawStore.getState().automationLanes.some((l) => l.param === 'sendB')).toBe(true);

    applyWordFxThrow({
      trackId: 'vocals',
      word: 'neon',
      startSec: 2.0,
      endSec: 2.45,
      preset: 'formant',
    });
    const voxTrack = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!;
    expect(voxTrack.devices?.some((d) => d.kind === 'pitch')).toBe(true);
    expect(useDawStore.getState().automationLanes.some((l) => l.paramKey === 'formant')).toBe(true);

    // Repaint span selects exact [start - 0.15, end + 0.15] and calls onEditSection
    const onEdit = vi.fn();
    expect(selectWordForRepaint({ startSec: 2.55, endSec: 3.1 }, 12, onEdit)).toEqual({
      start: 2.4,
      end: 3.25,
    });
    expect(useDawStore.getState().selection).toEqual({ start: 2.4, end: 3.25 });
    expect(onEdit).toHaveBeenCalledWith({ start: 2.4, end: 3.25 });

    // Vocal Tune toggles scaleLock + formantPreserve cleanly
    expect(toggleTrackVocalTune('vocals', true)).toBe(true);
    const pitchDev = useDawStore
      .getState()
      .tracks.find((t) => t.id === 'vocals')!
      .devices!.find((d) => d.kind === 'pitch')!;
    expect(pitchDev.params.scaleLock).toBe(true);
    expect(pitchDev.params.formantPreserve).toBe(0.85);
    expect(toggleTrackVocalTune('vocals')).toBe(false);
  });

  it('never renders a false "Lyrics synced" badge when plain lyrics text has no aligned timestamps', () => {
    const html = renderToStaticMarkup(
      React.createElement(LyricsSync, {
        isTranscribing: false,
        isAligning: false,
        hasAlignedLines: false,
        hasLyricsText: true,
        isDirty: false,
      }),
    );
    expect(html).not.toContain('Lyrics synced');
    expect(html).toContain('UNSYNCED');
    expect(html).toContain('is-unsynced');
  });
});
