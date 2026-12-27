// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const DSP_DIST_DIR = path.dirname(nodeRequire.resolve('@rawchunks/dsp/engine.wasm'));
import { encodeWav as decodeEncodeWav, parseWav } from '@/lib/audio/decode';
import { clearMemoryAudioCaches, setCachedDecodedAudioBuffer } from '@/lib/audio/fetch';
import { encodeFlacLossless, encodeMp3Real } from '@/lib/daw/encode';
import { Engine, dawEngine, measureLoudness, normalizeBounceAudio } from '@/lib/daw/engine';
import { cloneTrackForRender } from '@/lib/daw/engine/render';
import { buildStrudelEvents } from '@/lib/daw/engine/synths';
import { resolveAudibleTracks } from '@/lib/daw/engine/graph';
import {
  COMP_MODE_MAP,
  DELAY_DIV_MAP,
  DRUM_VOICE_MAP,
  DspHost,
  EQ_CHANNEL_MODE_MAP,
  FILTER_KIND_MAP,
  MOD_MODE_MAP,
  MOD_SHAPE_MAP,
  SAT_MODE_MAP,
  automationNormToDb,
  automationNormToVolume,
  automationValueToNorm,
  encodeDeviceParams,
  encodeDrumVoice,
  scaleAutomationPoint,
  volumeToAutomationNorm,
} from '@/lib/daw/host';
import { filterAssistantDevices } from '@/components/daw/deck/assistant';
import {
  collectReturnedTakes,
  hasUnmergedLocalAudioEdits,
  resolveJobModelQuality,
} from '@/components/daw/editor/jobs';
import { encodeWav as interchangeEncodeWav } from '@/lib/daw/interchange';
import { serializeWclapState } from '@/lib/daw/wclap';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultAuxReturns,
  type DAWTrack,
} from '@/lib/daw/types';

function makeAudioBuffer(samplesL: Float32Array, samplesR?: Float32Array, sampleRate = 48000): AudioBuffer {
  const r = samplesR ?? samplesL;
  return {
    sampleRate,
    length: samplesL.length,
    duration: samplesL.length / sampleRate,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? samplesL : r),
  } as unknown as AudioBuffer;
}

function makeSine(freq: number, frames: number, amp = 0.35, sampleRate = 48000): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp;
  }
  return out;
}

const PLUGIN_SLUGS = [
  'align',
  'amp',
  'deess',
  'denoise',
  'mtrans',
  'phase',
  'sculptor',
  'space',
  'synth',
  'tuner',
  'vocoder',
] as const;

function installPublicDspFetch(): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let filePath: string | null = null;
    if (rawUrl.includes('engine.wasm')) {
      filePath = path.join(DSP_DIST_DIR, 'engine.wasm');
    } else if (rawUrl.includes('shelf.json')) {
      filePath = path.join(DSP_DIST_DIR, 'shelf.json');
    } else if (rawUrl.includes('hrir.bin')) {
      filePath = path.join(DSP_DIST_DIR, 'assets', 'hrir.bin');
    } else {
      const lower = rawUrl.toLowerCase();
      for (const slug of PLUGIN_SLUGS) {
        if (lower.includes(`/${slug}.wasm`) || lower.includes(`/${slug}-`) || lower.endsWith(`${slug}.wasm`)) {
          filePath = path.join(DSP_DIST_DIR, 'plugins', `${slug}.wasm`);
          break;
        }
      }
    }
    if (filePath && fs.existsSync(filePath)) {
      const buf = fs.readFileSync(filePath);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => ab,
        json: async () => JSON.parse(buf.toString('utf8')),
        text: async () => buf.toString('utf8'),
      } as unknown as Response;
    }
    return origFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

function decodeWavStats(ab: ArrayBuffer): {
  sampleRate: number;
  frames: number;
  peak: number;
  rms: number;
  zeroCrossings: number;
  left: Float32Array;
  right: Float32Array;
} {
  const parsed = parseWav(ab, { strict: false });
  if (!parsed) throw new Error('Invalid WAV output');
  const left = new Float32Array(parsed.totalFrames);
  const right = new Float32Array(parsed.totalFrames);
  let peak = 0;
  let sumSq = 0;
  let zeroCrossings = 0;
  for (let i = 0; i < parsed.totalFrames; i++) {
    const l = parsed.readSample(i, 0);
    const r = parsed.readSample(i, Math.min(1, parsed.channels - 1));
    left[i] = l;
    right[i] = r;
    const a = Math.max(Math.abs(l), Math.abs(r));
    if (a > peak) peak = a;
    sumSq += 0.5 * (l * l + r * r);
    if (i > 0 && ((left[i - 1] >= 0 && l < 0) || (left[i - 1] < 0 && l >= 0))) {
      zeroCrossings++;
    }
  }
  return {
    sampleRate: parsed.sampleRate,
    frames: parsed.totalFrames,
    peak,
    rms: Math.sqrt(sumSq / Math.max(1, parsed.totalFrames)),
    zeroCrossings,
    left,
    right,
  };
}

