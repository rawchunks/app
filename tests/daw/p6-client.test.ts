// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EQ8_BAND_SPECS,
  LTAS_31_CENTERS_HZ,
  MATCH_PARAM_BOUNDS,
  analyzeReferenceMetrics,
  computeAnalyticalSeed,
  matchResultToDevices,
  runReferenceMatch,
} from '@/lib/daw/match';
import { handleBounceRequest } from '@/lib/daw/worker/bounce';
import * as neuralMod from '@/lib/daw/neural';
import * as mirMod from '@/lib/daw/worker/mir';
import {
  MIR_MODEL_URLS,
  MODEL_CDN,
  MUSCRIPTOR_SAMPLE_RATE,
  MUSCRIPTOR_SHA256,
  handleMirRequest,
} from '@/lib/daw/worker/mir';
import {
  Assistant,
  STOCK_DEVICES,
  buildAssistantPayload,
  computeNextStateForOps,
  filterAssistantDevices,
  liveActionsToStagedOps,
  matchResultToStagedPlan,
  requestAssistantAudit,
  sanitizeOperationForApi,
  summarizeLiveMasking,
  type StagedOp,
} from '@/components/daw/deck/assistant';
import { getMasterEqDevice, getMasterLimiterDevice } from '@/components/daw/toolbox/chain';
import {
  PHASE6_SEPARATOR_STEMS,
  buildIsolatePayload,
  buildPhase6GenerativeFields,
  encodeMidiGuideTrack,
  extractMidiOnsetsFromResult,
  fetchProvenanceDisclosure,
  hasSufficientCreditsForJob,
  midiOnsetsToPianoRollNotes,
  midiOnsetsToSequencerVoices,
  mountBatchTakesIntoLanes,
  requestIamfExport,
  syncDrumMidiTrackFromOnsets,
} from '@/components/daw/editor/jobs';
import { resolveEditCredits } from '@/lib/daw/pricing';
import { SessionContext, type SessionContextValue } from '@/contexts/session';
import { dawEngine } from '@/lib/daw/engine';
import { ERB_BANDS, ERB_TRACK_STRIDE, dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import { DEFAULT_BUS, DEFAULT_FX, type DAWTrack, type Take } from '@/lib/daw/types';

const nodeRequire = createRequire(import.meta.url);
const ENGINE_WASM_PATH = nodeRequire.resolve('@rawchunks/dsp/engine.wasm');
const ENGINE_WASM_BYTES = fs.readFileSync(ENGINE_WASM_PATH);

const ortMockState = vi.hoisted(() => ({
  createdInputTensors: 0,
  disposedInputTensors: 0,
  createSession: null as ((bytes: Uint8Array, opts?: unknown) => Promise<unknown>) | null,
}));

vi.mock('onnxruntime-web', () => {
  class MockOrtTensor {
    type: string;
    data: Float32Array;
    dims: number[];
    constructor(type: string, data: Float32Array, dims: number[]) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      ortMockState.createdInputTensors += 1;
    }
    dispose() {
      ortMockState.disposedInputTensors += 1;
    }
  }
  return {
    env: { wasm: { numThreads: 1, simd: true } },
    Tensor: MockOrtTensor,
    InferenceSession: {
      create: (bytes: Uint8Array, opts?: unknown) => {
        if (!ortMockState.createSession) {
          throw new Error('Mock InferenceSession.create not configured');
        }
        return ortMockState.createSession(bytes, opts);
      },
    },
  };
});

vi.mock('@/lib/gate', () => ({
  openGate: vi.fn(async () => true),
}));

function makeComplexMix(
  frames: number,
  sr: number,
  opts: {
    lowAmp: number;
    midAmp: number;
    highAmp: number;
    width: number;
    gain: number;
  },
): { left: Float32Array; right: Float32Array } {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    // Multi-tone broadband musical proxy spanning bass, mids, presence, and air
    const low = opts.lowAmp * (Math.sin(2 * Math.PI * 80 * t) + 0.6 * Math.sin(2 * Math.PI * 160 * t));
    const mid = opts.midAmp * (Math.sin(2 * Math.PI * 600 * t) + 0.7 * Math.sin(2 * Math.PI * 1500 * t));
    const high = opts.highAmp * (Math.sin(2 * Math.PI * 4500 * t) + 0.5 * Math.sin(2 * Math.PI * 11000 * t));
    const side = opts.width * 0.35 * (Math.sin(2 * Math.PI * 950 * t + 1.1) + Math.sin(2 * Math.PI * 3800 * t + 0.7));
    const mono = (low + mid + high) * 0.25;
    left[i] = Math.max(-0.99, Math.min(0.99, (mono + side) * opts.gain));
    right[i] = Math.max(-0.99, Math.min(0.99, (mono - side) * opts.gain));
  }
  return { left, right };
}

function makeTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name: id,
    type: 'stem',
    color: '#00ff41',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    mixer: { volume: 1, pan: 0, muted: false, solo: false },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: { ...DEFAULT_BUS },
    clips: [],
    ...overrides,
  };
}

function makeSessionWrapper(overrides: Partial<SessionContextValue> = {}): React.FC<{ children: React.ReactNode }> {
  const value = {
    session: { address: '0x1111111111111111111111111111111111111111', active: true } as any,
    activeSource: 'promo',
    setActiveSource: vi.fn(),
    hasBudget: true,
    hasStreamBudget: true,
    isCreating: false,
    error: null,
    createSession: vi.fn(),
    refreshSession: vi.fn(async () => {}),
    clearSession: vi.fn(),
    endSession: vi.fn(async () => {}),
    credits: {
      availableAtomics: '1000000',
      allocatedAtomics: '0',
      reservedAtomics: '0',
      spentAtomics: '0',
      suspendedAtomics: '0',
      packs: [],
      environment: 'sandbox',
    },
    creditsLoading: false,
    creditsError: null,
    creditsEnabled: true,
    creditOwner: '0x1111111111111111111111111111111111111111',
    refreshCredits: vi.fn(async () => {}),
    claimPromoCredits: vi.fn(async () => {}),
    completeCreditPurchase: vi.fn(),
    ...overrides,
  } as SessionContextValue;

  return ({ children }) => React.createElement(SessionContext.Provider, { value }, children);
}

