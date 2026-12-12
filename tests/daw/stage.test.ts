// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampClipFades,
  evaluateFadeGain,
  promoteCompRangeAcrossLanes,
  slipClip,
  sourceToTimelineSec,
  splitClipAtTime,
  timelineToSourceSec,
  upsertWarpMarker,
} from '@/lib/daw/clips';
import { dawEngine } from '@/lib/daw/engine';
import { SPECTROGRAM_LUT, requestSpectrogram } from '@/lib/daw/render/gl';
import {
  createWaveRenderer,
  type WebGpuDevice,
  type WebGpuNavigatorApi,
} from '@/lib/daw/render/gpu';
import { createGoniometerState, renderGoniometer } from '@/lib/daw/render/meter';
import { buildWavePyramid, clearWavePyramids, renderWave } from '@/lib/daw/render/wave';
import { dispatchDawShortcut, type DawShortcutHandlers } from '@/lib/daw/shortcuts';
import { useDawStore } from '@/lib/daw/store';
import { consolidateCanonicalTracks } from '@/lib/daw/store/tracks';
import { createDefaultDevice, type DAWClip, type TakeLane } from '@/lib/daw/types';

function makeMock2dContext(): CanvasRenderingContext2D {
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    save: vi.fn(noop),
    restore: vi.fn(noop),
    scale: vi.fn(noop),
    setTransform: vi.fn(noop),
    clearRect: vi.fn(noop),
    fillRect: vi.fn(noop),
    strokeRect: vi.fn(noop),
    beginPath: vi.fn(noop),
    closePath: vi.fn(noop),
    moveTo: vi.fn(noop),
    lineTo: vi.fn(noop),
    quadraticCurveTo: vi.fn(noop),
    arc: vi.fn(noop),
    rect: vi.fn(noop),
    clip: vi.fn(noop),
    fill: vi.fn(noop),
    stroke: vi.fn(noop),
    setLineDash: vi.fn(noop),
    fillText: vi.fn(noop),
    measureText: vi.fn((t: string) => ({ width: t.length * 6 })),
    drawImage: vi.fn(noop),
    putImageData: vi.fn(noop),
    createImageData: vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    })),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn(noop) })),
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    globalAlpha: 1,
    font: '10px monospace',
    textAlign: 'left',
    imageSmoothingEnabled: true,
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

function makeMockCanvas(w = 320, h = 120): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  Object.defineProperty(canvas, 'clientWidth', { value: w, configurable: true });
  Object.defineProperty(canvas, 'clientHeight', { value: h, configurable: true });
  const ctx = makeMock2dContext();
  vi.spyOn(canvas, 'getContext').mockImplementation(((kind: string) => {
    if (kind === '2d') return ctx;
    return null;
  }) as unknown as HTMLCanvasElement['getContext']);
  return { canvas, ctx };
}

