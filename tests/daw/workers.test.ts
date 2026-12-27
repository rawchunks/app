// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carveClips,
  carveTrackFolderClips,
  computeAutoCrossfades,
  evaluateFadeGain,
} from '@/lib/daw/clips';
import {
  commitRetrospectiveAudio,
  computeRoundTripLatencySamples,
  dawEngine,
} from '@/lib/daw/engine';
import { isWebCodecsAudioSupported } from '@/lib/daw/encode';
import { DspHost, ERB_BANDS, ERB_TRACK_STRIDE } from '@/lib/daw/host';
import { audioLogger } from '@/lib/daw/logger';
import { decodePolyphonicPosteriors } from '@/lib/daw/neural';
import { WorkletTransport } from '@/lib/daw/port';
import * as glRender from '@/lib/daw/render/gl';
import { evaluateBandResponseDb } from '@/lib/daw/render/meter';
import { applySpectralEdit } from '@/lib/daw/spectral';
import { useDawStore } from '@/lib/daw/store';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import { stretchAudioBuffer, stretchPcmOffThread, warpAudioBuffer } from '@/lib/daw/stretch';
import { serializeWclapState } from '@/lib/daw/wclap';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  type DAWClip,
  type DAWTrack,
  type EqBand,
} from '@/lib/daw/types';
import { handleBounceRequest } from '@/lib/daw/worker/bounce';
import { handleMirRequest } from '@/lib/daw/worker/mir';
import { opfsStore } from '@/lib/daw/worker/pool';
import { handleSpectralRequest } from '@/lib/daw/worker/spectral';

const nodeRequire = createRequire(import.meta.url);
const ENGINE_WASM_PATH = nodeRequire.resolve('@rawchunks/dsp/engine.wasm');
const DSP_DIST_DIR = ENGINE_WASM_PATH.slice(0, ENGINE_WASM_PATH.lastIndexOf('/'));
const ENGINE_WASM_BYTES = fs.readFileSync(ENGINE_WASM_PATH);

function makeSine(frames: number, freqHz: number, sampleRate = 48000, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function makeBaseTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name: id,
    type: 'audio',
    color: '#6366f1',
    volume: 1,
    pan: 0,
    muted: false,
    solo: false,
    fx: DEFAULT_FX,
    clips: [],
    ...overrides,
  };
}