describe('Phase 0 Client DSP Contracts, Real WASM Bounce, BS.1770-4 & Store Lifecycle', () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    clearMemoryAudioCaches();
    restoreFetch = installPublicDspFetch();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    useDawStore.getState().resetDaw();
  });

  it('enforces exact 1:1 Rust enum maps, drum voice encoding, full 8-band EQ params, and unity automation scaling', () => {
    // 1. DELAY_DIV_MAP exact 16-entry match to dsp/src/math.rs
    expect(DELAY_DIV_MAP).toEqual({
      '1/64t': 0,
      '1/32': 1,
      '1/16t': 2,
      '1/16': 3,
      '1/8t': 4,
      '1/16d': 5,
      '1/8': 6,
      '1/4t': 7,
      '1/8d': 8,
      '1/4': 9,
      '1/2t': 10,
      '1/4d': 11,
      '1/2': 12,
      '1/1': 13,
      '2/1': 14,
      '4/1': 15,
    });
    expect(encodeDeviceParams('delay', { division: '1/8d' })[4]).toBe(8);
    expect(encodeDeviceParams('delay', { division: '1/4' })[4]).toBe(9);
    expect(encodeDeviceParams('modulator', { division: '1/16t' })[6]).toBe(2);

    // 2. MOD_MODE_MAP (with genuine Phaser = 2, ParamMod = 6) & MOD_SHAPE_MAP (snh != env)
    expect(MOD_MODE_MAP.chorus).toBe(0);
    expect(MOD_MODE_MAP.flanger).toBe(1);
    expect(MOD_MODE_MAP.phaser).toBe(2);
    expect(MOD_MODE_MAP.tremolo).toBe(3);
    expect(MOD_MODE_MAP.autopan).toBe(4);
    expect(MOD_MODE_MAP.lfo).toBe(5);
    expect(MOD_MODE_MAP.param).toBe(6);
    expect(MOD_SHAPE_MAP.snh).toBe(4);
    expect(MOD_SHAPE_MAP.env).toBe(5);
    expect(MOD_SHAPE_MAP.snh).not.toBe(MOD_SHAPE_MAP.env);
    expect(encodeDeviceParams('modulator', { mode: 'phaser', shape: 'snh' })).toMatchObject({ 4: 2, 3: 4 });

    // 3. SAT_MODE_MAP (tube != hardclip) & COMP_MODE_MAP (bus != multiband)
    expect(SAT_MODE_MAP.tube).toBe(2);
    expect(SAT_MODE_MAP.hardclip).toBe(6);
    expect(SAT_MODE_MAP.tube).not.toBe(SAT_MODE_MAP.hardclip);
    expect(COMP_MODE_MAP.bus).toBe(3);
    expect(COMP_MODE_MAP.multiband).toBe(4);
    expect(COMP_MODE_MAP.bus).not.toBe(COMP_MODE_MAP.multiband);
    expect(encodeDeviceParams('saturator', { mode: 'tube' })[2]).toBe(2);
    expect(encodeDeviceParams('comp', { mode: 'bus' })[8]).toBe(3);

    // 4. DRUM_VOICE_MAP: HI-HAT / hi-hat / hihat -> 2 (HiHat), NEVER falls back to Kick (0)
    expect(DRUM_VOICE_MAP['hi-hat']).toBe(2);
    expect(DRUM_VOICE_MAP.hihat).toBe(2);
    expect(encodeDrumVoice('HI-HAT')).toBe(2);
    expect(encodeDrumVoice('hi-hat')).toBe(2);
    expect(encodeDrumVoice('hihat')).toBe(2);
    expect(encodeDrumVoice('HI-HAT')).not.toBe(encodeDrumVoice('kick'));
    expect(encodeDrumVoice('unknown-exotic-perc')).toBe(14);
    expect(encodeDrumVoice('unknown-exotic-perc')).not.toBe(0);

    // 5. Full 8-band EQ params (hpfHz, Type, Mode M/S/L/R, DynRange, DynThreshold, DynSidechain)
    const eqEncoded = encodeDeviceParams('eq', {
      hpfHz: 85,
      b5Enabled: true,
      b5Freq: 2400,
      b5Gain: -3.5,
      b5Q: 2.2,
      b5Type: 'notch',
      b5Mode: 'side',
      b5DynRange: -4.5,
      b5DynThreshold: -24,
      b5DynSidechain: true,
      b8Type: 'highshelf',
      b8Mode: 'mid',
    });
    expect(eqEncoded[4]).toBe(85);
    expect(eqEncoded[50]).toBe(1);
    expect(eqEncoded[51]).toBe(2400);
    expect(eqEncoded[52]).toBe(-3.5);
    expect(eqEncoded[53]).toBe(2.2);
    expect(eqEncoded[54]).toBe(FILTER_KIND_MAP.notch);
    expect(eqEncoded[55]).toBe(EQ_CHANNEL_MODE_MAP.side);
    expect(eqEncoded[56]).toBe(-4.5);
    expect(eqEncoded[57]).toBe(-24);
    expect(eqEncoded[58]).toBe(1);
    expect(eqEncoded[84]).toBe(FILTER_KIND_MAP.highshelf);
    expect(eqEncoded[85]).toBe(EQ_CHANNEL_MODE_MAP.mid);

    // 6. Automation unit normalization: unity 1.0 == 0.5 norm == 0.0 dB (zero +3.74 dB boost!)
    expect(volumeToAutomationNorm(1.0)).toBeCloseTo(0.5, 6);
    expect(automationNormToVolume(0.5)).toBeCloseTo(1.0, 6);
    expect(automationNormToDb(0.5)).toBeCloseTo(0.0, 6);
    expect(scaleAutomationPoint('volume', 0.5)).toBeCloseTo(1.0, 6);
    expect(scaleAutomationPoint('volumeDb', 0.5)).toBeCloseTo(1.0, 6);
    expect(automationValueToNorm('volume', 1.0)).toBeCloseTo(0.5, 6);
    expect(automationValueToNorm('volumeDb', 0)).toBeCloseTo(0.5, 6);

    // 7. Single shared WAV encoder across decode.ts and interchange.ts
    expect(interchangeEncodeWav).toBe(decodeEncodeWav);

    // 8. Real telemetry cpuLoad ingestion
    const host = new DspHost();
    const buf = new ArrayBuffer(664 * 4);
    const view = new Float32Array(buf);
    view[4] = 48000;
    host.ingestTelemetryBuffer(buf, 1, 0.37);
    expect(host.getTelemetry().cpuLoad).toBeCloseTo(0.37, 4);
  });

  it('bounces synth-only and drum-only (HI-HAT vs Kick) tracks through real engine.wasm with non-silent WAV output', async () => {
    const synthTrack: DAWTrack = {
      id: 'synth-keys',
      name: 'Keys',
      type: 'pianoroll',
      color: '#00ccff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [],
      pianoRollNotes: [
        { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.9 },
        { id: 'n2', pitch: 'E4', midi: 64, startTime: 0, duration: 4, velocity: 0.85 },
        { id: 'n3', pitch: 'G4', midi: 67, startTime: 2, duration: 4, velocity: 0.85 },
      ],
    };

    const kickTrack: DAWTrack = {
      id: 'drums-kick',
      name: 'Kick',
      type: 'sequencer',
      color: '#ffaa00',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [],
      sequencerVoices: [
        {
          name: 'Kick',
          steps: [true, false, false, false, true, false, false, false, true, false, false, false, true, false, false, false],
          velocity: new Array(16).fill(0.95),
          muted: false,
        },
      ],
    };

    const hatTrack: DAWTrack = {
      ...structuredClone(kickTrack),
      id: 'drums-hat',
      name: 'Hi-Hat',
      sequencerVoices: [
        {
          name: 'HI-HAT',
          steps: [true, false, true, false, true, false, true, false, true, false, true, false, true, false, true, false],
          velocity: new Array(16).fill(0.95),
          muted: false,
        },
      ],
    };

    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#ffffff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [],
    };

    const host = new DspHost();
    const engine = new Engine(true, false, {
      getState: () => ({
        tracks: [masterTrack, synthTrack, kickTrack, hatTrack],
        takes: [],
        duration: 2,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    }, host);

    // 1. Synth-only bounce
    const synthBlob = await engine.render(['master', 'synth-keys'], 0.8, false, 0);
    const synthStats = decodeWavStats(await synthBlob.arrayBuffer());
    expect(synthStats.frames).toBeGreaterThan(30000);
    expect(synthStats.peak).toBeGreaterThan(0.05);
    expect(synthStats.rms).toBeGreaterThan(0.01);

    // 2. Kick-only vs HI-HAT-only bounce: HI-HAT must have vastly higher zero-crossing rate than Kick
    const kickBlob = await engine.render(['master', 'drums-kick'], 0.6, false, 0);
    const hatBlob = await engine.render(['master', 'drums-hat'], 0.6, false, 0);
    const kickStats = decodeWavStats(await kickBlob.arrayBuffer());
    const hatStats = decodeWavStats(await hatBlob.arrayBuffer());
    expect(kickStats.peak).toBeGreaterThan(0.05);
    expect(hatStats.peak).toBeGreaterThan(0.02);
    expect(hatStats.zeroCrossings).toBeGreaterThan(kickStats.zeroCrossings * 3);
  });

  it('bounces track EQ/WCLAP + Master EQ/Limiter differently from dry mode and measures/normalizes real BS.1770-4 LUFS & 4x True-Peak', async () => {
    const sr = 48000;
    const frames = sr; // 1.0s
    const toneL = makeSine(1000, frames, 0.25, sr);
    const toneR = makeSine(1000, frames, 0.25, sr);
    const clipUrl = 'https://cdn.test/bounce-tone.wav';
    setCachedDecodedAudioBuffer(clipUrl, makeAudioBuffer(toneL, toneR, sr));

    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#ffffff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        {
          id: 'wclap-deess-1',
          kind: 'wclap',
          name: 'De-Ess',
          pluginId: 'space.rawchunks.deess',
          enabled: true,
          params: { 0: -24, 1: 8, 2: 6800, 3: 1.6, 5: 0, 6: 0 },
        },
        {
          id: 'master-eq-1',
          kind: 'eq',
          name: 'Master EQ',
          enabled: true,
          params: { b3Freq: 1000, b3Gain: 6, b3On: true },
        },
        {
          id: 'master-lim-1',
          kind: 'limiter',
          name: 'Master Limiter',
          enabled: true,
          params: { ceilDb: -6, driveDb: 12, releaseMs: 120, lookaheadMs: 2.0 },
        },
      ],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [{ id: 'clip-master', name: 'Tone', url: clipUrl, startTime: 0, offset: 0, duration: 1.0 }],
    };

    const host = new DspHost();
    const engine = new Engine(true, false, {
      getState: () => ({
        tracks: [masterTrack],
        takes: [],
        duration: 1.0,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    }, host);

    const wetBlob = await engine.render(['master'], 1.0, true, 0);
    const dryBlob = await engine.render(['master'], 1.0, true, 0, { dry: true });
    const wetStats = decodeWavStats(await wetBlob.arrayBuffer());
    const dryStats = decodeWavStats(await dryBlob.arrayBuffer());

    // Dry preserves original -12 dBFS (0.25) peak; wet is boosted + limited at -6 dBFS (~0.501)
    expect(dryStats.peak).toBeCloseTo(0.25, 2);
    expect(wetStats.peak).toBeGreaterThan(0.35);
    expect(wetStats.peak).toBeLessThanOrEqual(0.54);

    // Real BS.1770-4 LUFS & 4x True-Peak on calibrated 1 kHz stereo sine at 0.1 amplitude (-20 dBFS peak):
    // Per EBU Tech 3341 / BS.1770-4, dual-channel (L+R summed) -20 dBFS 1 kHz sine = -20.04 LUFS & -20.0 dBTP
    const calL = makeSine(1000, sr, 0.1, sr);
    const calR = makeSine(1000, sr, 0.1, sr);
    const measured = await measureLoudness([calL, calR], sr);
    expect(measured.lufsIntegrated).toBeGreaterThan(-20.4);
    expect(measured.lufsIntegrated).toBeLessThan(-19.7);
    expect(measured.truePeakDbTp).toBeCloseTo(-20.0, 1);

    // Normalize to -14 LUFS with -1 dBTP true-peak ceiling
    const normLufs = await normalizeBounceAudio([calL, calR], sr, 'lufs14', {
      targetLufs: -14,
      ceilingDbTp: -1,
    });
    expect(normLufs.lufsIntegrated).toBeGreaterThan(-14.4);
    expect(normLufs.lufsIntegrated).toBeLessThan(-13.6);
    expect(normLufs.truePeakDbTp).toBeLessThanOrEqual(-0.9);
    expect(normLufs.gainDb).toBeGreaterThan(5.5);

    // Normalize to -1 dBTP peak
    const normPeak = await normalizeBounceAudio([calL, calR], sr, 'peak', { ceilingDbTp: -1 });
    expect(normPeak.truePeakDbTp).toBeCloseTo(-1.0, 1);
  });

  it('hydrates devices, buses, spatial, automationLanes, and modRoutes into host on WIP & project reload', () => {
    const store = useDawStore.getState();
    store.initProject('song-hydrate', 'Hydration Test', 30, 'https://cdn.test/master.wav');

    const devicesSpy = vi.spyOn(dawEngine, 'updateTrackDevices');
    const busSpy = vi.spyOn(dawEngine, 'updateTrackBus');
    const spatialSpy = vi.spyOn(dawEngine, 'updateTrackSpatial');
    const autoSpy = vi.spyOn(dawEngine, 'setAutomationLane');
    const modSpy = vi.spyOn(dawEngine, 'syncModRoutes');

    useDawStore.getState().hydrateWipSnapshot({
      songId: 'song-hydrate',
      automationLanes: [
        {
          id: 'lane-m-vol',
          trackId: 'master',
          param: 'volume',
          mode: 'read',
          visible: true,
          trimOffset: 0,
          points: [
            { id: 'p1', time: 0, value: 0.5 },
            { id: 'p2', time: 10, value: 0.4 },
          ],
        },
      ],
      modRoutes: [
        {
          id: 'mr-1',
          sourceTrackId: 'master',
          sourceId: 'lfo-1',
          targetTrackId: 'master',
          targetDeviceId: 'dev-filt',
          targetParam: 'cutoff',
          depth: 400,
        },
      ],
      trackEdits: {
        master: {
          volume: 0.9,
          pan: 0,
          muted: false,
          solo: false,
          devices: [
            {
              id: 'dev-filt',
              kind: 'filter',
              name: 'Filter',
              enabled: true,
              params: { cutoff: 1800, resonance: 1.5, mode: 'lowpass' },
            },
          ],
          bus: { ...DEFAULT_BUS, hpfHz: 60, width: 1.2 },
          spatial: { ...DEFAULT_SPATIAL, enabled: true, azimuth: 35 },
        },
      },
    });

    expect(devicesSpy).toHaveBeenCalledWith(
      'master',
      expect.arrayContaining([expect.objectContaining({ id: 'dev-filt', kind: 'filter' })]),
    );
    expect(busSpy).toHaveBeenCalledWith('master', expect.objectContaining({ hpfHz: 60, width: 1.2 }));
    expect(spatialSpy).toHaveBeenCalledWith('master', expect.objectContaining({ enabled: true, azimuth: 35 }));
    expect(autoSpy).toHaveBeenCalledWith(expect.objectContaining({ trackId: 'master', param: 'volume' }));
    expect(modSpy).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'mr-1', targetParam: 'cutoff' })]),
      expect.any(Array),
    );

    // Project session reload also hydrates all subsystems
    devicesSpy.mockClear();
    busSpy.mockClear();
    spatialSpy.mockClear();
    autoSpy.mockClear();
    modSpy.mockClear();

    const savedState = useDawStore.getState();
    useDawStore.getState().initProject('song-hydrate', 'Hydration Test', 30, 'https://cdn.test/master.wav', {
      takes: [],
      commits: [],
      stems: [],
      session: {
        tracks: structuredClone(savedState.tracks),
        operations: [],
        automationLanes: structuredClone(savedState.automationLanes),
        modRoutes: structuredClone(savedState.modRoutes),
      } as any,
    });

    expect(devicesSpy).toHaveBeenCalledWith(
      'master',
      expect.arrayContaining([expect.objectContaining({ id: 'dev-filt' })]),
    );
    expect(busSpy).toHaveBeenCalledWith('master', expect.objectContaining({ hpfHz: 60 }));
    expect(spatialSpy).toHaveBeenCalledWith('master', expect.objectContaining({ enabled: true, azimuth: 35 }));
    expect(autoSpy).toHaveBeenCalledWith(expect.objectContaining({ trackId: 'master', param: 'volume' }));
    expect(modSpy).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'mr-1' })]),
      expect.any(Array),
    );

    devicesSpy.mockRestore();
    busSpy.mockRestore();
    spatialSpy.mockRestore();
    autoSpy.mockRestore();
    modSpy.mockRestore();
  });

  it('fixes Master Mute without unmuting unmodified ORG stems, supports full-chain A/B bypass, and distinguishes overlay vs replace paste', () => {
    const master: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#fff',
      volume: 1,
      pan: 0,
      muted: true,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: true, solo: false },
      fx: structuredClone(DEFAULT_FX),
      clips: [{ id: 'clip-master', name: 'Master', url: 'https://cdn.test/m.wav', startTime: 0, offset: 0, duration: 60 }],
    };
    const orgVocals: DAWTrack = {
      id: 'stem-vocals',
      name: 'Vocals',
      type: 'stem',
      color: '#0cf',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      activeVersionTakeId: 'ORG',
      clips: [{ id: 'clip-v', name: 'Vocals', url: 'https://cdn.test/v.wav', startTime: 0, offset: 0, duration: 60 }],
    };

    // 1. Master muted (no audition) -> Master summing bus IS genuinely muted (masterBusMuted=true),
    //    Master's own clip silent (masterMutedForOriginals=true)
    const mutedRes = resolveAudibleTracks(
      { tracks: [master, orgVocals], duration: 60 },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(mutedRes.masterBusMuted).toBe(true);
    expect(mutedRes.masterMutedForOriginals).toBe(true);
    expect(mutedRes.mutedByTrack.get('stem-vocals')).toBe(false);

    // 1b. Master muted + muted ORG vocals (default freshly-split state) -> complete silence
    const mutedAllRes = resolveAudibleTracks(
      {
        tracks: [master, { ...orgVocals, muted: true, mixer: { volume: 1, pan: 0, muted: true, solo: false } }],
        duration: 60,
      },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(mutedAllRes.masterBusMuted).toBe(true);
    expect(mutedAllRes.masterMutedForOriginals).toBe(true);
    expect(mutedAllRes.mutedByTrack.get('stem-vocals')).toBe(true);

    // 1c. Master unmuted + unmodified ORG vocals unmuted -> Master plays, ORG stem muted (zero overlap!)
    const unmutedMasterRes = resolveAudibleTracks(
      {
        tracks: [
          { ...master, muted: false, mixer: { volume: 1, pan: 0, muted: false, solo: false } },
          orgVocals,
        ],
        duration: 60,
      },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(unmutedMasterRes.masterBusMuted).toBe(false);
    expect(unmutedMasterRes.masterMutedForOriginals).toBe(false);
    expect(unmutedMasterRes.mutedByTrack.get('stem-vocals')).toBe(true);

    // 1d. Clicking a stem lane (auditionTrack) isolates ONLY that stem even when Master is muted
    const auditionRes = resolveAudibleTracks(
      { tracks: [master, orgVocals], duration: 60 },
      { auditionTrackId: 'stem-vocals', auditionLayerIds: null },
    );
    expect(auditionRes.masterBusMuted).toBe(false);
    expect(auditionRes.masterMutedForOriginals).toBe(true);
    expect(auditionRes.mutedByTrack.get('stem-vocals')).toBe(false);

    // 2. Child soloed while master unmuted -> masterBusMuted false (summing bus open), masterMutedForOriginals true
    const soloRes = resolveAudibleTracks(
      {
        tracks: [
          { ...master, muted: false, mixer: { volume: 1, pan: 0, muted: false, solo: false } },
          { ...orgVocals, solo: true, mixer: { volume: 1, pan: 0, muted: false, solo: true } },
        ],
        duration: 60,
      },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(soloRes.masterBusMuted).toBe(false);
    expect(soloRes.masterMutedForOriginals).toBe(true);
    expect(soloRes.mutedByTrack.get('stem-vocals')).toBe(false);

    // 3. Full-chain A/B bypass in DspHost bypasses ALL non-instrument FX + limiter + spatial + strip FX and restores on off
    const posted: Array<Record<string, unknown>> = [];
    const host = new DspHost();
    const fakePort = {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      onmessage: null,
    };
    (host as unknown as { workletNode: unknown; ready: boolean }).workletNode = { port: fakePort };
    (host as unknown as { ready: boolean }).ready = true;

    host.syncTrackDevices('master', [
      { id: 'master-eq', kind: 'eq', name: 'Master EQ', enabled: true, params: {} },
      { id: 'master-lim', kind: 'limiter', name: 'Master Limiter', enabled: true, params: { ceilDb: -0.2 } },
    ]);
    host.syncTrackDevices('track-1', [
      { id: 'fx-sat', kind: 'saturator', name: 'Sat', enabled: true, params: { drive: 0.7 } },
    ]);
    host.setTrackSpatial('track-1', { ...DEFAULT_SPATIAL, enabled: true, azimuth: 45 });
    host.setTrackBus('track-1', { ...DEFAULT_BUS, hpfHz: 120, width: 1.5, sendA: 0.4 });
    posted.length = 0;

    host.setAbCompare(true);
    const bypassOps = posted.flatMap((m) => (m.type === 'batch' ? (m.ops as Array<Record<string, unknown>>) : [m]));
    const bypassMsgs = bypassOps.filter((o) => o.type === 'device.bypass');
    // Must bypass canonical master-eq, master-lim, fx-sat, AND __spatial__ (zero phantom slots)
    expect(bypassMsgs.length).toBeGreaterThanOrEqual(4);
    expect(bypassMsgs.every((o) => o.bypassed === true)).toBe(true);
    const resetMixers = bypassOps.filter((o) => o.type === 'track.mixer');
    expect(resetMixers.some((o) => o.width === 1.0 && o.hpfHz === 0 && o.sendA === 0)).toBe(true);

    posted.length = 0;
    host.setAbCompare(false);
    const restoreOps = posted.flatMap((m) => (m.type === 'batch' ? (m.ops as Array<Record<string, unknown>>) : [m]));
    const restoreBypass = restoreOps.filter((o) => o.type === 'device.bypass');
    expect(restoreBypass.length).toBeGreaterThanOrEqual(4);
    expect(restoreBypass.every((o) => o.bypassed === false)).toBe(true);
    const restoreMixers = restoreOps.filter((o) => o.type === 'track.mixer');
    expect(restoreMixers.some((o) => o.width === 1.5 && o.hpfHz === 120 && o.sendA === 0.4)).toBe(true);

    // 4. pasteClipboard: overlay=false (Cmd+V) replaces on target track, overlay=true (Cmd+Shift+V) adds overlay track
    useDawStore.getState().initProject('song-paste', 'Paste Test', 60, 'https://cdn.test/m.wav');
    useDawStore.getState().setSelection({ start: 0, end: 10 });
    expect(useDawStore.getState().copySelection('master')).toBe(true);

    // Replace paste (overlay = false) at 20s -> still 1 track, master clips split & replaced at [20, 30]
    expect(useDawStore.getState().pasteClipboard(20, 'master', false)).toBe(true);
    let s = useDawStore.getState();
    expect(s.tracks).toHaveLength(1);
    expect(s.tracks[0].clips.length).toBeGreaterThanOrEqual(3);
    expect(s.tracks[0].clips.some((c) => c.startTime === 20 && c.offset === 0 && c.duration === 10)).toBe(true);

    // Overlay paste (overlay = true) at 35s -> adds a new mounted paste-* layer track
    expect(useDawStore.getState().pasteClipboard(35, 'master', true)).toBe(true);
    s = useDawStore.getState();
    expect(s.tracks).toHaveLength(2);
    expect(s.tracks[1].id.startsWith('paste-')).toBe(true);
  });

  it('routes qualityTier to turbo/base/sft, collects all batch takes, avoids bogus local source uploads for WCLAP/overlay takes, and filters WCLAP from Mix Assistant devices', () => {
    // 1. Canonical qualityTier -> modelQuality routing (fast->turbo, balanced->base, master->sft)
    expect(resolveJobModelQuality('remix', 'fast', 'base', ['turbo', 'sft', 'base'])).toBe('turbo');
    expect(resolveJobModelQuality('edit', 'balanced', 'turbo', ['turbo', 'sft', 'base'])).toBe('base');
    expect(resolveJobModelQuality('extend', 'master', 'turbo', ['turbo', 'sft', 'base'])).toBe('sft');
    expect(resolveJobModelQuality('lego', 'fast', 'turbo', ['base'])).toBe('base');
    expect(resolveJobModelQuality('complete', 'balanced', 'sft', ['base'])).toBe('base');
    expect(resolveJobModelQuality('extract', 'fast', 'turbo', ['base'])).toBe('base');

    // 1b. Multi-take batch collection preserves every unique take from data.take + data.takes[]
    const returned = collectReturnedTakes({
      take: { id: 'tk-1', url: 'https://cdn.test/1.wav', task: 'edit', createdAt: 1 } as any,
      takes: [
        { id: 'tk-1', url: 'https://cdn.test/1.wav', task: 'edit', createdAt: 1 } as any,
        { id: 'tk-2', url: 'https://cdn.test/2.wav', task: 'edit', createdAt: 2 } as any,
        { id: 'tk-3', url: 'https://cdn.test/3.wav', task: 'edit', createdAt: 3 } as any,
      ],
    });
    expect(returned.map((t) => t.id)).toEqual(['tk-1', 'tk-2', 'tk-3']);

    // 2. hasUnmergedLocalAudioEdits: WCLAP/EQ devices and unmodified server overlay takes MUST return false
    const masterWithPlugins: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#fff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        { id: 'd-eq', kind: 'eq', name: 'EQ', enabled: true, params: { b1Gain: 3 } },
        { id: 'd-wc', kind: 'wclap', name: 'Amp', pluginId: 'space.rawchunks.amp', enabled: true, params: { 0: 6 } },
      ],
      bus: { ...DEFAULT_BUS, hpfHz: 40, width: 1.2 },
      spatial: { ...DEFAULT_SPATIAL, enabled: true, azimuth: 20 },
      clips: [{ id: 'clip-master', name: 'Master', url: 'https://cdn.test/m.wav', startTime: 0, offset: 0, duration: 120 }],
    };
    const serverOverlayTake: DAWTrack = {
      id: 'tk-edit-1',
      activeTakeId: 'tk-edit-1',
      name: 'Take #1',
      type: 'sample',
      color: '#0cf',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mounted: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      clips: [{ id: 'clip-tk1', name: 'Take #1', url: 'https://cdn.test/tk1.wav', startTime: 10, origin: 10, offset: 0, duration: 15 }],
    };
    expect(
      hasUnmergedLocalAudioEdits(
        { tracks: [masterWithPlugins, serverOverlayTake], sectionEdits: [], duration: 120 },
        ['tk-edit-1'],
      ),
    ).toBe(false);

    // Genuine local edits MUST return true (paste layer, split master clip, or shifted overlay)
    const splitMaster: DAWTrack = {
      ...masterWithPlugins,
      clips: [
        { id: 'c1', name: 'Master', url: 'https://cdn.test/m.wav', startTime: 0, offset: 0, duration: 50 },
        { id: 'c2', name: 'Master', url: 'https://cdn.test/m.wav', startTime: 60, offset: 60, duration: 60 },
      ],
    };
    expect(
      hasUnmergedLocalAudioEdits({ tracks: [splitMaster], sectionEdits: [], duration: 120 }, []),
    ).toBe(true);

    const shiftedOverlay: DAWTrack = {
      ...serverOverlayTake,
      clips: [{ ...serverOverlayTake.clips[0], startTime: 25 }],
    };
    expect(
      hasUnmergedLocalAudioEdits(
        { tracks: [masterWithPlugins, shiftedOverlay], sectionEdits: [], duration: 120 },
        ['tk-edit-1'],
      ),
    ).toBe(true);

    // 3. Mix Assistant device filter preserves stock devices AND wclap telemetry (never strips plugins)
    const filtered = filterAssistantDevices([
      { id: 'd1', kind: 'eq', name: 'EQ', enabled: true, params: {} },
      { id: 'd2', kind: 'wclap', name: 'Amp', pluginId: 'space.rawchunks.amp', enabled: true, params: {} },
      { id: 'd3', kind: 'comp', name: 'Comp', enabled: true, params: {} },
      { id: 'd4', kind: 'wclap', name: 'Synth', pluginId: 'space.rawchunks.synth', enabled: true, params: {} },
      { id: 'd5', kind: 'limiter', name: 'Limiter', enabled: true, params: {} },
    ]);
    expect(filtered.map((d) => d.kind)).toEqual(['eq', 'wclap', 'comp', 'wclap', 'limiter']);
  });

  it('bounces clip fades/gain/pan/warp markers, Aux A/B returns, and freezes a Strudel pattern track cleanly', async () => {
    const restoreFetch = installPublicDspFetch();
    try {
      const sr = 48000;
      const frames = sr; // 1.0s
      const tone = makeSine(440, frames, 0.4, sr);
      const url = 'https://cdn.test/fades-aux.wav';
      setCachedDecodedAudioBuffer(url, makeAudioBuffer(tone, tone, sr));

      const auxReturns = createDefaultAuxReturns();
      auxReturns.a.gainDb = 0;
      auxReturns.a.devices = [
        { id: 'aux-rev', kind: 'reverb', name: 'Aux Reverb', enabled: true, params: { wet: 1.0, decay: 1.5 } },
      ];

      const audioTrack: DAWTrack = {
        id: 'trk-fades',
        name: 'Lead',
        type: 'stem',
        color: '#00ff88',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        bus: { ...DEFAULT_BUS, sendA: 0.6 },
        clips: [
          {
            id: 'c-faded',
            name: 'Lead',
            url,
            startTime: 0,
            offset: 0,
            duration: 1.0,
            fadeIn: 0.25,
            fadeOut: 0.25,
            fadeCurve: 'equalPower',
            gainDb: -3,
            pan: -0.5,
            warpMarkers: [
              { id: 'w0', timelineSec: 0, sourceSec: 0 },
              { id: 'w1', timelineSec: 1.0, sourceSec: 1.0 },
            ],
          },
        ],
      };

      const patternTrack: DAWTrack = {
        id: 'trk-pat',
        name: 'Pattern',
        type: 'strudel',
        instrumentKind: 'pattern',
        color: '#a855f7',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        patternCode: 'note("c3 e3 g3 b3").s("sawtooth").room(0.3)',
        strudelCode: 'note("c3 e3 g3 b3").s("sawtooth").room(0.3)',
        clips: [],
      };

      const engine = new Engine(true, false, {
        getState: () => ({
          tracks: [audioTrack, patternTrack],
          takes: [],
          duration: 4.0,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'trk-fades',
          auxReturns,
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      });

      const fadedBlob = await engine.render(['trk-fades'], 1.0, false, 0);
      const fadedStats = decodeWavStats(await fadedBlob.arrayBuffer());
      expect(fadedStats.peak).toBeGreaterThan(0.05);
      // Fade-in starts near silence in first 10ms vs full level at midpoint (0.5s)
      const headPeak = Math.max(...Array.from(fadedStats.left.subarray(0, 240)).map(Math.abs));
      const midPeak = Math.max(...Array.from(fadedStats.left.subarray(20000, 24000)).map(Math.abs));
      expect(headPeak).toBeLessThan(midPeak * 0.25);

      // Canonical store-backed freezeTrack / unfreezeTrack -> lossless pre-fader & master-isolated freeze
      let blobSeq = 0;
      const createUrlSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockImplementation(() => `blob:test-bounce-${++blobSeq}`);
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const renderPcmSpy = vi.spyOn(dawEngine, 'renderPcm').mockImplementation((ids, dur, start, opts) =>
        engine.renderPcm(ids, dur, start, opts),
      );
      const applyClipSpy = vi.spyOn(dawEngine, 'applyAudioBufferToClip').mockImplementation(
        async (_tid, clipId, buf) => ({
          clipId,
          url: `blob:test-bounce-${++blobSeq}`,
          duration: buf.duration,
          wavBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
        }),
      );
      const syncClipsSpy = vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
      const updateDevsSpy = vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
      const scheduleSpy = vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
      try {
        useDawStore.setState({
          tracks: [
            {
              id: 'master',
              name: 'Master',
              type: 'master',
              color: '#ffffff',
              volume: 1,
              pan: 0,
              muted: true, // Master muted MUST NOT silence frozen clip!
              solo: false,
              fx: structuredClone(DEFAULT_FX),
              bus: { ...DEFAULT_BUS },
              devices: [],
              clips: [],
            },
            audioTrack,
            {
              ...patternTrack,
              devices: [
                { id: 'pat-eq', kind: 'eq', name: 'EQ', enabled: true, bypassed: false, params: {} },
              ],
            },
          ],
          duration: 4.0,
          bpm: 120,
          timeSignature: [4, 4],
          auxReturns,
        });

        const froze = await useDawStore.getState().freezeTrack('trk-pat');
        expect(froze).toBe(true);
        const frozenTrack = useDawStore.getState().tracks.find((t) => t.id === 'trk-pat')!;
        expect(frozenTrack.frozen).toBeDefined();
        expect(frozenTrack.clips).toHaveLength(1);
        expect(frozenTrack.clips[0].duration).toBeGreaterThan(1.5);
        expect(frozenTrack.clips[0].buffer!.length).toBeGreaterThan(48000);
        expect(frozenTrack.devices?.every((d) => d.bypassed)).toBe(true);

        const unfroze = await useDawStore.getState().unfreezeTrack('trk-pat');
        expect(unfroze).toBe(true);
        const restoredTrack = useDawStore.getState().tracks.find((t) => t.id === 'trk-pat')!;
        expect(restoredTrack.frozen).toBeUndefined();
        expect(restoredTrack.clips).toHaveLength(0);
        expect(restoredTrack.devices?.[0]?.bypassed).toBe(false);
        expect(revokeUrlSpy).toHaveBeenCalled();
      } finally {
        renderPcmSpy.mockRestore();
        applyClipSpy.mockRestore();
        syncClipsSpy.mockRestore();
        updateDevsSpy.mockRestore();
        scheduleSpy.mockRestore();
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      }
    } finally {
      restoreFetch();
      clearMemoryAudioCaches();
    }
  });

  it('honors non-4/4 Strudel meter clock (3/4 & 6/8 = 1.5s/bar at 120 BPM) and true .speed(-1) reverse audio playback without mirroring onset timestamps', async () => {
    // 1. Non-4/4 meter clock: 3/4 and 6/8 at 120 BPM => 1.5s per bar (NOT hardcoded 2.0s)
    const waltz = buildStrudelEvents("s('bd sd hh')", 120, 3.0, { timeSignature: [3, 4] });
    expect(waltz.drumHits.slice(0, 6).map((d) => Number((d.startSec ?? 0).toFixed(3)))).toEqual([0, 0.5, 1, 1.5, 2, 2.5]);

    const compound68 = buildStrudelEvents("s('bd sd hh')", 120, 3.0, { timeSignature: [6, 8] });
    expect(compound68.drumHits.slice(0, 6).map((d) => Number((d.startSec ?? 0).toFixed(3)))).toEqual([0, 0.5, 1, 1.5, 2, 2.5]);

    // 2. .speed(-1) preserves forward onset timestamps AND flags reversed: true (never mirrors like .rev())
    const revEvents = buildStrudelEvents("s('bd sd hh cp').speed(-1)", 120, 2.0, {
      timeSignature: [4, 4],
    });
    expect(
      revEvents.drumHits.slice(0, 4).map((d) => ({
        voice: d.voice,
        time: Number((d.startSec ?? 0).toFixed(2)),
        reversed: d.reversed,
      })),
    ).toEqual([
      { voice: 'bd', time: 0, reversed: true },
      { voice: 'sd', time: 0.5, reversed: true },
      { voice: 'hh', time: 1, reversed: true },
      { voice: 'cp', time: 1.5, reversed: true },
    ]);

    // 3. Real engine.wasm offline bounce: forward snare decays (head > tail), .speed(-1) swells (tail > head)
    const restoreFetch = installPublicDspFetch();
    try {
      const renderStrudel = async (code: string) => {
        const track: DAWTrack = {
          id: 'trk-rev-test',
          name: 'Strudel',
          type: 'strudel',
          instrumentKind: 'pattern',
          color: '#a855f7',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1, pan: 0, muted: false, solo: false },
          fx: structuredClone(DEFAULT_FX),
          bus: { ...DEFAULT_BUS },
          devices: [],
          patternCode: code,
          strudelCode: code,
          clips: [],
        };
        const eng = new Engine(true, false, {
          getState: () => ({
            tracks: [track],
            takes: [],
            duration: 1.0,
            bpm: 120,
            timeSignature: [4, 4],
            originals: [],
            sectionEdits: [],
            selectedTrackId: track.id,
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        });
        return eng.renderPcm([track.id], 0.5, 0, { sampleRate: 48000 });
      };

      const rmsRange = (arr: Float32Array, s0: number, s1: number) => {
        let sum = 0;
        const n = Math.max(1, s1 - s0);
        for (let i = s0; i < s1 && i < arr.length; i++) sum += arr[i] * arr[i];
        return Math.sqrt(sum / n);
      };

      const fwd = await renderStrudel("s('sd ~ ~ ~')");
      const rev = await renderStrudel("s('sd ~ ~ ~').speed(-1)");
      const fwdHead = rmsRange(fwd.channels[0], 0, 4800); // 0..100ms
      const fwdTail = rmsRange(fwd.channels[0], 16800, 24000); // 350..500ms
      const revHead = rmsRange(rev.channels[0], 0, 4800); // 0..100ms
      const revTail = rmsRange(rev.channels[0], 16800, 24000); // 350..500ms

      expect(fwdHead).toBeGreaterThan(0.05);
      expect(fwdHead).toBeGreaterThan(fwdTail * 2);
      expect(revTail).toBeGreaterThan(0.05);
      expect(revTail).toBeGreaterThan(revHead * 2);
    } finally {
      restoreFetch();
      clearMemoryAudioCaches();
    }
  });

  it('proves real isolated WCLAP De-Ess gain reduction, Aux-return Orbit space.wasm + hrir.bin, clap.state restore, single makeupGain, and pure-Rust FLAC/MP3 encoding', async () => {
    const sr = 48000;
    const frames = sr; // 1.0s
    const toneL = makeSine(6800, frames, 0.5, sr);
    const toneR = makeSine(6800, frames, 0.5, sr);
    const clipUrl = 'https://cdn.test/wclap-parity-tone.wav';
    setCachedDecodedAudioBuffer(clipUrl, makeAudioBuffer(toneL, toneR, sr));

    // 1. Isolated WCLAP De-Ess test (NO Master EQ / Limiter boost!) proves real gain reduction
    //    and proves numeric CLAP param 0=-36 does NOT collide with External.mix (which previously zeroed audio!)
    const deessTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#ffffff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        {
          id: 'wclap-deess-iso',
          kind: 'wclap',
          name: 'De-Ess',
          pluginId: 'space.rawchunks.deess',
          enabled: true,
          params: { 0: -36, 1: 12, 2: 6800, 3: 1.5, 4: 0.5, 5: 0, 6: 0 },
        },
      ],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [{ id: 'clip-iso', name: 'Tone', url: clipUrl, startTime: 0, offset: 0, duration: 1.0 }],
    };

    const engine = new Engine(true, false, {
      getState: () => ({
        tracks: [deessTrack],
        takes: [],
        duration: 1.0,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });

    const dryStats = decodeWavStats(await (await engine.render(['master'], 1.0, true, 0, { dry: true })).arrayBuffer());
    const wetStats = decodeWavStats(await (await engine.render(['master'], 1.0, true, 0)).arrayBuffer());
    expect(dryStats.rms).toBeGreaterThan(0.3);
    expect(wetStats.rms).toBeGreaterThan(0.02);
    const grDb = 20 * Math.log10(dryStats.rms / wetStats.rms);
    expect(grDb).toBeGreaterThan(3.0);

    // 2. clap.state (stateBase64) restoration during offline bounce with empty params: {}
    const deessWasmPath = path.join(DSP_DIST_DIR, 'plugins', 'deess.wasm');
    const deessBytes = fs.readFileSync(deessWasmPath);
    const deessAb = deessBytes.buffer.slice(deessBytes.byteOffset, deessBytes.byteOffset + deessBytes.byteLength);
    const savedStateB64 = await serializeWclapState(
      deessAb,
      { 0: -36, 1: 12, 2: 6800, 3: 1.5, 4: 0.5, 5: 0, 6: 0 },
      sr,
    );
    expect(savedStateB64).toBeTruthy();

    const stateOnlyTrack: DAWTrack = {
      ...structuredClone(deessTrack),
      devices: [
        {
          id: 'wclap-deess-state',
          kind: 'wclap',
          name: 'De-Ess',
          pluginId: 'space.rawchunks.deess',
          enabled: true,
          params: {},
          stateBase64: savedStateB64!,
        },
      ],
    };
    const stateEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [stateOnlyTrack],
        takes: [],
        duration: 1.0,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const stateStats = decodeWavStats(await (await stateEngine.render(['master'], 1.0, true, 0)).arrayBuffer());
    expect(stateStats.rms).toBeCloseTo(wetStats.rms, 2);

    // 3. Aux Return WCLAP (Orbit space.wasm + BLAKE3-verified hrir.bin) adds measurable room tail after a 0.25s burst
    const burstL = new Float32Array(sr);
    for (let i = 0; i < sr / 4; i++) {
      burstL[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.4;
    }
    const burstUrl = 'https://cdn.test/aux-wclap-burst.wav';
    setCachedDecodedAudioBuffer(burstUrl, makeAudioBuffer(burstL, burstL, sr));
    const auxReturns = createDefaultAuxReturns();
    auxReturns.a.gainDb = 0;
    auxReturns.a.devices = [
      {
        id: 'aux-wclap-space',
        kind: 'wclap',
        name: 'Orbit',
        pluginId: 'space.rawchunks.space',
        enabled: true,
        params: { 0: 45, 1: 15, 2: 1.5, 3: 0.3, 4: 0, 5: 0.9, 6: 0, 7: 1.0 },
      },
    ];
    const auxSendTrack: DAWTrack = {
      id: 'trk-send',
      name: 'Send Lead',
      type: 'stem',
      color: '#00ff88',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      bus: { ...DEFAULT_BUS, sendA: 0.9 },
      clips: [{ id: 'clip-burst', name: 'Burst', url: burstUrl, startTime: 0, offset: 0, duration: 1.0 }],
    };
    const auxEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [auxSendTrack],
        takes: [],
        duration: 1.0,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'trk-send',
        auxReturns,
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const auxWet = decodeWavStats(await (await auxEngine.render(['trk-send'], 1.0, false, 0)).arrayBuffer());
    const auxDry = decodeWavStats(await (await auxEngine.render(['trk-send'], 1.0, false, 0, { dry: true })).arrayBuffer());
    // Early-reflection room tail region [0.265s..0.305s]: dry burst is silent (0), wet Orbit room tail is strongly audible
    const dryTailPeak = Math.max(...Array.from(auxDry.left.subarray(Math.round(sr * 0.265), Math.round(sr * 0.305))).map(Math.abs));
    const wetTailPeak = Math.max(...Array.from(auxWet.left.subarray(Math.round(sr * 0.265), Math.round(sr * 0.305))).map(Math.abs));
    expect(dryTailPeak).toBeLessThan(1e-4);
    expect(wetTailPeak).toBeGreaterThan(0.01);

    // 4. Take makeupGain applies ONCE (2x amplitude = +6 dB, never squared 4x!)
    const refMasterL = makeSine(440, sr / 2, 0.4, sr);
    const refMasterUrl = 'https://cdn.test/makeup-master.wav';
    setCachedDecodedAudioBuffer(refMasterUrl, makeAudioBuffer(refMasterL, refMasterL, sr));
    const quietL = makeSine(440, sr / 2, 0.2, sr);
    const quietUrl = 'https://cdn.test/makeup-quiet.wav';
    setCachedDecodedAudioBuffer(quietUrl, makeAudioBuffer(quietL, quietL, sr));
    const refMasterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#ffffff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      clips: [{ id: 'clip-master', name: 'Master', url: refMasterUrl, startTime: 0, offset: 0, duration: 0.5 }],
    };
    const makeupTrack: DAWTrack = {
      id: 'tk-mg',
      name: 'Take Makeup',
      type: 'stem',
      color: '#ffaa00',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      activeTakeId: 'tk-mg',
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      clips: [{ id: 'clip-mg', name: 'Quiet', url: quietUrl, startTime: 0, offset: 0, duration: 0.5 }],
    };
    const makeupEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [refMasterTrack, makeupTrack],
        takes: [{ id: 'tk-mg', url: quietUrl } as any],
        duration: 0.5,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'tk-mg',
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const mgStats = decodeWavStats(await (await makeupEngine.render(['tk-mg'], 0.5, false, 0, { dry: true })).arrayBuffer());
    // computeMakeupGain(0.2 vs 0.4) == 2.0 -> applied ONCE gives peak 0.40 (if squared it would be 0.80!)
    expect(mgStats.peak).toBeGreaterThan(0.36);
    expect(mgStats.peak).toBeLessThan(0.44);

    // 5. Pure-Rust clean-room FLAC 24-bit & MP3 320kbps encoding via @rawchunks/dsp WASM (zero LGPL)
    const flac = await encodeFlacLossless([toneL, toneR], sr, 24);
    expect(String.fromCharCode(...flac.bytes.subarray(0, 4))).toBe('fLaC');
    expect(flac.bytes.byteLength).toBeGreaterThan(1000);

    const mp3Blob = await encodeMp3Real([toneL, toneR], sr, 320);
    expect(mp3Blob.type).toBe('audio/mpeg');
    const mp3Bytes = new Uint8Array(await mp3Blob.arrayBuffer());
    expect(mp3Bytes.byteLength).toBeGreaterThan(10_000);
    // MPEG-1 Layer III frame sync (0xFF 0xFB) & Xing/Info gapless header present
    expect(mp3Bytes[0]).toBe(0xff);
    expect((mp3Bytes[1] & 0xe0)).toBe(0xe0);
    const mp3Ascii = new TextDecoder('latin1').decode(mp3Bytes.subarray(0, 512));
    expect(mp3Ascii.includes('Info') || mp3Ascii.includes('Xing')).toBe(true);
  });

  it('clones and renders recorded/retrospective tracks with non-cloneable clip.buffer and takeLanes without DataCloneError', async () => {
    const sr = 48000;
    const frames = sr / 2; // 0.5s
    const recL = makeSine(440, frames, 0.4, sr);
    const recR = makeSine(440, frames, 0.4, sr);
    const recordedBuf = makeAudioBuffer(recL, recR, sr);
    const retroL = makeSine(220, frames, 0.3, sr);
    const retroBuf = makeAudioBuffer(retroL, retroL, sr);

    // Confirm raw structuredClone rejects these AudioBuffer-like objects (matching real browser AudioBuffer)
    expect(() => structuredClone(recordedBuf)).toThrow();
    expect(() => structuredClone(retroBuf)).toThrow();

    const recordedTrack: DAWTrack = {
      id: 'trk-rec',
      name: 'Mic Recording',
      type: 'sample',
      color: '#ff5500',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...DEFAULT_BUS, sidechainSource: 'trk-retro-dep' },
      spatial: { ...DEFAULT_SPATIAL },
      takeLanes: [
        {
          id: 'lane-1',
          name: 'Take 1',
          clipIds: ['clip-rec'],
          compRanges: [{ start: 0, end: 0.5 }],
          sourceClips: [
            {
              id: 'clip-rec',
              name: 'Take 1',
              url: 'blob:recorded-mic-take',
              startTime: 0,
              offset: 0,
              duration: 0.5,
              buffer: recordedBuf,
            } as unknown as Omit<DAWTrack['clips'][number], 'buffer'>,
          ],
        },
      ],
      clips: [
        {
          id: 'clip-rec',
          name: 'Rec 1',
          url: 'blob:recorded-mic-take',
          startTime: 0,
          offset: 0,
          duration: 0.5,
          buffer: recordedBuf,
        },
        {
          id: 'clip-muted-empty',
          name: 'Gap',
          url: '',
          startTime: 0.5,
          offset: 0,
          duration: 0.25,
          muted: true,
        },
      ],
    };

    const depTrack: DAWTrack = {
      id: 'trk-retro-dep',
      name: 'Retro Capture',
      type: 'sample',
      color: '#00ccff',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [
        {
          id: 'clip-retro',
          name: 'Capture 0.5s',
          url: 'blob:retrospective-capture',
          startTime: 0,
          offset: 0,
          duration: 0.5,
          buffer: retroBuf,
        },
      ],
    };

    // 1. Direct track-clone verification: preserves clip.buffer by index, strips takeLanes buffer, deep-clones metadata
    expect(() => structuredClone(recordedTrack)).toThrow();
    const cloned = cloneTrackForRender(recordedTrack);
    expect(cloned.clips[0].buffer).toBe(recordedBuf);
    expect(cloned.clips[1].buffer).toBeUndefined();
    expect((cloned.takeLanes?.[0]?.sourceClips?.[0] as { buffer?: unknown } | undefined)?.buffer).toBeUndefined();
    cloned.mixer!.volume = 0.25;
    expect(recordedTrack.mixer!.volume).toBe(1);

    // 2. End-to-end engine.render() with BOTH primary track & routing dependency track carrying non-cloneable clip.buffer
    const engine = new Engine(true, false, {
      getState: () => ({
        tracks: [recordedTrack, depTrack],
        takes: [],
        duration: 0.5,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'trk-rec',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });

    const renderedBlob = await engine.render(['trk-rec'], 0.5, false, 0);
    const stats = decodeWavStats(await renderedBlob.arrayBuffer());
    expect(stats.frames).toBeGreaterThan(20000);
    expect(stats.peak).toBeGreaterThan(0.3);
    expect(stats.rms).toBeGreaterThan(0.2);
    // Original clip buffers remain intact on source tracks
    expect(recordedTrack.clips[0].buffer).toBe(recordedBuf);
    expect(depTrack.clips[0].buffer).toBe(retroBuf);
  });
});