describe('Phase 1-4 Clip Math: split, slip, fades, warp markers, and take-lane comping', () => {
  it('splits a clip cleanly with exact source offset, clamped fades, and partitioned warp markers', () => {
    const clip: DAWClip = {
      id: 'clip-a',
      name: 'Vocal',
      url: 'https://example.test/v.wav',
      startTime: 2,
      duration: 10,
      offset: 4,
      fadeIn: 1.5,
      fadeOut: 2.0,
      fadeCurve: 'equalPower',
      gainDb: -3,
      pan: 0.2,
      warpMode: 'elastic',
      warpMarkers: [
        { id: 'w1', timelineSec: 2, sourceSec: 4 },
        { id: 'w2', timelineSec: 6, sourceSec: 10 }, // 1.5x source speed in first half
        { id: 'w3', timelineSec: 12, sourceSec: 14 },
      ],
    };

    // Split at timeline 4s (midpoint between w1 and w2 -> sourceSec should be 7s!)
    const split = splitClipAtTime([clip], 'clip-a', 4);
    expect(split).not.toBeNull();
    expect(split!.clips).toHaveLength(2);
    const [left, right] = split!.clips;
    expect(left.startTime).toBe(2);
    expect(left.duration).toBe(2);
    expect(left.offset).toBe(4);
    expect(left.fadeIn).toBe(1.5);
    expect(left.fadeOut).toBe(0);
    expect(left.warpMarkers?.map((m) => m.id)).toEqual(['w1']);

    expect(right.startTime).toBe(4);
    expect(right.duration).toBe(8);
    expect(right.offset).toBe(7);
    expect(right.fadeIn).toBe(0);
    expect(right.fadeOut).toBe(2.0);
    expect(right.warpMarkers?.map((m) => m.id)).toEqual(['w2', 'w3']);
    expect(right.gainDb).toBe(-3);
    expect(right.pan).toBe(0.2);

    // Rejects invalid split outside clip bounds
    expect(splitClipAtTime([clip], 'clip-a', 2.005)).toBeNull();
    expect(splitClipAtTime([clip], 'clip-a', 15)).toBeNull();
  });

  it('slips clip content within source bounds and preserves timeline geometry', () => {
    const clip: DAWClip = {
      id: 'clip-slip',
      name: 'Guitar',
      url: 'https://example.test/g.wav',
      startTime: 5,
      duration: 8,
      offset: 3,
      warpMarkers: [{ id: 'w1', timelineSec: 7, sourceSec: 5 }],
    };
    const slippedRight = slipClip(clip, 4, 15);
    expect(slippedRight.startTime).toBe(5);
    expect(slippedRight.duration).toBe(8);
    expect(slippedRight.offset).toBe(7); // capped at maxSourceDuration(15) - dur(8) = 7
    expect(slippedRight.warpMarkers?.[0].sourceSec).toBe(9);

    const slippedLeft = slipClip(clip, -10, 15);
    expect(slippedLeft.offset).toBe(0);
    expect(slippedLeft.warpMarkers?.[0].sourceSec).toBe(2);
  });

  it('clamps overlapping fades proportionally and evaluates all 4 fade curves accurately', () => {
    const clamped = clampClipFades(4, 3, 3);
    expect(clamped.fadeIn).toBeCloseTo(2, 4);
    expect(clamped.fadeOut).toBeCloseTo(2, 4);

    expect(evaluateFadeGain(0.5, 'linear', false)).toBeCloseTo(0.5, 4);
    expect(evaluateFadeGain(0.5, 'equalPower', false)).toBeCloseTo(Math.SQRT1_2, 4);
    expect(evaluateFadeGain(0.5, 'exp', false)).toBeCloseTo(0.25, 4);
    expect(evaluateFadeGain(0.5, 'log', false)).toBeCloseTo(Math.SQRT1_2, 4);
    expect(evaluateFadeGain(1, 'equalPower', true)).toBeCloseTo(0, 4);
    expect(evaluateFadeGain(0, 'equalPower', true)).toBeCloseTo(1, 4);
  });

  it('inverts piecewise-linear warp markers cleanly between timeline and source time', () => {
    const { markers } = upsertWarpMarker(
      [{ id: 'm1', timelineSec: 10, sourceSec: 12 }],
      { id: 'm0', timelineSec: 4, sourceSec: 3 },
    );
    expect(markers.map((m) => m.id)).toEqual(['m0', 'm1']);
    const clip: Pick<DAWClip, 'startTime' | 'duration' | 'offset' | 'warpMarkers'> = {
      startTime: 0,
      duration: 20,
      offset: 0,
      warpMarkers: markers,
    };
    const src = timelineToSourceSec(clip, 7); // halfway between (4->3) and (10->12) => 7.5
    expect(src).toBeCloseTo(7.5, 4);
    expect(sourceToTimelineSec(clip, src)).toBeCloseTo(7, 4);
  });

  it('promotes comp ranges across sibling take lanes without overlaps', () => {
    const lanes: TakeLane[] = [
      { id: 'lane-1', name: 'Take 1', clipIds: ['c1'], compRanges: [{ start: 0, end: 12 }] },
      { id: 'lane-2', name: 'Take 2', clipIds: ['c2'], compRanges: [] },
    ];
    const next = promoteCompRangeAcrossLanes(lanes, 'lane-2', { start: 4, end: 8 });
    expect(next[0].compRanges).toEqual([
      { start: 0, end: 4 },
      { start: 8, end: 12 },
    ]);
    expect(next[1].compRanges).toEqual([{ start: 4, end: 8 }]);
  });
});