describe('Phase 1: Dedicated Static Vite Workers (bounce, spectral, mir, opfs)', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        ENGINE_WASM_BYTES.buffer.slice(
          ENGINE_WASM_BYTES.byteOffset,
          ENGINE_WASM_BYTES.byteOffset + ENGINE_WASM_BYTES.byteLength,
        ),
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    glRender.clearSpectrograms();
    vi.restoreAllMocks();
  });

  it('executes isolated engine.wasm offline bounce, FLAC, MP3, BS.1770-4 LUFS/normalize, and WSOLA stretch in worker/bounce.ts', async () => {
    const sr = 48000;
    const frames = sr; // 1.0s
    const left = makeSine(frames, 440, sr, 0.25);
    const right = makeSine(frames, 440, sr, 0.25);

    // 1. Offline WASM bounce via command tape (including Phase 1 `clip_set_fade_curves` S-curve)
    const bounceRes = await handleBounceRequest({
      id: 1,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.5,
      format: 0,
      clips: [{ clipId: 1, sampleRate: sr, left: left.slice(), right: right.slice() }],
      commands: [
        { fn: 'track_create', args: [1] },
        { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
        { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.5, 0.1, 0.1, 1.0] },
        { fn: 'clip_set_fades', args: [1, 0, Math.round(0.1 * sr), Math.round(0.1 * sr), 0] },
        { fn: 'clip_set_fade_curves', args: [1, 0, 0.75, 0.5, -0.5, 0.5] },
      ],
    });
    expect(bounceRes.response.ok).toBe(true);
    if (bounceRes.response.ok && bounceRes.response.kind === 'renderOffline') {
      const wav = bounceRes.response.wavBytes;
      expect(wav.byteLength).toBeGreaterThan(44);
      // RIFF....WAVE magic
      expect(String.fromCharCode(wav[0], wav[1], wav[2], wav[3])).toBe('RIFF');
      expect(String.fromCharCode(wav[8], wav[9], wav[10], wav[11])).toBe('WAVE');
    }

    // 2. Pure-Rust FLAC encoding
    const flacRes = await handleBounceRequest({
      id: 2,
      kind: 'encodeFlac',
      left: left.slice(),
      right: right.slice(),
      sampleRate: sr,
      bitDepth: 16,
    });
    expect(flacRes.response.ok).toBe(true);
    if (flacRes.response.ok && flacRes.response.kind === 'encodeFlac') {
      expect(String.fromCharCode(...flacRes.response.bytes.subarray(0, 4))).toBe('fLaC');
      expect(flacRes.response.compressionRatio).toBeLessThan(1.0);
    }

    // 3. Pure-Rust MP3 encoding
    const mp3Res = await handleBounceRequest({
      id: 3,
      kind: 'encodeMp3',
      left: left.slice(),
      right: right.slice(),
      sampleRate: sr,
      kbps: 256,
    });
    expect(mp3Res.response.ok).toBe(true);
    if (mp3Res.response.ok && mp3Res.response.kind === 'encodeMp3') {
      expect(mp3Res.response.bytes.byteLength).toBeGreaterThan(1000);
      expect(mp3Res.response.bytes[0]).toBe(0xff);
      expect(mp3Res.response.bytes[1] & 0xe0).toBe(0xe0);
    }

    // 4. ITU-R BS.1770-4 Loudness + LUFS-14 Normalization
    const loudRes = await handleBounceRequest({
      id: 4,
      kind: 'measureLoudness',
      left: left.slice(),
      right: right.slice(),
      sampleRate: sr,
    });
    expect(loudRes.response.ok).toBe(true);
    if (loudRes.response.ok && loudRes.response.kind === 'measureLoudness') {
      expect(loudRes.response.lufsIntegrated).toBeGreaterThan(-25);
      expect(loudRes.response.lufsIntegrated).toBeLessThan(-8);
      expect(loudRes.response.truePeakDbTp).toBeLessThan(-10);
    }

    const normRes = await handleBounceRequest({
      id: 5,
      kind: 'normalizeBounce',
      left: makeSine(sr, 440, sr, 0.08),
      right: makeSine(sr, 440, sr, 0.08),
      sampleRate: sr,
      mode: 3, // lufs14
      targetLufs: -14,
      ceilingDbTp: -1,
    });
    expect(normRes.response.ok).toBe(true);
    if (normRes.response.ok && normRes.response.kind === 'normalizeBounce') {
      expect(normRes.response.gainDb).toBeGreaterThan(3);
      expect(Math.abs(normRes.response.lufsIntegrated - -14)).toBeLessThan(1.0);
      expect(normRes.response.truePeakDbTp).toBeLessThanOrEqual(-0.9);
      expect(normRes.response.left.length).toBe(sr);
    }

    // 5. Off-main-thread stereo WSOLA time-stretch + decoupled pitch shift
    const stretched = await stretchPcmOffThread(
      makeSine(12000, 440, sr, 0.5),
      makeSine(12000, 440, sr, 0.5),
      sr,
      1.5,
      5,
    );
    expect(stretched.length).toBe(18000);
    expect(stretched.numberOfChannels).toBe(2);
    const outL = stretched.getChannelData(0);
    let maxAmp = 0;
    for (let i = 0; i < outL.length; i++) {
      expect(Number.isFinite(outL[i])).toBe(true);
      maxAmp = Math.max(maxAmp, Math.abs(outL[i]));
    }
    expect(maxAmp).toBeGreaterThan(0.1);

    // 6. Clean WebCodecs feature probe (no throw in headless jsdom)
    expect(await isWebCodecsAudioSupported('opus', 48000)).toBe(false);
  });

  it('instantiates and processes real compiled .wclap plugins (params + RCST state) 100% off-main-thread inside worker/bounce.ts', async () => {
    const sr = 48000;
    const frames = Math.round(sr * 0.5);
    const loudL = makeSine(frames, 6800, sr, 0.8);
    const loudR = makeSine(frames, 6800, sr, 0.8);
    const deessBytes = new Uint8Array(fs.readFileSync(`${DSP_DIST_DIR}/plugins/deess.wasm`));

    const rmsOf = (a: Float32Array): number => {
      let s = 0;
      for (let i = 0; i < a.length; i++) s += a[i] * a[i];
      return Math.sqrt(s / Math.max(1, a.length));
    };

    // 1. Dry reference render via returnPcm: true (zero-copy planar Float32Array)
    const dryRes = await handleBounceRequest({
      id: 21,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.5,
      format: 0,
      returnPcm: true,
      clips: [{ clipId: 1, sampleRate: sr, left: loudL.slice(), right: loudR.slice() }],
      commands: [
        { fn: 'track_create', args: [1] },
        { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
        { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.5, 0, 0, 1.0] },
      ],
    });
    expect(dryRes.response.ok).toBe(true);
    if (!dryRes.response.ok || dryRes.response.kind !== 'renderOffline') throw new Error('dry bounce failed');
    expect(dryRes.response.left).toBeInstanceOf(Float32Array);
    expect(dryRes.response.right).toBeInstanceOf(Float32Array);
    expect(dryRes.response.sampleRate).toBe(sr);
    const dryRms = rmsOf(dryRes.response.left!);

    // 2. Wet WCLAP De-Ess render with explicit param array inside worker/bounce.ts
    const wetParamsRes = await handleBounceRequest({
      id: 22,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.5,
      format: 0,
      returnPcm: true,
      bpm: 124,
      timeSigNum: 4,
      timeSigDen: 4,
      clips: [{ clipId: 1, sampleRate: sr, left: loudL.slice(), right: loudR.slice() }],
      commands: [
        { fn: 'track_create', args: [1] },
        { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
        { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.5, 0, 0, 1.0] },
        { fn: 'device_add', args: [1, 7, 16, -1] },
        { fn: 'device_set_bypass', args: [1, 7, 0] },
        { fn: 'device_set_param', args: [1, 7, 0, 1.0] },
        { fn: 'device_set_param', args: [1, 7, 1, 0.0] },
        { fn: 'device_set_param', args: [1, 7, 3, 1.0] },
      ],
      wclapSlots: [
        {
          trackNumId: 1,
          slotId: 7,
          wasmBytes: deessBytes.slice(),
          params: [
            { id: 0, value: -36 },
            { id: 1, value: 12 },
            { id: 2, value: 6800 },
            { id: 3, value: 1.5 },
            { id: 4, value: 0.5 },
            { id: 5, value: 0 },
            { id: 6, value: 0 },
          ],
        },
      ],
    });
    expect(wetParamsRes.response.ok).toBe(true);
    if (!wetParamsRes.response.ok || wetParamsRes.response.kind !== 'renderOffline') {
      throw new Error('wet WCLAP param bounce failed');
    }
    const wetParamsRms = rmsOf(wetParamsRes.response.left!);
    expect(wetParamsRms).toBeGreaterThan(0.02);
    expect(20 * Math.log10(dryRms / wetParamsRms)).toBeGreaterThan(3.0);

    // 3. Wet WCLAP De-Ess render restored strictly via binary RCST `stateBase64` (empty params!)
    const stateB64 = await serializeWclapState(deessBytes, { 0: -36, 1: 12, 2: 6800, 3: 1.5, 4: 0.5, 5: 0, 6: 0 });
    expect(stateB64).toBeTruthy();
    const wetStateRes = await handleBounceRequest({
      id: 23,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.5,
      format: 0,
      returnPcm: true,
      clips: [{ clipId: 1, sampleRate: sr, left: loudL.slice(), right: loudR.slice() }],
      commands: [
        { fn: 'track_create', args: [1] },
        { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
        { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.5, 0, 0, 1.0] },
        { fn: 'device_add', args: [1, 8, 16, -1] },
        { fn: 'device_set_bypass', args: [1, 8, 0] },
        { fn: 'device_set_param', args: [1, 8, 0, 1.0] },
        { fn: 'device_set_param', args: [1, 8, 1, 0.0] },
        { fn: 'device_set_param', args: [1, 8, 3, 1.0] },
      ],
      wclapSlots: [
        {
          trackNumId: 1,
          slotId: 8,
          wasmBytes: deessBytes.slice(),
          stateBase64: stateB64!,
        },
      ],
    });
    expect(wetStateRes.response.ok).toBe(true);
    if (!wetStateRes.response.ok || wetStateRes.response.kind !== 'renderOffline') {
      throw new Error('wet WCLAP state bounce failed');
    }
    const wetStateRms = rmsOf(wetStateRes.response.left!);
    expect(wetStateRms).toBeCloseTo(wetParamsRms, 2);

    // 4. Off-thread stretchAudioBuffer & warpAudioBuffer across all modes (zero OfflineAudioContext needed)
    const srcBuf = createStereoAudioBuffer(makeSine(12000, 440, sr, 0.5), makeSine(12000, 440, sr, 0.5), sr);
    for (const mode of ['elastic', 'spectral', 'sliced', 'granular'] as const) {
      const s = await stretchAudioBuffer(srcBuf, { timeRatio: 1.5, semitones: 0, mode });
      expect(s.length).toBe(18000);
      const w = await warpAudioBuffer(
        srcBuf,
        [
          { sourceSec: 0, timelineSec: 0 },
          { sourceSec: 0.125, timelineSec: 0.18 },
          { sourceSec: 0.25, timelineSec: 0.25 },
        ],
        { mode, targetDurationSec: 0.25 },
      );
      expect(w.length).toBe(12000);
    }

    // 4b. Verify native engine.wasm PolyStretch +5 st pitch shift & zero signalsmith base64 scraper in bounce.ts
    const pitched = await stretchAudioBuffer(srcBuf, {
      timeRatio: 1.0,
      semitones: 5,
      formantCompensation: true,
      mode: 'elastic',
    });
    expect(pitched.length).toBe(12000);
    const pData = pitched.getChannelData(0);
    expect(rmsOf(pData.subarray(2000, 10000))).toBeGreaterThan(0.15);
    const bounceSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/daw/worker/bounce.ts'),
      'utf8',
    );
    expect(bounceSrc).not.toContain('signalsmith-stretch?raw');
    expect(bounceSrc).toContain('stretch_audio_segments');
  });

  it('runs COLA STFT surgery and log-frequency spectrogram in worker/spectral.ts with zero synthetic fallback in gl.ts', async () => {
    const sr = 48000;
    const tone = makeSine(sr, 1000, sr, 0.7);

    // Confirm deleted synthetic alternating-peak hack is gone from gl.ts
    expect('buildSpectrogramFromEnvelope' in glRender).toBe(false);

    // Async worker-dispatched spectrogram concentrates 1000 Hz at exact log bin
    const spec = await glRender.requestSpectrogram('spec-1k', tone, sr, {
      frames: 48,
      bins: 128,
      fftSize: 1024,
    });
    expect(glRender.getSpectrogram('spec-1k')).toBe(spec);
    const midRow = 24 * spec.bins;
    let peakBin = 0;
    let peakVal = -1;
    for (let b = 0; b < spec.bins; b++) {
      if (spec.magnitudes[midRow + b] > peakVal) {
        peakVal = spec.magnitudes[midRow + b];
        peakBin = b;
      }
    }
    const expectedBin = Math.floor((Math.log(1000 / 20) / Math.log(20000 / 20)) * spec.bins);
    expect(Math.abs(peakBin - expectedBin)).toBeLessThanOrEqual(3);
    expect(peakVal).toBeGreaterThan(200);

    // Worker COLA STFT surgery maintains exact null-sum residual identity
    const editRes = await applySpectralEdit({
      channels: [tone],
      sampleRate: sr,
      tool: 'box',
      gainDb: -24,
      box: { startSec: 0.2, endSec: 0.8, lowHz: 850, highHz: 1150 },
    });
    expect(editRes.edited[0].length).toBe(tone.length);
    let maxNullErr = 0;
    for (let i = 0; i < tone.length; i++) {
      maxNullErr = Math.max(maxNullErr, Math.abs(editRes.edited[0][i] + editRes.residual[0][i] - tone[i]));
    }
    expect(maxNullErr).toBeLessThan(1e-5);

    // Direct worker RPC handler smoke check
    const rawResp = await handleSpectralRequest({
      id: 9,
      kind: 'spectrogram',
      req: { id: 'raw-spec', samples: tone, sampleRate: sr, frames: 32, bins: 64 },
    });
    expect(rawResp.response.ok).toBe(true);
  });

  it('probes MIR worker capabilities and decodes polyphonic posteriors cleanly', async () => {
    const probe = await handleMirRequest({ id: 1, kind: 'probe' });
    expect(probe.response.ok).toBe(true);
    if (probe.response.ok && probe.response.kind === 'probe') {
      expect(typeof probe.response.capabilities.webgpu).toBe('boolean');
      expect(typeof probe.response.capabilities.wasmSimd).toBe('boolean');
      expect(Array.isArray(probe.response.capabilities.loadedModels)).toBe(true);
    }

    // Verify re-exported Basic Pitch posterior decoder produces simultaneous C4 + E4 chord
    const frames = 20;
    const frameProbs = new Float32Array(frames * 88);
    const onsetProbs = new Float32Array(frames * 88);
    const c4Idx = 60 - 21;
    const e4Idx = 64 - 21;
    onsetProbs[2 * 88 + c4Idx] = 0.92;
    onsetProbs[2 * 88 + e4Idx] = 0.88;
    for (let f = 2; f < 14; f++) {
      frameProbs[f * 88 + c4Idx] = 0.85;
      frameProbs[f * 88 + e4Idx] = 0.82;
    }
    const notes = decodePolyphonicPosteriors(frameProbs, onsetProbs, frames, 120);
    expect(notes.map((n) => n.midi)).toEqual([60, 64]);

    const disposed = await handleMirRequest({ id: 2, kind: 'disposeAll' });
    expect(disposed.response.ok).toBe(true);
  });

  it('persists, SHA-256 deduplicates, and LRU-evicts blobs cleanly via opfsStore', async () => {
    const payload = new Uint8Array(2048);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

    const p1 = await opfsStore.put('clip-a', payload.buffer.slice(0), 'audio/wav');
    const p2 = await opfsStore.put('clip-b', payload.buffer.slice(0), 'audio/wav');
    expect(p1.hash).toBe(p2.hash);
    expect(p1.packId).toBe(p2.packId);
    expect(p1.offset).toBe(p2.offset);

    const statDedup = await opfsStore.stat();
    expect(statDedup.entryCount).toBeGreaterThanOrEqual(2);

    const got = await opfsStore.get('clip-b');
    expect(got.bytes).not.toBeNull();
    expect(new Uint8Array(got.bytes!)).toEqual(payload);

    // Distinct second blob pushes total bytes over 2500 -> gc(2500) trims oldest entry
    const payload2 = new Uint8Array(2048).fill(0xab);
    await opfsStore.put('clip-c', payload2.buffer.slice(0), 'audio/wav');
    const statBefore = await opfsStore.stat();
    expect(statBefore.entryCount).toBeGreaterThanOrEqual(3);

    const gcRes = await opfsStore.gc(2500);
    expect(gcRes.totalBytes).toBeLessThanOrEqual(2500);

    await opfsStore.delete('clip-a');
    await opfsStore.delete('clip-b');
    await opfsStore.delete('clip-c');
  });
});