describe('Phase 6 Client — Deliverable 1: $0 Reference-to-DSP-Chain Matcher & Bounce Worker', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('analyzes 31-band LTAS, BS.1770-4 LUFS, crest factor, and M/S stereo width accurately', () => {
    const sr = 48000;
    const frames = Math.round(sr * 1.2);
    const monoMix = makeComplexMix(frames, sr, { lowAmp: 1.0, midAmp: 0.8, highAmp: 0.5, width: 0, gain: 0.45 });
    const wideMix = makeComplexMix(frames, sr, { lowAmp: 0.9, midAmp: 0.9, highAmp: 1.0, width: 0.9, gain: 0.85 });

    const mMono = analyzeReferenceMetrics(monoMix.left, monoMix.right, sr);
    const mWide = analyzeReferenceMetrics(wideMix.left, wideMix.right, sr);

    expect(LTAS_31_CENTERS_HZ).toHaveLength(31);
    expect(mMono.ltas31Db).toHaveLength(31);
    expect(mMono.msWidth).toBeCloseTo(0, 2);
    expect(mMono.correlation).toBeGreaterThan(0.99);
    expect(mWide.msWidth).toBeGreaterThan(0.2);
    expect(mWide.lufsI).toBeGreaterThan(mMono.lufsI + 2);
    expect(mWide.crestDb).toBeGreaterThanOrEqual(1);
    expect(mWide.crestDb).toBeLessThanOrEqual(30);

    const seed = computeAnalyticalSeed(mMono, mWide);
    expect(seed.eqBands).toHaveLength(8);
    expect(seed.limiter.gainDb).toBeGreaterThan(0);
  });

  it('runs bounded 25–40 evaluation optimization in pure-DSP mode and returns studio-bounded editable stock knobs', async () => {
    const sr = 48000;
    const frames = Math.round(sr * 1.0);
    const userMix = makeComplexMix(frames, sr, { lowAmp: 1.2, midAmp: 0.5, highAmp: 0.15, width: 0.15, gain: 0.25 });
    const refMix = makeComplexMix(frames, sr, { lowAmp: 0.7, midAmp: 0.9, highAmp: 0.85, width: 0.75, gain: 0.7 });

    const res = await runReferenceMatch({
      userLeft: userMix.left,
      userRight: userMix.right,
      refLeft: refMix.left,
      refRight: refMix.right,
      sampleRate: sr,
      options: { maxEvaluations: 30, analysisWindowSec: 1.0 },
    });

    expect(res.backend).toBe('dsp');
    expect(res.iterations).toBeGreaterThanOrEqual(25);
    expect(res.iterations).toBeLessThanOrEqual(40);
    expect(res.afterLoss).toBeLessThan(res.beforeLoss);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(1);
    expect(res.eqBands).toHaveLength(EQ8_BAND_SPECS.length);

    // Every stock knob strictly respects safe studio bounds
    for (const band of res.eqBands) {
      expect(band.gainDb).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.eqGainDb.min);
      expect(band.gainDb).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.eqGainDb.max);
      expect(band.q).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.eqQ.min);
      expect(band.q).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.eqQ.max);
    }
    expect(res.comp.thresholdDb).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.compThresholdDb.min);
    expect(res.comp.thresholdDb).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.compThresholdDb.max);
    expect(res.comp.ratio).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.compRatio.min);
    expect(res.comp.ratio).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.compRatio.max);
    expect(res.saturator.drive).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.satDrive.min);
    expect(res.saturator.drive).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.satDrive.max);
    expect(res.limiter.ceilingDb).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.limCeilingDb.min);
    expect(res.limiter.ceilingDb).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.limCeilingDb.max);
    expect(res.limiter.gainDb).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.limGainDb.min);
    expect(res.limiter.gainDb).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.limGainDb.max);
    expect(res.stereoWidth).toBeGreaterThanOrEqual(MATCH_PARAM_BOUNDS.stereoWidth.min);
    expect(res.stereoWidth).toBeLessThanOrEqual(MATCH_PARAM_BOUNDS.stereoWidth.max);

    // Converts cleanly to 4 editable stock devices (`eq`, `comp`, `saturator`, `limiter`)
    const devices = matchResultToDevices(res);
    expect(devices.map((d) => d.kind)).toEqual(['eq', 'comp', 'saturator', 'limiter']);
    expect(devices[3].params.ceilingDb).toBe(res.limiter.ceilingDb);
  });

  it('executes off-thread matchReference against real engine.wasm offline bounce inside worker/bounce.ts', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        ENGINE_WASM_BYTES.buffer.slice(
          ENGINE_WASM_BYTES.byteOffset,
          ENGINE_WASM_BYTES.byteOffset + ENGINE_WASM_BYTES.byteLength,
        ),
    })) as unknown as typeof fetch;

    const sr = 48000;
    const frames = Math.round(sr * 0.6);
    const userMix = makeComplexMix(frames, sr, { lowAmp: 1.0, midAmp: 0.6, highAmp: 0.25, width: 0.2, gain: 0.3 });
    const refMix = makeComplexMix(frames, sr, { lowAmp: 0.8, midAmp: 0.9, highAmp: 0.8, width: 0.6, gain: 0.65 });

    const { response } = await handleBounceRequest({
      id: 42,
      kind: 'matchReference',
      userLeft: userMix.left,
      userRight: userMix.right,
      refLeft: refMix.left,
      refRight: refMix.right,
      sampleRate: sr,
      options: { maxEvaluations: 25, analysisWindowSec: 0.6 },
    });

    expect(response.ok).toBe(true);
    if (response.ok && response.kind === 'matchReference') {
      expect(response.result.backend).toBe('wasm');
      expect(response.result.iterations).toBeGreaterThanOrEqual(25);
      expect(response.result.iterations).toBeLessThanOrEqual(40);
      expect(response.result.afterLoss).toBeLessThan(response.result.beforeLoss);
      expect(response.result.eqBands).toHaveLength(8);
    }
  });
});