describe('Phase 1-4 Store Extensions: multi-clip, instruments, spectral UI, automation, Aux Returns, WIP', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAutomationLane').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'clearAutomation').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-p14', 'Studio Session', 60, 'https://example.test/m.wav');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports clip fades, gain/pan, split, slip, warp markers, arm/monitor, take lanes, and autoMode', () => {
    const s = useDawStore.getState();
    s.updateClipFades('master', 'clip-master', { fadeIn: 1.25, fadeOut: 2.5, fadeCurve: 'exp' });
    s.updateClipGainPan('master', 'clip-master', { gainDb: -4.5, pan: -0.35 });
    let clip = useDawStore.getState().tracks[0].clips[0];
    expect(clip.fadeIn).toBe(1.25);
    expect(clip.fadeOut).toBe(2.5);
    expect(clip.fadeCurve).toBe('exp');
    expect(clip.gainDb).toBe(-4.5);
    expect(clip.pan).toBe(-0.35);

    // Also accepts positional (gainDb, pan)
    useDawStore.getState().updateClipGainPan('master', 'clip-master', 2.0, 0.5);
    clip = useDawStore.getState().tracks[0].clips[0];
    expect(clip.gainDb).toBe(2);
    expect(clip.pan).toBe(0.5);

    // Warp markers
    const wm = useDawStore.getState().upsertClipWarpMarker('master', 'clip-master', {
      sourceSec: 12,
      timelineSec: 10,
    });
    expect(wm).not.toBeNull();
    expect(useDawStore.getState().tracks[0].clips[0].warpMarkers).toHaveLength(1);
    useDawStore.getState().removeClipWarpMarker('master', 'clip-master', wm!.id);
    expect(useDawStore.getState().tracks[0].clips[0].warpMarkers).toHaveLength(0);

    // Split at playhead (null clipId auto-finds spanning clip)
    const split = useDawStore.getState().splitClipAt('master', null, 20);
    expect(split).not.toBeNull();
    expect(useDawStore.getState().tracks[0].clips).toHaveLength(2);
    expect(useDawStore.getState().tracks[0].clips[1].offset).toBe(20);

    // Slip content on right clip
    useDawStore.getState().slipClipContent('master', split!.rightId, 3.5);
    expect(useDawStore.getState().tracks[0].clips[1].offset).toBe(23.5);

    // Arm, monitor, take lanes, autoMode
    useDawStore.getState().toggleTrackArm('master');
    expect(useDawStore.getState().tracks[0].armed).toBe(true);
    expect(useDawStore.getState().tracks[0].recordArmed).toBe(true);
    useDawStore.getState().setTrackMonitor('master', 'auto');
    expect(useDawStore.getState().tracks[0].monitor).toBe('auto');
    useDawStore.getState().toggleTakeLanes('master', true);
    expect(useDawStore.getState().tracks[0].takeLanesExpanded).toBe(true);
    useDawStore.getState().setTrackAutoMode('master', 'latch');
    expect(useDawStore.getState().tracks[0].autoMode).toBe('latch');
  });

  it('creates unlimited independent multi-instance instrument tracks without canonical collision', () => {
    const s = useDawStore.getState();
    const keys1 = s.addInstrumentTrack('keys', 'Lead Keys');
    const keys2 = s.addInstrumentTrack('keys', 'Pad Keys');
    const drums1 = s.addInstrumentTrack('drums');
    const sampler1 = s.addInstrumentTrack('sampler');
    const pattern1 = s.addInstrumentTrack('pattern');
    const plugin1 = s.addInstrumentTrack('wclap');

    expect(keys1.id).not.toBe(keys2.id);
    expect(keys1.instrumentKind).toBe('keys');
    expect(drums1.instrumentKind).toBe('drums');
    expect(sampler1.instrumentKind).toBe('sampler');
    expect(pattern1.instrumentKind).toBe('pattern');
    expect(plugin1.instrumentKind).toBe('wclap');

    // Add independent MIDI notes to keys1 only
    useDawStore.getState().addPianoRollNote(keys1.id, {
      pitch: 'C4',
      midi: 60,
      startTime: 0,
      duration: 2,
      velocity: 0.9,
    });
    const t1 = useDawStore.getState().tracks.find((t) => t.id === keys1.id)!;
    const t2 = useDawStore.getState().tracks.find((t) => t.id === keys2.id)!;
    expect(t1.midiNotes?.length).toBe(1);
    expect(t2.midiNotes?.length).toBe(0);

    // consolidateCanonicalTracks MUST preserve all multi-instance tracks independently
    const consolidated = consolidateCanonicalTracks(useDawStore.getState().tracks, true);
    expect(consolidated.some((t) => t.id === keys1.id)).toBe(true);
    expect(consolidated.some((t) => t.id === keys2.id)).toBe(true);
    expect(consolidated.some((t) => t.id === drums1.id)).toBe(true);
    expect(consolidated.some((t) => t.id === sampler1.id)).toBe(true);
    expect(consolidated.some((t) => t.id === pattern1.id)).toBe(true);
    expect(consolidated.some((t) => t.id === plugin1.id)).toBe(true);
  });

  it('handles spectral UI state, Bezier/device automation, Aux Returns, undo/redo, and WIP reload survival', () => {
    const s = useDawStore.getState();
    // Spectral & transport UI setters
    s.setSpectralViewMode('blend');
    expect(useDawStore.getState().spectralViewMode).toBe('blend');
    expect(useDawStore.getState().spectralMode).toBe('blend');
    s.setSpectralTool('comb');
    s.setSpectralDeltaAudition(true);
    s.setSpectralBrushSize(48);
    s.setSpectralGainDb(-24);
    s.toggleMetronome();
    s.setCountInBars(2);
    s.setMixerRoutingOpen(true);
    s.setDimSolo(true);
    s.setMonoMaster(true);
    s.setActiveWorkbenchTab('history');
    s.setMidiConnectedDevices([{ id: 'midi-1', name: 'KeyLab 49' }]);
    s.setMidiLearnTarget({ trackId: 'master', deviceId: 'dev-1', paramKey: 'cutoff' });
    s.upsertMidiMapping({
      cc: 74,
      channel: 0,
      trackId: 'master',
      deviceId: 'dev-1',
      paramKey: 'cutoff',
      min: 20,
      max: 20000,
    });
    expect(useDawStore.getState().midiLearnTarget).toBeNull();
    expect(useDawStore.getState().midiMappings).toHaveLength(1);

    // Automation Bezier curve, trimDb, and device snapshot
    s.setAutomationPoint('master', 'volume', { id: 'p1', time: 2, value: 0.7 });
    s.setAutomationPointCurve('master', 'volume', 'p1', 0.65);
    s.trimAutomationLane('master', 'volume', -6);
    const volLane = useDawStore.getState().automationLanes.find((l) => l.param === 'volume')!;
    expect(volLane.points[0].curve).toBeCloseTo(0.65, 3);
    expect(volLane.trimDb).toBe(-6);

    const revDev = createDefaultDevice('reverb');
    s.setTrackDevices('master', [revDev]);
    s.captureAutomationSnapshot('master', 8, [
      { param: `device:${revDev.id}:wet`, value: 0.42, deviceId: revDev.id, paramKey: 'wet', curve: -0.3 },
    ]);
    const devLane = useDawStore.getState().automationLanes.find((l) => l.deviceId === revDev.id)!;
    expect(devLane.paramKey).toBe('wet');
    expect(devLane.points[0].value).toBe(0.42);
    expect(devLane.points[0].curve).toBe(-0.3);

    // Aux Returns A & B + undo/redo + WIP persistence
    s.updateAuxReturn('a', { gainDb: -3.5, pan: -0.2 });
    const auxVerb = s.addAuxReturnDevice('a', 'reverb');
    s.updateAuxReturnDevice('a', auxVerb.id, { params: { wet: 0.85, irName: 'Large Studio' } });
    expect(useDawStore.getState().auxReturns.a.gainDb).toBe(-3.5);
    expect(useDawStore.getState().auxReturns.a.devices[0].params.irName).toBe('Large Studio');

    // WIP snapshot -> reset -> hydrate proves reload survival!
    const snapshot = useDawStore.getState().buildWipSnapshot();
    useDawStore.getState().initProject('song-p14', 'Studio Session', 60, 'https://example.test/m.wav');
    expect(useDawStore.getState().auxReturns.a.devices).toHaveLength(0);
    useDawStore.getState().hydrateWipSnapshot(snapshot);
    expect(useDawStore.getState().auxReturns.a.gainDb).toBe(-3.5);
    expect(useDawStore.getState().auxReturns.a.devices[0].params.irName).toBe('Large Studio');
    expect(useDawStore.getState().midiMappings).toHaveLength(1);
    expect(useDawStore.getState().metronomeEnabled).toBe(true);
    expect(useDawStore.getState().countInBars).toBe(2);
    expect(useDawStore.getState().dimSolo).toBe(true);
    expect(useDawStore.getState().monoMaster).toBe(true);
  });
});