describe('Phase 1: DspHost (ERB Masking, Dynamic Quantum, Auto-Logger, S-Curve Fades)', () => {
  afterEach(() => {
    audioLogger.stop();
  });

  it('keeps audioLogger idle on headless init (zero idle spin, zero unsolicited getUserMedia) and activates on explicit start while tracking dynamic quantum', async () => {
    const getUserMediaSpy = vi.fn();
    Object.defineProperty(globalThis.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: getUserMediaSpy },
    });

    const host = new DspHost();
    audioLogger.stop();
    await host.init();
    expect(audioLogger.getState().active).toBe(false);
    expect(getUserMediaSpy).not.toHaveBeenCalled();

    audioLogger.start();
    expect(audioLogger.getState().active).toBe(true);
    audioLogger.stop();
    expect(audioLogger.getState().active).toBe(false);

    expect(host.getRenderQuantumSize()).toBe(128);
    expect(host.isLowLatencyMonitor()).toBe(false);
    await host.setLowLatencyMonitor(true);
    expect(host.isLowLatencyMonitor()).toBe(true);
    await host.setLowLatencyMonitor(false);
    expect(host.isLowLatencyMonitor()).toBe(false);
  });

  it('ingests 32-band per-track ERB masking telemetry via both MessagePort & SAB seqlock and forwards S-curve fades', () => {
    const host = new DspHost();
    const vocalsNumId = host.getNumericTrackId('vocals');
    const guitarNumId = host.getNumericTrackId('guitar');

    const erbData = new Float32Array(2 * ERB_TRACK_STRIDE);
    erbData[0] = vocalsNumId;
    erbData[1 + 10] = -12.5;
    erbData[ERB_TRACK_STRIDE] = guitarNumId;
    erbData[ERB_TRACK_STRIDE + 1 + 10] = -14.0;

    host.ingestErbTelemetry(2, ERB_TRACK_STRIDE, ERB_BANDS, erbData);
    const vocalBands = host.getTrackErbMasking('vocals');
    const guitarBands = host.getTrackErbMasking('guitar');
    expect(vocalBands).toBeInstanceOf(Float32Array);
    expect(vocalBands?.length).toBe(ERB_BANDS);
    expect(vocalBands?.[10]).toBeCloseTo(-12.5, 4);
    expect(guitarBands?.[10]).toBeCloseTo(-14.0, 4);
    expect(Object.keys(host.getAllTrackErbMasking())).toHaveLength(2);

    // Verify SAB seqlock reader in WorkletTransport when SAB is supported
    const transport = new WorkletTransport();
    const hs = transport.getHandshakePayload();
    if (hs.mode === 'sab' && hs.erbSab) {
      const i32 = new Int32Array(hs.erbSab, 0, 4);
      const f32 = new Float32Array(hs.erbSab, 16, 32 * ERB_TRACK_STRIDE);
      i32[0] = 1; // odd = writer busy
      i32[1] = 1;
      i32[2] = ERB_TRACK_STRIDE;
      i32[3] = ERB_BANDS;
      f32.set(erbData.subarray(0, ERB_TRACK_STRIDE), 0);
      i32[0] = 2; // even = committed
      const snap = transport.pollSharedErb();
      expect(snap).not.toBeNull();
      expect(snap?.count).toBe(1);
      expect(snap?.bands).toBe(ERB_BANDS);
      expect(snap?.data[1 + 10]).toBeCloseTo(-12.5, 4);
    }

    // Verify setClipFades forwards 2-param S-curve shapes cleanly
    const posted: Array<Record<string, unknown>> = [];
    (host as unknown as { ready: boolean }).ready = true;
    (host as unknown as { post: (m: Record<string, unknown>) => void }).post = (m) => posted.push(m);
    host.setClipFades('vocals', 0, 0.25, 0.5, 'equalPower', {
      fadeInShape: 0.6,
      fadeInBend: 0.8,
      fadeOutShape: -0.4,
      fadeOutBend: 0.5,
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: 'clip.fades',
      fadeInSec: 0.25,
      fadeOutSec: 0.5,
      fadeInShape: 0.6,
      fadeInBend: 0.8,
      fadeOutShape: -0.4,
      fadeOutBend: 0.5,
    });
  });
});