describe('Phase 6 Client — Deliverable 2: R2 WebGPU/WebNN MIR, Full-Track Windowing & Zero Tensor Leaks', () => {
  const origFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = origFetch;
    await handleMirRequest({ id: 999, kind: 'disposeAll' });
    vi.restoreAllMocks();
  });

  it('routes MuScriptor through live MIT muscriptor-webgpu-int8.onnx and purges fake SAE/dead MIR functions', () => {
    expect(MODEL_CDN).toBe('https://cdn.rawchunks.space/models');
    const allUrls = Object.values(MIR_MODEL_URLS).flat();
    expect(allUrls).toEqual([`${MODEL_CDN}/muscriptor-webgpu-int8.onnx`]);
    for (const url of allUrls) {
      expect(url.startsWith(MODEL_CDN)).toBe(true);
    }
    expect(MUSCRIPTOR_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect('steerMixConcept' in neuralMod).toBe(false);
    expect('CONCEPT_DSP_BOUNDS' in neuralMod).toBe(false);
    expect('detectKeyOnnx' in neuralMod).toBe(false);
    expect('detectBeatsOnnx' in neuralMod).toBe(false);
    expect('trackVocalPitchOnnx' in neuralMod).toBe(false);
    expect('analyzeMixConceptsOnnx' in neuralMod).toBe(false);
    expect('projectClapEmbeddingToConcepts' in mirMod).toBe(false);
    expect(typeof neuralMod.transcribePolyphonicOnnx).toBe('function');
  });

  it('includes webnn in ONNX Runtime executionProviders when WebNN is present', async () => {
    const requestedProviders: unknown[] = [];
    const expectedDigest = Uint8Array.from(
      MUSCRIPTOR_SHA256.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)),
    );
    const subtleDigestSpy = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockResolvedValue(expectedDigest.buffer);

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/octet-stream' }),
      clone: () => ({ arrayBuffer: async () => new Uint8Array(32_000).buffer }),
      arrayBuffer: async () => new Uint8Array(32_000).buffer,
    })) as unknown as typeof fetch;

    const fakeSession = {
      inputNames: ['log_mel', 'instrument_id'],
      outputNames: ['onset_logits', 'frame_logits', 'offset_logits', 'velocity_pred'],
      run: vi.fn(async (feeds: Record<string, { dims: number[] }>) => {
        const frames = feeds.log_mel?.dims?.[1] ?? 50;
        const len = frames * 88;
        const makeOut = () => ({ dims: [1, frames, 88], type: 'float32', data: new Float32Array(len), dispose: () => {} });
        return {
          onset_logits: makeOut(),
          frame_logits: makeOut(),
          offset_logits: makeOut(),
          velocity_pred: makeOut(),
        };
      }),
      release: vi.fn(async () => {}),
    };
    ortMockState.createSession = vi.fn(async (_bytes, opts) => {
      requestedProviders.push((opts as { executionProviders?: string[] })?.executionProviders);
      return fakeSession;
    });

    const hadMl = 'ml' in navigator;
    const prevMl = (navigator as Navigator & { ml?: unknown }).ml;
    Object.defineProperty(navigator, 'ml', { configurable: true, value: {} });
    try {
      const { response } = await handleMirRequest({
        id: 100,
        kind: 'runMuscriptor',
        mono24000: new Float32Array(MUSCRIPTOR_SAMPLE_RATE),
        bpm: 120,
      });
      expect(response.ok).toBe(true);
      if (response.ok && response.kind === 'runMuscriptor') {
        expect(response.provider).toBe('webnn');
      }
      expect(requestedProviders[0]).toEqual(['webnn']);
    } finally {
      subtleDigestSpy.mockRestore();
      if (hadMl) {
        Object.defineProperty(navigator, 'ml', { configurable: true, value: prevMl });
      } else {
        delete (navigator as unknown as Record<string, unknown>).ml;
      }
      ortMockState.createSession = null;
      await handleMirRequest({ id: 1001, kind: 'disposeAll' });
    }
  });

  it('processes full 45-second tracks in overlapping 500-frame MuScriptor OLA windows and disposes 100% of input/output tensors', async () => {
    ortMockState.createdInputTensors = 0;
    ortMockState.disposedInputTensors = 0;
    let createdOutputTensors = 0;
    let disposedOutputTensors = 0;
    const fetchedUrls: string[] = [];

    const expectedDigest = Uint8Array.from(
      MUSCRIPTOR_SHA256.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)),
    );
    const subtleDigestSpy = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockResolvedValue(expectedDigest.buffer);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/octet-stream' }),
        clone: () => ({ arrayBuffer: async () => new Uint8Array(32_000).buffer }),
        arrayBuffer: async () => new Uint8Array(32_000).buffer,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let windowCall = 0;
    const fakeSession = {
      inputNames: ['log_mel', 'instrument_id'],
      outputNames: ['onset_logits', 'frame_logits', 'offset_logits', 'velocity_pred'],
      run: vi.fn(async (feeds: Record<string, { dims: number[] }>) => {
        windowCall += 1;
        const framesPerWin = feeds.log_mel?.dims?.[1] ?? 500;
        const len = framesPerWin * 88;
        const onsetArr = new Float32Array(len).fill(-8);
        const frameArr = new Float32Array(len).fill(-8);
        const offsetArr = new Float32Array(len).fill(-8);
        const velArr = new Float32Array(len).fill(0.8);
        // Inject a note in the FINAL window (past 35 s) near the center of the OLA window to verify ZERO 12–16s duration cap!
        if (windowCall >= 8) {
          const pitchIdx = 60 - 21; // C4
          const startFrame = Math.min(Math.floor(framesPerWin * 0.5), Math.max(0, framesPerWin - 25));
          const endFrame = Math.min(framesPerWin - 1, startFrame + 18);
          onsetArr[startFrame * 88 + pitchIdx] = 6.0;
          for (let f = startFrame; f < endFrame; f++) frameArr[f * 88 + pitchIdx] = 5.0;
          offsetArr[endFrame * 88 + pitchIdx] = 5.0;
        }
        createdOutputTensors += 4;
        const wrap = (data: Float32Array) => ({
          dims: [1, framesPerWin, 88],
          type: 'float32',
          data,
          dispose: () => {
            disposedOutputTensors += 1;
          },
        });
        return {
          onset_logits: wrap(onsetArr),
          frame_logits: wrap(frameArr),
          offset_logits: wrap(offsetArr),
          velocity_pred: wrap(velArr),
        };
      }),
      release: vi.fn(async () => {}),
    };

    ortMockState.createSession = vi.fn(async () => fakeSession);

    try {
      // 45 seconds of 24000 Hz mono audio (~2255 frames -> 9 overlapping 500-frame OLA windows)
      const fullTrack = new Float32Array(45 * MUSCRIPTOR_SAMPLE_RATE);
      const { response } = await handleMirRequest({
        id: 101,
        kind: 'runMuscriptor',
        mono24000: fullTrack,
        bpm: 120,
      });

      expect(response.ok).toBe(true);
      if (response.ok && response.kind === 'runMuscriptor') {
        expect(response.windowsProcessed).toBeGreaterThanOrEqual(8);
        expect(response.notes.length).toBeGreaterThan(0);
        // Verify note past 35 seconds (steps > 280 @ 120 BPM) was NOT truncated by any 12–16s cap!
        const lateNote = response.notes.find((n) => n.startTime > 280);
        expect(lateNote).toBeDefined();
      }
      expect(fetchedUrls[0]).toBe(`${MODEL_CDN}/muscriptor-webgpu-int8.onnx`);
      // 2 input tensors per window (log_mel + instrument_id) and 4 output tensors per window
      expect(ortMockState.createdInputTensors).toBeGreaterThanOrEqual(16);
      expect(ortMockState.disposedInputTensors).toBe(ortMockState.createdInputTensors);
      expect(createdOutputTensors).toBe(ortMockState.createdInputTensors * 2);
      expect(disposedOutputTensors).toBe(createdOutputTensors);
    } finally {
      subtleDigestSpy.mockRestore();
      ortMockState.createSession = null;
      await handleMirRequest({ id: 102, kind: 'disposeAll' });
    }
  });
});