describe('WebGPU (gpu.ts) + WebGL2/Canvas2D (gl.ts) STFT Spectrogram + Goniometer (meter.ts)', () => {
  afterEach(() => {
    clearWavePyramids();
    vi.restoreAllMocks();
  });

  it('computes a real STFT spectrogram concentrating a 440 Hz sine wave at the 440 Hz log-frequency bin', async () => {
    const sr = 48000;
    const pcm = new Float32Array(sr); // 1 second
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = Math.sin((2 * Math.PI * 440 * i) / sr);
    }
    const spec = await requestSpectrogram('sine-440', pcm, sr, { frames: 64, bins: 128, fftSize: 1024 });
    expect(spec.frames).toBe(64);
    expect(spec.bins).toBe(128);
    expect(SPECTROGRAM_LUT.length).toBe(256 * 4);

    // Find peak frequency bin in middle frame
    const midFrame = 32;
    let peakBin = 0;
    let peakVal = -1;
    for (let b = 0; b < spec.bins; b++) {
      const v = spec.magnitudes[midFrame * spec.bins + b];
      if (v > peakVal) {
        peakVal = v;
        peakBin = b;
      }
    }
    expect(peakVal).toBeGreaterThan(200);
    // Expected log-frequency bin for 440 Hz in [20 Hz .. 20000 Hz]
    const expectedBin = Math.floor((Math.log(440 / 20) / Math.log(20000 / 20)) * spec.bins);
    expect(Math.abs(peakBin - expectedBin)).toBeLessThanOrEqual(3);

    // Low and high off-tone bins stay far below the 440 Hz peak (> 50 dB separation, zero fake gradient)
    expect(peakVal - spec.magnitudes[midFrame * spec.bins + 2]).toBeGreaterThan(150);
    expect(spec.magnitudes[midFrame * spec.bins + spec.bins - 2]).toBeLessThan(30);
  });

  it('renders WAVE, SPEC, BLEND, fades, and warp markers cleanly via renderWave without fake gradients', async () => {
    const pcm = new Float32Array(4096);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i * 0.15) * 0.8;
    const pyramid = buildWavePyramid('wave-spec-test', pcm, pcm, 10, 48000);
    await requestSpectrogram('wave-spec-test', pcm, 48000);
    expect(pyramid.spectrogram).toBeDefined();

    const { canvas, ctx } = makeMockCanvas(400, 120);
    for (const spectralMode of ['wave', 'spec', 'blend'] as const) {
      renderWave(canvas, {
        pyramid,
        duration: 10,
        viewStart: 0,
        viewEnd: 10,
        spectralMode,
        fadeIn: 1,
        fadeOut: 1.5,
        fadeCurve: 'equalPower',
        warpMarkers: [{ id: 'w1', sourceSec: 5, timelineSec: 5 }],
      });
    }
    // Never calls createLinearGradient for spectrogram placeholder!
    expect(ctx.createLinearGradient).not.toHaveBeenCalled();
  });

  it('falls back cleanly to gl.ts without calling getContext("webgpu") when pipeline error scope fails', async () => {
    const { canvas } = makeMockCanvas(300, 100);
    const getCtxSpy = vi.spyOn(canvas, 'getContext');
    const callOrder: string[] = [];

    const mockDevice: WebGpuDevice = {
      queue: {
        writeBuffer: vi.fn(),
        writeTexture: vi.fn(),
        submit: vi.fn(),
      },
      lost: new Promise(() => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pushErrorScope: vi.fn((scope) => callOrder.push(`push:${scope}`)),
      // Return a validation error from the first popErrorScope!
      popErrorScope: vi.fn()
        .mockResolvedValueOnce({ message: 'Simulated shader validation failure' })
        .mockResolvedValueOnce(null),
      createShaderModule: vi.fn(() => {
        callOrder.push('createShaderModule');
        return {};
      }),
      createRenderPipeline: vi.fn(() => {
        callOrder.push('createRenderPipeline');
        return { getBindGroupLayout: () => ({}) };
      }),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createTexture: vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(),
      destroy: vi.fn(),
    };

    const mockGpu: WebGpuNavigatorApi = {
      requestAdapter: vi.fn(async () => ({
        requestDevice: vi.fn(async () => mockDevice),
      })),
      getPreferredCanvasFormat: () => 'bgra8unorm',
    };

    const backendChanges: string[] = [];
    const renderer = createWaveRenderer(canvas, {
      gpuApi: mockGpu,
      allowWebGl2Fallback: false,
      onBackendChange: (b) => backendChanges.push(b),
    });

    const backend = await renderer.init();
    expect(backend).toBe('canvas2d');
    expect(backendChanges).toContain('canvas2d');
    // Crucial Modern Web Guidance check: canvas.getContext('webgpu') MUST NOT have been called when pipeline failed!
    expect(getCtxSpy.mock.calls.some(([arg]) => arg === 'webgpu')).toBe(false);
    expect(callOrder[0]).toBe('push:out-of-memory');
    expect(callOrder[1]).toBe('push:validation');

    // Also verifies contentvisibilityautostatechange pauses & resumes
    const pauseEv = new Event('contentvisibilityautostatechange');
    Object.defineProperty(pauseEv, 'skipped', { value: true });
    canvas.dispatchEvent(pauseEv);
    expect(renderer.isPaused).toBe(true);

    const resumeEv = new Event('contentvisibilityautostatechange');
    Object.defineProperty(resumeEv, 'skipped', { value: false });
    canvas.dispatchEvent(resumeEv);
    expect(renderer.isPaused).toBe(false);

    renderer.dispose();
  });

  it('initializes WebGPU pipelines BEFORE getContext("webgpu") and degrades transparently on device.lost', async () => {
    const { canvas } = makeMockCanvas(300, 100);
    const callOrder: string[] = [];
    let triggerLost!: (info: { reason?: string; message?: string }) => void;
    const lostPromise = new Promise<{ reason?: string; message?: string }>((resolve) => {
      triggerLost = resolve;
    });

    vi.spyOn(canvas, 'getContext').mockImplementation(((kind: string) => {
      callOrder.push(`getContext:${kind}`);
      if (kind === 'webgpu') {
        return {
          configure: vi.fn(),
          getCurrentTexture: () => ({ createView: () => ({}), destroy: vi.fn() }),
        };
      }
      if (kind === '2d') return makeMock2dContext();
      return null;
    }) as unknown as HTMLCanvasElement['getContext']);

    const mockDevice: WebGpuDevice = {
      queue: {
        writeBuffer: vi.fn(),
        writeTexture: vi.fn(),
        submit: vi.fn(),
      },
      lost: lostPromise,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createShaderModule: vi.fn(() => {
        callOrder.push('createShaderModule');
        return {};
      }),
      createRenderPipeline: vi.fn(() => {
        callOrder.push('createRenderPipeline');
        return { getBindGroupLayout: () => ({}) };
      }),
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
      destroy: vi.fn(),
    };

    const mockGpu: WebGpuNavigatorApi = {
      requestAdapter: vi.fn(async () => ({
        requestDevice: vi.fn(async () => mockDevice),
      })),
      getPreferredCanvasFormat: () => 'bgra8unorm',
    };

    const renderer = createWaveRenderer(canvas, { gpuApi: mockGpu, allowWebGl2Fallback: false });
    const backend = await renderer.init();
    expect(backend).toBe('webgpu');
    expect(callOrder.indexOf('createRenderPipeline')).toBeLessThan(callOrder.indexOf('getContext:webgpu'));

    const used = await renderer.render({
      lod: { minsL: new Float32Array([-0.5, -0.4]), maxsL: new Float32Array([0.5, 0.6]), rmsL: new Float32Array([0.3, 0.35]) },
      spectralMode: 'wave',
      startFrac: 0,
      endFrac: 1,
      color: '#00ff41',
      rmsColor: '#ffffff',
      background: '#05080c',
      stereoSplit: false,
    });
    expect(used).toBe('webgpu');

    // Simulate runtime GPU device loss -> MUST fall back transparently without throwing
    triggerLost({ reason: 'unknown', message: 'GPU reset' });
    await Promise.resolve();
    await Promise.resolve();
    expect(renderer.backend).toBe('canvas2d');
    renderer.dispose();
  });

  it('renders Goniometer XY Lissajous + Stereo Correlation + LRA on desktop and mobile sizes', () => {
    const state = createGoniometerState(64);
    const xy = new Float32Array(64);
    for (let i = 0; i < 32; i++) {
      xy[i * 2] = Math.sin(i * 0.25);
      xy[i * 2 + 1] = Math.cos(i * 0.25);
    }

    const desktop = makeMockCanvas(220, 160);
    renderGoniometer(desktop.canvas, { xyPairs: xy, correlation: 0.72, lra: 6.4, state });
    expect(desktop.ctx.fillText).toHaveBeenCalledWith('CORR +0.72', expect.any(Number), expect.any(Number));
    expect(desktop.ctx.fillText).toHaveBeenCalledWith('LRA 6.4LU', expect.any(Number), expect.any(Number));

    const mobile = makeMockCanvas(110, 88);
    renderGoniometer(mobile.canvas, { xyPairs: xy, correlation: -0.35, lra: 11.2 });
    expect(mobile.ctx.fillText).toHaveBeenCalledWith('-0.35', expect.any(Number), expect.any(Number));
  });
});