describe('Phase 1: Simultaneous Multitrack Recording, RTL Trim, Overdub TakeLane & 60s Capture', () => {
  const origCreateObjUrl = URL.createObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => `blob:test-${Math.random().toString(36).slice(2)}`);
    dawEngine.resetProject(false);
    useDawStore.setState({
      tracks: [
        makeBaseTrack('master', { type: 'audio', clips: [] }),
        makeBaseTrack('vocals', { armed: true, recordArmed: true, clips: [] }),
        makeBaseTrack('guitar', { armed: true, recordArmed: true, clips: [] }),
      ],
      selectedTrackId: 'vocals',
      bpm: 120,
      duration: 16,
      past: [],
      future: [],
    });
  });

  afterEach(() => {
    URL.createObjectURL = origCreateObjUrl;
    audioLogger.stop();
    dawEngine.resetProject(false);
  });

  it('computes exact round-trip latency (RTL) samples from baseLatency + outputLatency + quantumSize', () => {
    // 10ms base + 5ms output + 64/48000s quantum = 480 + 240 + 64 = 784 samples
    expect(computeRoundTripLatencySamples(48000, 0.01, 0.005, 64)).toBe(784);
    expect(computeRoundTripLatencySamples(48000, 0, 0, 128)).toBe(128);
  });

  it('records simultaneously to all armed tracks, trims exact RTL, places clips at rec.startTime, and overdubs into TakeLanes', async () => {
    await dawEngine.init();
    // Simulate a 48 kHz AudioContext with 10ms baseLatency + 5ms outputLatency + 128-frame quantum (848 RTL samples)
    (dawEngine.host as unknown as { audioCtx: unknown }).audioCtx = {
      sampleRate: 48000,
      baseLatency: 0.01,
      outputLatency: 0.005,
      renderQuantumSize: 128,
      state: 'running',
      resume: async () => {},
      suspend: async () => {},
    };
    dawEngine.seek(4.25);

    const armedIds = await dawEngine.startRecording();
    expect(armedIds).toEqual(['vocals', 'guitar']);
    expect(dawEngine.isRecording()).toBe(true);

    // Inject 4800 frames (100ms): first 848 samples are silent RTL delay, remainder is 440 Hz tone
    const rtl = computeRoundTripLatencySamples(48000, 0.01, 0.005, 128);
    expect(rtl).toBe(848);
    const total = 4800;
    const chunkL = new Float32Array(total);
    const chunkR = new Float32Array(total);
    for (let i = rtl; i < total; i++) {
      chunkL[i] = Math.sin((2 * Math.PI * 440 * (i - rtl)) / 48000) * 0.6;
      chunkR[i] = chunkL[i];
    }
    (
      dawEngine.host as unknown as {
        dispatchCapturedChunk: (l: Float32Array, r: Float32Array) => void;
      }
    ).dispatchCapturedChunk(chunkL, chunkR);

    const takes = await dawEngine.stopRecording();
    expect(takes).toHaveLength(2);
    expect(takes.map((t) => t.trackId)).toEqual(['vocals', 'guitar']);

    for (const take of takes) {
      expect(take.trimmedRtlSamples).toBe(rtl);
      expect(take.buffer.length).toBe(total - rtl);
      expect(take.startTime).toBeCloseTo(4.25, 3);
      // Sample 10 right after RTL trim is immediate audio (sine wave, NOT silence!)
      expect(Math.abs(take.buffer.getChannelData(0)[10])).toBeGreaterThan(0.1);
    }

    // Both tracks persisted to useDawStore at exact startTime = 4.25 with undo history pushed
    const s1 = useDawStore.getState();
    const vocalsTrack = s1.tracks.find((t) => t.id === 'vocals')!;
    const guitarTrack = s1.tracks.find((t) => t.id === 'guitar')!;
    expect(vocalsTrack.clips).toHaveLength(1);
    expect(vocalsTrack.clips[0].startTime).toBeCloseTo(4.25, 3);
    expect(guitarTrack.clips).toHaveLength(1);
    expect(guitarTrack.clips[0].startTime).toBeCloseTo(4.25, 3);
    expect(s1.past.length).toBeGreaterThan(0);

    // Overdub a second pass overlapping `vocals` at 4.25s -> automatically creates TakeLanes!
    dawEngine.seek(4.25);
    await dawEngine.startRecording({ trackIds: ['vocals'] });
    (
      dawEngine.host as unknown as {
        dispatchCapturedChunk: (l: Float32Array, r: Float32Array) => void;
      }
    ).dispatchCapturedChunk(chunkL, chunkR);
    const overdub = await dawEngine.stopRecording();
    expect(overdub).toHaveLength(1);
    expect(overdub[0].overdubLaneId).toBeDefined();

    const vocalsAfter = useDawStore.getState().tracks.find((t) => t.id === 'vocals')!;
    expect(vocalsAfter.takeLanes && vocalsAfter.takeLanes.length).toBeGreaterThanOrEqual(2);
    expect(vocalsAfter.takeLanesExpanded).toBe(true);
  });

  it('captures buffered 60s retrospective audio via commitRetrospectiveAudio and inserts it at the playhead', async () => {
    await dawEngine.init();
    await audioLogger.start(48000);
    const tone = makeSine(48000, 330, 48000, 0.5); // 1.0s
    audioLogger.pushInterleavedOrStereo(tone, tone);

    dawEngine.seek(2.0);
    const captured = await commitRetrospectiveAudio('guitar', 1);
    expect(captured).not.toBeNull();
    expect(captured!.trackId).toBe('guitar');
    expect(captured!.startTime).toBeCloseTo(2.0, 3);
    expect(captured!.duration).toBeGreaterThan(0.9);

    const guitar = useDawStore.getState().tracks.find((t) => t.id === 'guitar')!;
    expect(guitar.clips.some((c) => c.id === captured!.clipId)).toBe(true);
  });
});