describe('Phase 6 Client — Deliverable 3: Hybrid Mix Copilot Stage 0/1/2 UI (Desktop & Mobile)', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    dawEngine.resetProject(false);
    useDawStore.setState({
      songId: 'song-copilot-1',
      songTitle: 'Midnight Neon',
      bpm: 124,
      keyScale: 'F# minor',
      timeSignature: [4, 4],
      duration: 60,
      matchTargetLufs: -14,
      automationLanes: [],
      tracks: [
        makeTrack('master', { name: 'Master', type: 'stem' }),
        makeTrack('vocals', {
          name: 'Vocals',
          stemType: 'vocals',
          devices: [
            { id: 'd-flt', kind: 'filter', name: 'Filter', enabled: true, params: { cutoff: 12000 } },
            { id: 'd-clp', kind: 'limiter', name: 'Punch+Clip', enabled: true, params: { clipKnee: 0.4, liftDb: 2.0 } },
            { id: 'd-wc', kind: 'wclap', name: 'External', enabled: true, params: {} },
          ],
        }),
        makeTrack('synth', { name: 'Synth', stemType: 'synth' }),
      ],
      selectedTrackId: 'vocals',
      selection: { start: 15, end: 30.5 },
      past: [],
      future: [],
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('supports stock devices (+filter, limiter), set_bus_routing, 32-band ERB telemetry, and priorTurns payload', () => {
    const filtered = filterAssistantDevices([
      { id: '1', kind: 'eq', name: 'EQ', enabled: true, params: {} },
      { id: '2', kind: 'filter', name: 'Filter', enabled: true, params: {} },
      { id: '3', kind: 'limiter', name: 'Punch+Clip', enabled: true, params: { clipKnee: 0.4, liftDb: 2.0 } },
      { id: '4', kind: 'wclap', name: 'Plugin', enabled: true, params: {} },
      { id: '5', kind: 'drums', name: 'Drums', enabled: true, params: {} },
    ]);
    expect(filtered.map((d) => d.kind)).toEqual(['eq', 'filter', 'limiter', 'wclap', 'drums']);

    // Inject live 32-band ERB masking telemetry into dspHost
    const vocNum = dspHost.getNumericTrackId('vocals');
    const synNum = dspHost.getNumericTrackId('synth');
    const erbFrame = new Float32Array(2 * ERB_TRACK_STRIDE).fill(-60);
    erbFrame[0] = vocNum;
    erbFrame[1 + 18] = -14; // ~2.8 kHz band
    erbFrame[ERB_TRACK_STRIDE] = synNum;
    erbFrame[ERB_TRACK_STRIDE + 1 + 18] = -15;
    dspHost.ingestErbTelemetry(2, ERB_TRACK_STRIDE, ERB_BANDS, erbFrame);

    // Ensure master live telemetry is populated
    (dspHost as unknown as { telemetry: { lufsIntegrated: number; truePeakMax: number } }).telemetry.lufsIntegrated = -15.2;
    (dspHost as unknown as { telemetry: { lufsIntegrated: number; truePeakMax: number } }).telemetry.truePeakMax = -1.4;

    const masking = summarizeLiveMasking(useDawStore.getState().tracks, dspHost.getAllTrackErbMasking());
    expect(masking).not.toBeNull();
    expect(masking?.label).toContain('VOC/SYN');

    const payload = buildAssistantPayload({
      branchId: 'mix-v2',
      priorTurns: [{ prompt: 'Tighten bass', appliedOps: [{ op: 'set_mixer', trackId: 'master', trimDb: 1 }] }],
    });
    expect(payload.branchId).toBe('mix-v2');
    expect(payload.priorTurns).toHaveLength(1);
    expect(payload.activeDevices.map((d) => d.device)).toEqual(['filter', 'limiter', 'wclap']);
    const vocTele = payload.meterSnapshot?.tracks?.find((t) => t.id === 'vocals');
    expect(vocTele?.erb32).toHaveLength(32);
    expect(vocTele?.bands).toHaveLength(8);

    // Compute state for +filter, +limiter, and set_bus_routing ops
    const ops: StagedOp[] = [
      {
        op: 'add_device',
        trackId: 'master',
        device: 'limiter',
        params: { clipKnee: 0.42, liftDb: 2.4, driveDb: 3.4, ceilingDb: -0.8 },
        label: 'Punch+Clip',
        summary: 'Lift +2.4 dB · Drive +3.4',
      },
      {
        op: 'add_device',
        trackId: 'synth',
        device: 'filter',
        params: { cutoff: 4200, resonance: 1.1, mode: 'lowpass' },
        label: 'Filter',
        summary: 'LPF 4.2 kHz',
      },
      {
        op: 'set_bus_routing',
        trackId: 'vocals',
        groupId: 'group1',
        sendA: 0.35,
        sendB: 0.15,
        sidechainSource: 'synth',
        label: 'Bus Routing',
        summary: 'GRP 1 · Send A 35%',
      },
    ];
    const next = computeNextStateForOps(ops, useDawStore.getState());
    const masterDevices = next.trackDevices.get('master') ?? [];
    const masterLim = getMasterLimiterDevice(masterDevices);
    expect(masterLim?.params?.liftDb).toBe(2.4);
    expect(masterLim?.params?.clipKnee).toBe(0.42);
    expect(STOCK_DEVICES.has('exciter')).toBe(true);
    expect(next.trackDevices.get('synth')?.some((d) => d.kind === 'filter')).toBe(true);
    expect(next.trackBuses.get('vocals')).toMatchObject({
      outBus: 'group1',
      sendA: 0.35,
      sendB: 0.15,
      sidechainSource: 'synth',
    });

    // set_master_eq & match_lufs target canonical master.devices via chain.ts (retired legacy masterEq)
    const masterChainNext = computeNextStateForOps(
      [
        {
          op: 'set_master_eq',
          linearPhase: true,
          bands: [{ index: 0, freqHz: 60, gainDb: 1.5, q: 0.8, type: 'lowshelf', enabled: true }],
          label: 'Master EQ',
          summary: '60 Hz +1.5 dB',
        },
        {
          op: 'match_lufs',
          targetLufs: -11,
          ceilingDbtp: -0.6,
          makeupGainDb: 1.2,
          label: 'Loudness Target',
          summary: '-11 LUFS · -0.6 dBTP',
        },
      ],
      useDawStore.getState(),
    );
    const updatedMasterDevs = masterChainNext.trackDevices.get('master') ?? [];
    expect(getMasterEqDevice(updatedMasterDevs)?.params?.b1Gain).toBe(1.5);
    expect(getMasterLimiterDevice(updatedMasterDevs)?.params?.ceilingDb).toBe(-0.6);

    // liveActionsToStagedOps maps Voice Companion actions cleanly into staged preview ops
    const liveOps = liveActionsToStagedOps([
      { type: 'set_track_state', trackId: 'vocals', volumeDb: 1.5, pan: -0.1 },
      { type: 'adjust_device_param', trackId: 'master', device: 'exciter', params: { drive: 0.35 } },
    ]);
    expect(liveOps).toHaveLength(2);
    expect(liveOps[0]).toMatchObject({ op: 'set_mixer', trackId: 'vocals', volumeDb: 1.5 });
    expect(liveOps[1]).toMatchObject({ op: 'set_device_param', trackId: 'master', device: 'exciter' });

    // matchResultToStagedPlan maps local $0 reference match into stock master ops
    const matchPlan = matchResultToStagedPlan(
      {
        eqBands: [{ id: 'sub', label: 'SUB', freq: 40, gainDb: 1.8, q: 0.71, type: 'lowshelf', enabled: true }],
        comp: { thresholdDb: -16, ratio: 2.5, attackMs: 12, releaseMs: 120, kneeDb: 4, makeupDb: 1.5, mix: 0.75 },
        saturator: { drive: 0.2, mix: 0.3, tone: 0.6, mode: 'tape' },
        limiter: { ceilingDb: -1.0, gainDb: 2.2, liftDb: 0.5, releaseMs: 90, clipKnee: 0.15 },
        stereoWidth: 1.12,
        abCompensationDb: -1.4,
        beforeMetrics: { ltas31Db: [], lufsI: -15.4, truePeakDbtp: -1.2, rmsDb: -17, crestDb: 11, msWidth: 1.0, correlation: 0.8 },
        afterMetrics: { ltas31Db: [], lufsI: -14.0, truePeakDbtp: -1.0, rmsDb: -15.5, crestDb: 10, msWidth: 1.12, correlation: 0.76 },
        beforeLoss: 2.4,
        afterLoss: 0.4,
        iterations: 18,
        elapsedMs: 120,
        backend: 'wasm',
      },
      'reference.wav',
    );
    expect(matchPlan.operations.map((o) => o.device || o.op)).toEqual([
      'eq',
      'comp',
      'saturator',
      'limiter',
      'set_mixer',
    ]);
    expect(matchPlan.loudnessMatch.compensationDb).toBe(-1.4);

    // Sanitized ops strip UI-only fields cleanly
    const clean = sanitizeOperationForApi({ ...ops[2], staged: true });
    expect(clean.op).toBe('set_bus_routing');
    expect('staged' in clean).toBe(false);
  });

  it('stages Stage-1 diffs, triggers non-blocking Stage-2 audit, supports A/B/Δ audition, cherry-picking, priorTurns, and mobile parity', async () => {
    const postedUrls: string[] = [];
    const turnBodies: Array<Record<string, unknown>> = [];
    const auditBodies: Array<Record<string, unknown>> = [];

    // Mock wav render for Stage-2 audit preview
    const fakeWav = new Uint8Array(64);
    fakeWav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    fakeWav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob([fakeWav], { type: 'audio/wav' }));
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === 'master'
          ? { ...t, clips: [{ id: 'c-mst', name: 'Master', url: '/m.wav', startTime: 0, offset: 0, duration: 60 }] }
          : t,
      ),
    }));

    const stagedPlan = {
      id: 'plan_stage1',
      title: 'VOCAL CLARITY',
      rationale: 'Vocal 2.8 kHz presence collides with Synth lead; Chorus dynamics 2.1 dB soft.',
      loudnessMatch: { targetLufs: -14, measuredLufs: -15.2, compensationDb: -1.2, deltaLufs: 0 },
      operations: [
        {
          op: 'add_device',
          trackId: 'vocals',
          device: 'clipper',
          params: { liftDb: 2.4, driveDb: 3.4, ceilingDb: -0.8, clipKnee: 0.42 },
          label: 'Punch+Clip',
          summary: 'Lift +2.4 dB · Drive +3.4',
          staged: true,
        },
        {
          op: 'set_bus_routing',
          trackId: 'synth',
          groupId: 'group2',
          sendA: 0.25,
          sidechainSource: 'vocals',
          label: 'Dyn Route',
          summary: 'GRP 2 · SC: VOC',
          staged: true,
        },
      ],
    };

    let auditCallCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      postedUrls.push(url);
      if (url.includes('/api/editor/prompts')) {
        return new Response(JSON.stringify({ prompts: ['Clear vocal masking'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/editor/assistant/audit')) {
        auditCallCount += 1;
        auditBodies.push(JSON.parse(String(init?.body || '{}')));
        const passed = auditCallCount === 1;
        return new Response(
          JSON.stringify({
            turnId: 'turn_abc123',
            passed,
            mixTranslationScore: passed ? 94 : 52,
            checks: {
              pumping: { detected: !passed, probability: passed ? 0.08 : 0.82, confidence: 0.9 },
              sibilance_harshness: { detected: false, probability: 0.12, confidence: 0.88 },
              phase_comb: { detected: false, probability: 0.05, confidence: 0.91 },
              headroom_clip: { detected: false, probability: 0.04, confidence: 0.94 },
            },
            refinementSuggested: passed ? null : 'Ease bus compression ratio to stop pumping.',
            latencyMs: 310,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/editor/assistant')) {
        const body = JSON.parse(String(init?.body || '{}'));
        turnBodies.push(body);
        const ndjson = [
          JSON.stringify({ type: 'status', step: 'Staging mix plan...' }),
          JSON.stringify({ type: 'plan', plan: stagedPlan }),
          JSON.stringify({ type: 'done', plan: stagedPlan, turnId: 'turn_abc123' }),
        ].join('\n') + '\n';
        return new Response(ndjson, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    // Test on MOBILE viewport (390×664) to verify full mobile parity & >= 44px touch targets!
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 664 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    window.dispatchEvent(new Event('resize'));
    try {

    const statuses: Array<{ previewSide: string | null }> = [];
    const Wrapper = makeSessionWrapper();
    render(
      React.createElement(
        Wrapper,
        null,
        React.createElement(Assistant, {
          branchId: 'mix-v2',
          onStatusChange: (st) => statuses.push({ previewSide: st.previewSide }),
        }),
      ),
    );

    // Mobile idle state MUST still show live telemetry card (full mobile parity!)
    expect(screen.getByTestId('assistant-telemetry')).toBeTruthy();

    // Submit Turn 1
    const input = screen.getByLabelText('Refine mix');
    fireEvent.change(input, { target: { value: 'Carve synth behind vocals and add punch' } });
    fireEvent.submit(input.closest('form')!);

    // Wait for Stage-1 staged plan + Stage-2 Acoustic Check Passed (94/100)
    await waitFor(() => {
      expect(screen.getByTestId('acoustic-check-badge').textContent).toContain('Acoustic Check Passed (94/100)');
    });

    // Rationale MUST be visible on mobile too!
    expect(screen.getByTestId('assistant-diagnosis').textContent).toContain('2.8 kHz');

    // Verify Stage-1 sent branchId and Stage-2 sent turnId + RIFF WAV preview
    expect(turnBodies[0].branchId).toBe('mix-v2');
    expect(auditBodies).toHaveLength(1);
    expect(auditBodies[0].turnId).toBe('turn_abc123');
    expect(typeof auditBodies[0].previewAudioB64).toBe('string');

    // Verify A · Orig | B · Diff | Δ · Null switcher uses semantic CSS classes (zero inline layout styles!)
    const btnA = screen.getByRole('button', { name: 'A · Orig' });
    const btnB = screen.getByRole('button', { name: 'B · Diff' });
    const btnDelta = screen.getByRole('button', { name: 'Δ · Null' });
    expect(btnA.classList.contains('asst-delta-toggle')).toBe(true);
    expect(btnB.classList.contains('asst-delta-toggle')).toBe(true);
    expect(btnDelta.classList.contains('asst-delta-toggle')).toBe(true);
    expect(btnA.getAttribute('style')).toBeNull();
    expect(btnDelta.getAttribute('style')).toBeNull();

    const mockDeltaBuf = {
      sampleRate: 48000,
      length: 4800,
      duration: 0.1,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(4800).fill(0.05),
    } as unknown as AudioBuffer;
    const phaseNullSpy = vi
      .spyOn(dawEngine, 'renderPhaseNullDelta')
      .mockResolvedValue({
        audioA: mockDeltaBuf,
        audioB: mockDeltaBuf,
        deltaNull: mockDeltaBuf,
        sampleRate: 48000,
        startSec: 0,
        endSec: 0.1,
        rmsDeltaDb: -18.4,
        peakDeltaDb: -12.1,
        lufsDelta: 0.8,
        nullCorrelation: 0.92,
        audibleDiffSegments: [{ startSec: 0, endSec: 0.1, rmsDb: -18.4 }],
      });
    const auditionBufSpy = vi.spyOn(dawEngine, 'auditionBuffer').mockResolvedValue();
    const stopAuditionSpy = vi.spyOn(dawEngine, 'stopAuditionBuffer').mockImplementation(() => {});

    fireEvent.click(btnDelta);
    expect(btnDelta.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => {
      expect(phaseNullSpy).toHaveBeenCalledTimes(1);
      expect(auditionBufSpy).toHaveBeenCalledWith(mockDeltaBuf, 48000);
    });

    fireEvent.click(btnA);
    expect(btnA.getAttribute('aria-pressed')).toBe('true');
    expect(stopAuditionSpy).toHaveBeenCalled();

    // Cherry-pick: uncheck first op -> Apply button drops from "Apply 2 Diffs" to "Apply 1 Diff"
    const applyBtn = screen.getByRole('button', { name: /Apply 2 Diffs/i });
    expect(applyBtn).toBeTruthy();
    const firstCheckbox = screen.getByLabelText('Include Punch+Clip');
    fireEvent.click(firstCheckbox);
    expect(screen.getByRole('button', { name: /Apply 1 Diff/i })).toBeTruthy();

    // Apply checked diff -> commits to store and saves to priorTurns
    fireEvent.click(screen.getByRole('button', { name: /Apply 1 Diff/i }));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'synth')?.bus?.outBus).toBe('group2');

    // Submit Turn 2 -> verifies priorTurns carried forward AND flagged audit renders 1-click Pumping pill!
    fireEvent.change(screen.getByLabelText('Refine mix'), { target: { value: 'Add gentle glue' } });
    fireEvent.submit(screen.getByLabelText('Refine mix').closest('form')!);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Pumping · Refine/i })).toBeTruthy();
    });
    expect(turnBodies).toHaveLength(2);
    expect(Array.isArray(turnBodies[1].priorTurns)).toBe(true);
    expect((turnBodies[1].priorTurns as unknown[]).length).toBe(1);

    // Verify every assistant/audit/prompts request strictly targeted /api/editor/*
    expect(postedUrls.length).toBeGreaterThan(0);
    expect(postedUrls.every((u) => u.includes('/api/editor/'))).toBe(true);
    expect(typeof requestAssistantAudit).toBe('function');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });
});