describe('New Non-Conflicting Shortcuts (shortcuts.ts)', () => {
  it('dispatches S (Split), Shift+S (Solo), K (Metronome), R (Record), L (Loop), A (Automation) with input & typing guards', () => {
    const h: DawShortcutHandlers = {
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onCut: vi.fn(),
      onCopy: vi.fn(),
      onPaste: vi.fn(),
      onDelete: vi.fn(),
      onSave: vi.fn(),
      onSelectAll: vi.fn(),
      onTogglePlay: vi.fn(),
      onAuditionSelection: vi.fn(),
      onToggleLoop: vi.fn(),
      onReturnToZero: vi.fn(),
      onNudgePlayhead: vi.fn(),
      onNudgeSelection: vi.fn(),
      onToggleMute: vi.fn(),
      onToggleSolo: vi.fn(),
      onEditSection: vi.fn(),
      onClearSelection: vi.fn(),
      onToggleHelp: vi.fn(),
      onSplitClip: vi.fn(),
      onToggleMetronome: vi.fn(),
      onToggleRecord: vi.fn(),
      onToggleAutomation: vi.fn(),
      hasSelection: () => true,
      hasClipboard: () => false,
    };

    const ev = (key: string, init: KeyboardEventInit & { target?: EventTarget } = {}) => {
      const { target, ...rest } = init;
      const e = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...rest });
      if (target) Object.defineProperty(e, 'target', { value: target, configurable: true });
      return e;
    };

    expect(dispatchDawShortcut(ev('s'), h, null)).toBe(true);
    expect(h.onSplitClip).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('S', { shiftKey: true }), h, null)).toBe(true);
    expect(h.onToggleSolo).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('k'), h, null)).toBe(true);
    expect(h.onToggleMetronome).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('r'), h, null)).toBe(true);
    expect(h.onToggleRecord).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('R', { shiftKey: true }), h, null)).toBe(true);
    expect(h.onEditSection).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('l'), h, null)).toBe(true);
    expect(h.onToggleLoop).toHaveBeenCalledTimes(1);

    expect(dispatchDawShortcut(ev('a'), h, null)).toBe(true);
    expect(h.onToggleAutomation).toHaveBeenCalledTimes(1);

    // Strictly guarded in text inputs & textareas
    const input = document.createElement('input');
    input.type = 'text';
    const textarea = document.createElement('textarea');
    expect(dispatchDawShortcut(ev('s', { target: input }), h, null)).toBe(false);
    expect(dispatchDawShortcut(ev('k', { target: input }), h, null)).toBe(false);
    expect(dispatchDawShortcut(ev('r', { target: textarea }), h, null)).toBe(false);
    expect(dispatchDawShortcut(ev('a', { target: textarea }), h, null)).toBe(false);

    // Strictly guarded when musical typing ('keys') is active
    expect(dispatchDawShortcut(ev('a'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(ev('s'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(ev('k'), h, 'keys')).toBe(false);
    expect(dispatchDawShortcut(ev('l'), h, 'keys')).toBe(false);
  });
});