describe('Phase 1: 2-Param S-Curve Fades, Auto-Crossfades, Folder Razor Edits & Swipe Comping', () => {
  beforeEach(() => {
    useDawStore.setState({
      tracks: [
        makeBaseTrack('master'),
        makeBaseTrack('drums-folder', {
          type: 'bus',
          clips: [{ id: 'f1', name: 'Folder', startTime: 0, offset: 0, duration: 8 }],
        }),
        makeBaseTrack('kick', {
          bus: { ...DEFAULT_BUS, outBus: 'drums-folder' },
          clips: [
            {
              id: 'k1',
              name: 'Kick',
              startTime: 0,
              offset: 0,
              duration: 8,
              fadeIn: 1,
              fadeOut: 1,
              warpMarkers: [
                { id: 'w1', timelineSec: 2, sourceSec: 2.1 },
                { id: 'w2', timelineSec: 6, sourceSec: 5.9 },
              ],
            },
          ],
        }),
        makeBaseTrack('lead', {
          clips: [
            { id: 't1-c', name: 'Take 1', url: '/take1.wav', startTime: 0, offset: 0, duration: 8, takeLaneId: 'lane-1' },
            { id: 't2-c', name: 'Take 2', url: '/take2.wav', startTime: 0, offset: 0, duration: 8, takeLaneId: 'lane-2' },
          ],
          takeLanes: [
            {
              id: 'lane-1',
              name: 'Take 1',
              clipIds: ['t1-c'],
              compRanges: [{ start: 0, end: 8 }],
            },
            {
              id: 'lane-2',
              name: 'Take 2',
              clipIds: ['t2-c'],
              compRanges: [],
            },
          ],
        }),
      ],
      takes: [
        {
          id: 'ai-take-2',
          url: '/ai-take-2.wav',
          name: 'Alt Vocal',
          createdAt: Date.now(),
        } as unknown as NonNullable<ReturnType<typeof useDawStore.getState>['takes'][number]>,
      ],
      duration: 8,
      past: [],
      future: [],
    });
  });

  it('evaluates 2-param (shape, bend) S-curve fades accurately and detects auto-crossfades', () => {
    expect(evaluateFadeGain(0, 'linear', false, 0, 1)).toBeCloseTo(0, 6);
    expect(evaluateFadeGain(1, 'linear', false, 0, 1)).toBeCloseTo(1, 6);
    expect(evaluateFadeGain(0.5, 'linear', false, 0, 1)).toBeCloseTo(0.5, 4);

    // Pure S-curve (bend=1) is flatter near 0 and 1 than linear
    expect(evaluateFadeGain(0.2, 'linear', false, 0, 1)).toBeLessThan(0.2);
    expect(evaluateFadeGain(0.8, 'linear', false, 0, 1)).toBeGreaterThan(0.8);

    // Positive shape biases convex (higher at midpoint), negative shape biases concave (lower)
    const convex = evaluateFadeGain(0.5, 'linear', false, 0.8, 0);
    const concave = evaluateFadeGain(0.5, 'linear', false, -0.8, 0);
    expect(convex).toBeGreaterThan(0.5);
    expect(concave).toBeLessThan(0.5);

    // Auto-crossfade detection
    const laneClips: DAWClip[] = [
      { id: 'c1', name: 'A', startTime: 0, offset: 0, duration: 4 },
      { id: 'c2', name: 'B', startTime: 3.5, offset: 0, duration: 4 },
      { id: 'c3', name: 'Muted', startTime: 3.6, offset: 0, duration: 1, muted: true },
      { id: 'c4', name: 'C', startTime: 8.0, offset: 0, duration: 2 },
    ];
    const xfades = computeAutoCrossfades(laneClips);
    expect(xfades).toHaveLength(1);
    expect(xfades[0]).toEqual({
      leftClipId: 'c1',
      rightClipId: 'c2',
      startSec: 3.5,
      endSec: 4.0,
      durationSec: 0.5,
    });
  });

  it('rebases warpMarkers and clamps fades on carveClips and cascades folder razor edits to children', () => {
    const kick = useDawStore.getState().tracks.find((t) => t.id === 'kick')!;
    const carved = carveClips(kick.clips, 3, 5);
    expect(carved).toHaveLength(2);
    expect(carved[0].startTime).toBe(0);
    expect(carved[0].duration).toBe(3);
    expect(carved[0].warpMarkers?.map((m) => m.id)).toEqual(['w1']);
    expect(carved[1].startTime).toBe(5);
    expect(carved[1].duration).toBe(3);
    expect(carved[1].warpMarkers?.map((m) => m.id)).toEqual(['w2']);

    // Cascading folder carve cuts both folder and its child `kick`
    const nextTracks = carveTrackFolderClips(useDawStore.getState().tracks, 'drums-folder', 3, 5);
    const nextFolder = nextTracks.find((t) => t.id === 'drums-folder')!;
    const nextKick = nextTracks.find((t) => t.id === 'kick')!;
    expect(nextFolder.clips).toHaveLength(2);
    expect(nextKick.clips).toHaveLength(2);
    expect(nextKick.clips[0].duration).toBe(3);
    expect(nextKick.clips[1].startTime).toBe(5);
  });

  it('windows and splits full-length takes strictly onto compRanges with 15ms crossfades (zero double-play) and supports virtual takes', () => {
    // Promote Take 2 across [4..8] while Take 1 stays on [0..4]
    useDawStore.getState().promoteTakeLaneCompRange('lead', 'lane-2', { start: 4, end: 8 });
    const lead = useDawStore.getState().tracks.find((t) => t.id === 'lead')!;

    expect(lead.clips).toHaveLength(2);
    const c1 = lead.clips[0];
    const c2 = lead.clips[1];
    expect(c1.takeLaneId).toBe('lane-1');
    expect(c1.startTime).toBeCloseTo(0, 3);
    // Symmetric 15ms centered boundary crossfade at t=4.0: c1 ends at 4.0075, c2 starts at 3.9925
    expect(c1.duration).toBeCloseTo(4.0075, 4);
    expect(c1.fadeOut).toBeCloseTo(0.015, 4);
    expect(c1.fadeCurve).toBe('equalPower');

    expect(c2.takeLaneId).toBe('lane-2');
    expect(c2.startTime).toBeCloseTo(3.9925, 4);
    expect(c2.offset).toBeCloseTo(3.9925, 4);
    expect(c2.duration).toBeCloseTo(4.0075, 4);
    expect(c2.fadeIn).toBeCloseTo(0.015, 4);
    expect(c2.fadeCurve).toBe('equalPower');

    // Verify auto-crossfade overlap between c1 and c2 is strictly the 15ms boundary (zero full-length double-play!)
    const compXfades = computeAutoCrossfades(lead.clips);
    expect(compXfades).toHaveLength(1);
    expect(compXfades[0].durationSec).toBeCloseTo(0.015, 4);

    // Verify virtual take (`vtake-*`) comp promotion resolves URLs & binds `takeLaneId`
    useDawStore.setState((s) => ({
      tracks: [
        ...s.tracks,
        makeBaseTrack('vox-virtual', {
          originalUrl: '/orig-vox.wav',
          clips: [{ id: 'orig-c', name: 'Orig', url: '/orig-vox.wav', startTime: 0, offset: 0, duration: 8 }],
        }),
      ],
    }));

    useDawStore.getState().promoteTakeLaneCompRange(
      'vox-virtual',
      'vtake-ai-take-2',
      { start: 2, end: 6 },
      {
        lanes: [
          { id: 'vtake-org-vox-virtual', name: 'Original', clipIds: [], compRanges: [{ start: 0, end: 8 }] },
          { id: 'vtake-ai-take-2', name: 'Alt Vocal', clipIds: [], compRanges: [] },
        ],
        sourceUrls: {
          'vtake-org-vox-virtual': '/orig-vox.wav',
          'vtake-ai-take-2': '/ai-take-2.wav',
        },
      },
    );

    const vox = useDawStore.getState().tracks.find((t) => t.id === 'vox-virtual')!;
    expect(vox.clips).toHaveLength(3); // [0..2] orig, [2..6] alt, [6..8] orig (with 15ms boundary crossfades)
    expect(vox.clips[0].url).toBe('/orig-vox.wav');
    expect(vox.clips[0].takeLaneId).toBe('vtake-org-vox-virtual');
    expect(vox.clips[1].url).toBe('/ai-take-2.wav');
    expect(vox.clips[1].takeLaneId).toBe('vtake-ai-take-2');
    expect(vox.clips[1].startTime).toBeCloseTo(1.9925, 4);
    expect(vox.clips[1].duration).toBeCloseTo(4.015, 4);
    expect(vox.clips[2].url).toBe('/orig-vox.wav');
    expect(vox.clips[2].startTime).toBeCloseTo(5.9925, 4);
  });
});