describe('Phase 6 Client — Deliverable 4: Phase 6 AI Ops, Drum Kit MIDI Mounting, Multi-Take Lanes & Exports', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    dawEngine.resetProject(false);
    useDawStore.setState({
      songId: 'song-p6-jobs',
      bpm: 120,
      duration: 32,
      tracks: [makeTrack('master', { name: 'Master', originalUrl: 'https://cdn.rawchunks.space/m.wav' })],
      takes: [],
      past: [],
      future: [],
    });
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('builds Phase 6 isolate payloads for 6stem, drum_kit, dereverb, debleed with mimoPasses', () => {
    expect(PHASE6_SEPARATOR_STEMS['6stem']).toEqual(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']);
    expect(PHASE6_SEPARATOR_STEMS.drum_kit).toEqual(['kick', 'snare', 'toms', 'hihat', 'cymbals', 'room_residual']);
    expect(PHASE6_SEPARATOR_STEMS.dereverb).toEqual(['dry', 'reverb']);
    expect(PHASE6_SEPARATOR_STEMS.debleed).toEqual(['clean', 'bleed']);

    const p1 = buildIsolatePayload('song-1', '0xabc', { separatorMode: 'drum_kit', mimoPasses: 2 });
    expect(p1).toEqual({
      songId: 'song-1',
      userAddress: '0xabc',
      stemType: 'all',
      separatorMode: 'drum_kit',
      mimoPasses: 2,
    });
    const p2 = buildIsolatePayload('song-1', '0xabc', { separatorMode: 'dereverb', stemType: 'vocals', mimoPasses: 3 });
    expect(p2).toEqual({
      songId: 'song-1',
      userAddress: '0xabc',
      stemType: 'vocals',
      separatorMode: 'dereverb',
      mimoPasses: 3,
    });
  });

  it('automatically creates and updates a Drum Kit MIDI track from returned drum_kit midiOnsets', () => {
    const rawResult = {
      midiOnsets: [
        { time_sec: 0.0, velocity: 0.94, piece: 'kick', midi_note: 36, beat_phase: 0.0 },
        { time_sec: 0.5, velocity: 0.86, piece: 'snare', midi_note: 38, beat_phase: 0.5 },
        { time_sec: 0.25, velocity: 0.72, piece: 'hihat', midi_note: 42, beat_phase: 0.25 },
        { time_sec: 1.0, velocity: 0.8, piece: 'toms', midi_note: 45, beat_phase: 0.0 },
        { time_sec: 1.5, velocity: 0.88, piece: 'cymbals', midi_note: 49, beat_phase: 0.5 },
      ],
    };

    const extracted = extractMidiOnsetsFromResult(rawResult);
    expect(extracted).toHaveLength(5);

    const notes = midiOnsetsToPianoRollNotes(extracted, 120);
    expect(notes.map((n) => n.midi)).toEqual([36, 42, 38, 45, 49]);
    expect(notes[0].startTime).toBe(0);
    expect(notes[2].startTime).toBe(4); // 0.5s @ 120 BPM = 4 sixteenth-note steps

    const voices = midiOnsetsToSequencerVoices(extracted, 120);
    expect(voices.map((v) => v.name)).toEqual(['KICK', 'SNARE', 'HI-HAT', 'TOMS', 'CYMBALS']);
    expect(voices[0].steps[0]).toBe(true); // Kick at step 0
    expect(voices[1].steps[4]).toBe(true); // Snare at step 4
    expect(voices[2].steps[2]).toBe(true); // Hi-Hat at step 2

    const created = syncDrumMidiTrackFromOnsets(extracted, 120);
    expect(created).not.toBeNull();
    expect(created?.name).toBe('Drum Kit MIDI');
    expect(created?.instrumentKind).toBe('drums');
    expect(created?.midiNotes).toHaveLength(5);
    expect(created?.sequencerVoices).toHaveLength(5);

    // Multi-bar onsets preserve exact step indices past bar 1 without modulo-16 collapse
    const multiBarVoices = midiOnsetsToSequencerVoices(
      [
        { time_sec: 0.0, velocity: 0.9, piece: 'kick', midi_note: 36 },
        { time_sec: 2.0, velocity: 0.92, piece: 'kick', midi_note: 36 }, // bar 2 beat 1 -> step 16 @ 120 BPM
        { time_sec: 2.5, velocity: 0.85, piece: 'snare', midi_note: 38 }, // bar 2 beat 2 -> step 20 @ 120 BPM
      ],
      120,
    );
    expect(multiBarVoices[0].steps.length).toBe(32);
    expect(multiBarVoices[0].steps[0]).toBe(true);
    expect(multiBarVoices[0].steps[16]).toBe(true);
    expect(multiBarVoices[1].steps[20]).toBe(true);
    expect(multiBarVoices[1].steps[4]).toBe(false);

    // Calling again updates the existing Drum Kit MIDI track in-place (zero duplicates!)
    const updated = syncDrumMidiTrackFromOnsets(extracted.slice(0, 2), 120);
    expect(updated?.id).toBe(created?.id);
    expect(updated?.midiNotes).toHaveLength(2);
    expect(useDawStore.getState().tracks.filter((t) => t.name === 'Drum Kit MIDI')).toHaveLength(1);
  });

  it('wires Phase 6 generative fields, dynamic batch credit pre-check, and multi-take lane mounting', () => {
    const gen = buildPhase6GenerativeFields(
      {
        flowEditMorph: true,
        flowEditSourceCaption: 'original synthwave groove',
        flowEditSourceLyrics: '[Verse]\nNight drive',
        flowEditNMin: 0.1,
        flowEditNMax: 0.45,
        flowEditNAvg: 2,
        audioCodeString: 'AC1:0042,0099,0124',
        sections: [
          { label: 'Intro', startBar: 0, endBar: 4, chords: ['F#m', 'D'] },
          { label: 'Chorus', startBar: 4, endBar: 12, activeTracks: ['vocals', 'drums'] },
          { label: 'Bad', startBar: 8, endBar: 4 }, // invalid endBar <= startBar filtered out!
        ],
        legoContextTrackIds: ['master', 'drums'],
        seed: 4242,
        batchSize: 4,
      },
      { globalCaption: 'fallback', lyrics: 'fallback' },
    );

    expect(gen).toMatchObject({
      flowEditMorph: true,
      flowEditSourceCaption: 'original synthwave groove',
      flowEditSourceLyrics: '[Verse]\nNight drive',
      flowEditNMin: 0.1,
      flowEditNMax: 0.45,
      flowEditNAvg: 2,
      audioCodeString: 'AC1:0042,0099,0124',
      legoContextTrackIds: ['master', 'drums'],
      seed: 4242,
      batchSize: 2,
    });
    expect(gen.sections).toHaveLength(2);

    // MIDI Guide track + Structure Plan (useScoreSections=1) encode cleanly into payload
    const midiTrack = makeTrack('midi-lead', {
      name: 'Synth Lead',
      midiNotes: [
        { id: 'n1', midi: 60, pitch: 'C4', startTime: 0, duration: 4, velocity: 0.9 },
        { id: 'n2', midi: 64, pitch: 'E4', startTime: 4, duration: 4, velocity: 0.85 },
      ],
    });
    const encodedGuide = encodeMidiGuideTrack(midiTrack, 120);
    expect(encodedGuide?.midiEvents).toEqual([
      { pitch: 60, startSec: 0, endSec: 0.5, velocity: 114, channel: 0, trackRole: 'Synth Lead' },
      { pitch: 64, startSec: 0.5, endSec: 1, velocity: 108, channel: 0, trackRole: 'Synth Lead' },
    ]);
    const guideGen = buildPhase6GenerativeFields(
      { midiGuideTrackId: 'midi-lead', useScoreSections: 1 },
      {
        tracks: [midiTrack],
        songScoreSections: [
          { id: 's1', label: 'Verse', startSec: 0, endSec: 8 },
          { id: 's2', label: 'Chorus', startSec: 8, endSec: 16 },
        ],
        bpm: 120,
      },
    );
    expect(guideGen.audioCodeString).toBeUndefined();
    expect(guideGen.midiEvents).toEqual(encodedGuide?.midiEvents);
    expect(Array.isArray(guideGen.sections)).toBe(true);
    expect((guideGen.sections as unknown[]).length).toBe(2);

    // Dynamic credit pre-check scales cleanly with batchSize (clamped to 1..2)
    const editingOpts = {
      modes: [],
      tasks: [{ id: 'edit', label: 'Edit', credits: 2 }],
      editModes: [],
      stems: [],
      duration: { min: 5, max: 300 },
      parameters: {},
      tiers: {
        fast: { credits: 2 },
        balanced: { credits: 3 },
        master: { credits: 4 },
      },
    } as any;
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', parameters: { qualityTier: 'balanced', batchSize: 1 }, selectedQuality: 'base' })).toBe(3);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', parameters: { qualityTier: 'balanced', batchSize: 2 }, selectedQuality: 'base' })).toBe(6);
    expect(resolveEditCredits({ options: editingOpts, task: 'edit', parameters: { qualityTier: 'balanced', batchSize: 4 }, selectedQuality: 'base' })).toBe(6);
    expect(hasSufficientCreditsForJob('50000', 6)).toBe(false); // 5 CR < 6 CR
    expect(hasSufficientCreditsForJob('60000', 6)).toBe(true); // 6 CR >= 6 CR

    // Single localized repaint take mounts cleanly into takeLanes with Original complement compRanges
    useDawStore.setState({
      tracks: [makeTrack('master', { name: 'Master', originalUrl: 'https://cdn.rawchunks.space/m.wav' })],
    });
    const repaintTake: Take = {
      id: 'tk-repaint-1',
      song_id: 'song-p6-jobs',
      take_number: 1,
      model: 'base',
      task: 'edit',
      url: 'https://cdn.rawchunks.space/repaint-1.wav',
      editing_start: 8,
      editing_end: 16,
      is_active: true,
      created_at: new Date().toISOString(),
    };
    const repaintLanes = mountBatchTakesIntoLanes([repaintTake], 'master', 32, { allowSingle: true });
    expect(repaintLanes).toHaveLength(2);
    expect(repaintLanes[0].id).toBe('orig-master');
    expect(repaintLanes[0].compRanges).toEqual([
      { start: 0, end: 8 },
      { start: 16, end: 32 },
    ]);
    expect(repaintLanes[1].id).toBe('take-lane-tk-repaint-1');
    expect(repaintLanes[1].compRanges).toEqual([{ start: 8, end: 16 }]);

    // Multi-take batch (4 takes) mounts cleanly into swipe-compable takeLanes
    useDawStore.setState({
      tracks: [makeTrack('master', { name: 'Master', originalUrl: 'https://cdn.rawchunks.space/m.wav' })],
    });
    const batchTakes: Take[] = [1, 2, 3, 4].map((n) => ({
      id: `tk-batch-${n}`,
      song_id: 'song-p6-jobs',
      take_number: n,
      model: 'base',
      task: 'remix',
      url: `https://cdn.rawchunks.space/take-${n}.wav`,
      is_active: n === 1,
      created_at: new Date().toISOString(),
    }));
    const lanes = mountBatchTakesIntoLanes(batchTakes, 'master', 32);
    expect(lanes.length).toBeGreaterThanOrEqual(4);
    const masterTrack = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(masterTrack.takeLanesExpanded).toBe(true);
    expect(masterTrack.takeLanes?.filter((l) => l.id.startsWith('take-lane-'))).toHaveLength(4);
  });

  it('calls POST /api/editing/export/iamf and GET /api/editing/dag/:songId/disclosure (json & xml)', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes('/api/editing/export/iamf')) {
        return new Response(
          JSON.stringify({
            url: 'https://cdn.rawchunks.space/exports/song-1/spatial.mp4',
            format: 'iamf-v2.0.0',
            profile: 'Base-Advanced',
            codec: 'lpcm',
            channels: 4,
            objectCount: 2,
            bytes: 4096,
            durationSec: 12,
            sha256: 'a'.repeat(64),
            c2paSigned: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('format=xml')) {
        return new Response('<NewReleaseMessage><SongId>song-1</SongId></NewReleaseMessage>', {
          status: 200,
          headers: { 'content-type': 'application/xml' },
        });
      }
      return new Response(
        JSON.stringify({
          schema: 'ern-4.3',
          ernVersion: '4.3',
          c2paSpecVersion: '2.5',
          generatedAt: '2026-12-09T12:00:00Z',
          songId: 'song-1',
          title: 'Midnight Neon',
          creator: '0x1111111111111111111111111111111111111111',
          branch: { id: 'br-1', name: 'main' },
          snapshot: null,
          classification: 'composite',
          c2paDigitalSourceType: 'composite',
          aiDisclosure: {
            containsAi: true,
            vocals: 'human',
            instrumentation: 'ai-assisted',
            composition: 'human',
            postProduction: 'ai-assisted',
          },
          ingredients: [],
          softBinding: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const exported = await requestIamfExport('song-1', {
      title: 'Midnight Neon Spatial',
      codec: 'lpcm',
      bed: { kind: 'stereo', label: 'Bed', gainDb: 0 },
      objects: [
        { id: 'obj-voc', name: 'Lead Vocal', azimuthDeg: 0, elevationDeg: 10, distance: 1.0 },
        { id: 'obj-syn', name: 'Synth Pad', azimuthDeg: -45, elevationDeg: 5, distance: 1.8 },
      ],
    });
    expect(exported.url).toContain('spatial.mp4');
    expect(exported.objectCount).toBe(2);
    expect(calls[0].method).toBe('POST');
    expect((calls[0].body as Record<string, unknown>).songId).toBe('song-1');

    const jsonCert = await fetchProvenanceDisclosure('song-1', 'json', { branchId: 'br-1' });
    expect(jsonCert.classification).toBe('composite');
    expect(calls[1].url).toContain('/api/editing/dag/song-1/disclosure?format=json&branchId=br-1');

    const xmlCert = await fetchProvenanceDisclosure('song-1', 'xml');
    expect(xmlCert).toContain('<NewReleaseMessage>');
    expect(calls[2].url).toContain('/api/editing/dag/song-1/disclosure?format=xml');
  });
});