describe('Phase 1: Exact RBJ Meter Curves (notch, bandpass, tilt)', () => {
  it('evaluates exact RBJ notch, bandpass, and complementary tilt EQ magnitude responses', () => {
    const notch: EqBand = { id: 'n1', label: 'N', enabled: true, type: 'notch', freq: 1000, gainDb: 0, q: 4 };
    expect(evaluateBandResponseDb(notch, 1000, 48000)).toBeLessThan(-30);
    expect(Math.abs(evaluateBandResponseDb(notch, 100, 48000))).toBeLessThan(0.5);
    expect(Math.abs(evaluateBandResponseDb(notch, 10000, 48000))).toBeLessThan(0.5);

    const bp: EqBand = { id: 'bp1', label: 'BP', enabled: true, type: 'bandpass', freq: 1000, gainDb: 0, q: 2 };
    expect(Math.abs(evaluateBandResponseDb(bp, 1000, 48000))).toBeLessThan(0.05);
    expect(evaluateBandResponseDb(bp, 100, 48000)).toBeLessThan(-15);
    expect(evaluateBandResponseDb(bp, 10000, 48000)).toBeLessThan(-15);

    const tilt: EqBand = { id: 't1', label: 'T', enabled: true, type: 'tilt', freq: 1000, gainDb: 6, q: 0.707 };
    expect(Math.abs(evaluateBandResponseDb(tilt, 1000, 48000))).toBeLessThan(0.5);
    expect(evaluateBandResponseDb(tilt, 10000, 48000)).toBeGreaterThan(2.0);
    expect(evaluateBandResponseDb(tilt, 100, 48000)).toBeLessThan(-2.0);
  });
});
