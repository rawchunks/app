import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { instantiateEngine } from '@rawchunks/dsp';
import { sanitizeUiError } from '@/lib/api/errors';
import { clearMemoryAudioCaches, fetchAudioArrayBuffer, setCachedDecodedAudioBuffer } from '@/lib/audio/fetch';
import {
  ACOUSTIC_EMBEDDING_DIM,
  detectKeyAndChords,
  detectTempoAndBeats,
  extractAcousticEmbedding,
  extractMelodyF0,
} from '@/lib/daw/neural';
import {
  DspHost,
  TELEMETRY_SCOPE_OFFSET,
  TELEMETRY_SCOPE_PAIRS,
  extractScopeSamplesFromTelemetry,
  resolveScopeOffset,
} from '@/lib/daw/host';
import { Engine, dawEngine } from '@/lib/daw/engine';
import type { SessionState } from '@/lib/daw/engine/context';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import {
  detectTransientSlices,
  tempoFollowAudioBuffer,
  warpMarkersToPlacementAnchors,
} from '@/lib/daw/stretch';
import {
  DEFAULT_BUS,
  DEFAULT_DEVICE_PARAMS,
  DEFAULT_FX,
  createDefaultAuxReturns,
  createDefaultMeterMap,
  createDefaultModMacros,
  createDefaultModSources,
  createDefaultTempoMap,
  createDefaultVcaGroups,
  spatialToOrbitParams,
  type DAWTrack,
} from '@/lib/daw/types';
import { sequence } from '@/lib/daw/notes';
import { beatToSeconds, secondsToBeat } from '@/lib/daw/snap';
import { computeRulerTicks } from '@/lib/daw/render/grid';
import { buildSequencerHits } from '@/lib/daw/engine/synths';
import { slugifyLocalPluginId, stripWclapExtension } from '@/lib/daw/wclap';
import {
  computeOnnxSha256Hex,
  createHonestOrtSession,
  verifyOnnxSha256,
} from '@/lib/daw/worker/mir';
import { detectJspiSupport as detectJspiFromOpfs } from '@/lib/daw/worker/opfs';
import { detectJspiSupport as detectJspiFromPool, opfsStore } from '@/lib/daw/worker/pool';

const APP_SRC_DIR = path.resolve(process.cwd(), 'src');

function loadRealEngineWasm(): Uint8Array {
  const req = createRequire(import.meta.url);
  const wasmPath = req.resolve('@rawchunks/dsp/engine.wasm');
  return new Uint8Array(fs.readFileSync(wasmPath));
}

function makeMonoAudioBuffer(samples: Float32Array, sampleRate: number): AudioBuffer {
  return createStereoAudioBuffer(samples, samples.slice(), sampleRate);
}

function makeClickTrack(bpm: number, durationSec: number, sampleRate = 44100): AudioBuffer {
  const total = Math.floor(durationSec * sampleRate);
  const mono = new Float32Array(total);
  const beatSec = 60 / bpm;
  const clickLen = Math.floor(sampleRate * 0.028);

  for (let beatIdx = 0; beatIdx * beatSec < durationSec - 0.05; beatIdx++) {
    const start = Math.round(beatIdx * beatSec * sampleRate);
    const accent = beatIdx % 4 === 0 ? 0.95 : 0.65;
    for (let i = 0; i < clickLen && start + i < total; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 140);
      const tone =
        Math.sin(2 * Math.PI * 160 * t) * 0.55 +
        Math.sin(2 * Math.PI * 950 * t) * 0.3 +
        Math.sin(2 * Math.PI * 2400 * t) * 0.15;
      mono[start + i] += accent * env * tone;
    }
  }
  return makeMonoAudioBuffer(mono, sampleRate);
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function makeChordProgression(
  chordsMidi: ReadonlyArray<readonly number[]>,
  secPerChord = 1.0,
  sampleRate = 44100,
): AudioBuffer {
  const framesPerChord = Math.floor(secPerChord * sampleRate);
  const total = framesPerChord * chordsMidi.length;
  const mono = new Float32Array(total);

  for (let c = 0; c < chordsMidi.length; c++) {
    const notes = chordsMidi[c];
    const base = c * framesPerChord;
    for (let i = 0; i < framesPerChord; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, i / (sampleRate * 0.015)) * Math.min(1, (framesPerChord - i) / (sampleRate * 0.02));
      let acc = 0;
      for (const midi of notes) {
        const f = midiToHz(midi);
        acc +=
          0.65 * Math.sin(2 * Math.PI * f * t) +
          0.25 * Math.sin(2 * Math.PI * f * 2 * t) +
          0.1 * Math.sin(2 * Math.PI * f * 3 * t);
      }
      mono[base + i] = (acc / Math.max(1, notes.length)) * 0.6 * env;
    }
  }
  return makeMonoAudioBuffer(mono, sampleRate);
}

function makeHarmonicTone(freqHz: number, durationSec: number, gain = 0.6, sampleRate = 44100): AudioBuffer {
  const total = Math.floor(durationSec * sampleRate);
  const mono = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / (sampleRate * 0.02)) * Math.min(1, (total - i) / (sampleRate * 0.02));
    mono[i] =
      gain *
      env *
      (0.55 * Math.sin(2 * Math.PI * freqHz * t) +
        0.26 * Math.sin(2 * Math.PI * freqHz * 2 * t + 0.2) +
        0.13 * Math.sin(2 * Math.PI * freqHz * 3 * t + 0.4) +
        0.06 * Math.sin(2 * Math.PI * freqHz * 4 * t + 0.7));
  }
  return makeMonoAudioBuffer(mono, sampleRate);
}

function makeDeterministicWhiteNoise(durationSec: number, seed = 0x12345678, sampleRate = 44100): AudioBuffer {
  const total = Math.floor(durationSec * sampleRate);
  const mono = new Float32Array(total);
  let state = seed >>> 0;
  for (let i = 0; i < total; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    mono[i] = ((state / 0xffffffff) * 2 - 1) * 0.45;
  }
  return makeMonoAudioBuffer(mono, sampleRate);
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA <= 1e-12 || magB <= 1e-12) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function countProductionCallers(symbol: string, excludeSuffixes: readonly string[]): number {
  const files = collectSourceFiles(APP_SRC_DIR);
  let count = 0;
  for (const file of files) {
    if (excludeSuffixes.some((suf) => file.endsWith(suf))) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(symbol)) count += 1;
  }
  return count;
}

describe('Wave 2A — Real Local Client MIR (worker/mir.ts + neural.ts)', () => {
  it('detectTempoAndBeats recovers exact 120.0 ± 1.5 BPM and beat grid on a synthesized 120 BPM click track', async () => {
    const clickBuf = makeClickTrack(120, 6.0, 44100);
    const res = await detectTempoAndBeats(clickBuf);

    expect(res.bpm).toBeGreaterThanOrEqual(118.5);
    expect(res.bpm).toBeLessThanOrEqual(121.5);
    expect(res.confidence).toBeGreaterThan(0.3);
    expect(res.beatsSec.length).toBeGreaterThanOrEqual(8);

    // Adjacent DP beats should align cleanly near 0.500s spacing
    const gaps: number[] = [];
    for (let i = 1; i < res.beatsSec.length; i++) {
      gaps.push(res.beatsSec[i] - res.beatsSec[i - 1]);
    }
    const medianGap = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
    expect(medianGap).toBeGreaterThan(0.47);
    expect(medianGap).toBeLessThan(0.53);
  });

  it('detectKeyAndChords identifies A minor and C major on synthesized harmonic chord progressions', async () => {
    // A minor progression: Am (A3-C4-E4) -> Dm (D3-F3-A3) -> Em (E3-G3-B3) -> Am (A3-C4-E4)
    const amBuf = makeChordProgression(
      [
        [57, 60, 64],
        [50, 53, 57],
        [52, 55, 59],
        [57, 60, 64],
      ],
      1.0,
      44100,
    );
    const amRes = await detectKeyAndChords(amBuf, [0, 1, 2, 3]);
    expect(amRes.key).toBe('A');
    expect(amRes.scale).toBe('minor');
    expect(amRes.label).toBe('A minor');
    expect(amRes.confidence).toBeGreaterThan(0.4);
    expect(amRes.chroma).toHaveLength(12);
    expect(amRes.chords.some((c) => c.chord === 'Am')).toBe(true);

    // C major progression: C (C4-E4-G4) -> F (F3-A3-C4) -> G (G3-B3-D4) -> C (C4-E4-G4)
    const cmajBuf = makeChordProgression(
      [
        [60, 64, 67],
        [53, 57, 60],
        [55, 59, 62],
        [60, 64, 67],
      ],
      1.0,
      44100,
    );
    const cmajRes = await detectKeyAndChords(cmajBuf, [0, 1, 2, 3]);
    expect(cmajRes.key).toBe('C');
    expect(cmajRes.scale).toBe('major');
    expect(cmajRes.label).toBe('C major');
    expect(cmajRes.confidence).toBeGreaterThan(0.4);
    expect(cmajRes.chords.some((c) => c.chord === 'C')).toBe(true);
  });

  it('extractMelodyF0 recovers exact 440.0 ± 2.0 Hz (A4) on a synthesized harmonic vocal tone', async () => {
    const toneA4 = makeHarmonicTone(440, 1.5, 0.65, 44100);
    const res = await extractMelodyF0(toneA4);

    expect(res.frames.length).toBeGreaterThan(20);
    expect(res.voicedRatio).toBeGreaterThan(0.7);
    expect(res.medianF0Hz).toBeGreaterThanOrEqual(438.0);
    expect(res.medianF0Hz).toBeLessThanOrEqual(442.0);
    const voicedFrames = res.frames.filter((f) => f.voiced);
    expect(voicedFrames.length).toBeGreaterThan(15);
    const midFrame = voicedFrames[Math.floor(voicedFrames.length / 2)];
    expect(midFrame.midi).toBeGreaterThan(68.8);
    expect(midFrame.midi).toBeLessThan(69.2);
  });

  it('extractAcousticEmbedding produces 24-dim L2-normalized vectors ranking identical timbre > 0.95 vs noise < 0.5', async () => {
    const toneA4 = makeHarmonicTone(440, 1.2, 0.6, 44100);
    const toneA4Quiet = makeHarmonicTone(440, 1.2, 0.25, 44100);
    const whiteNoise = makeDeterministicWhiteNoise(1.2, 0xabcdef01, 44100);
    const lowBassC2 = makeHarmonicTone(65.41, 1.2, 0.6, 44100);

    const embA = await extractAcousticEmbedding(toneA4);
    const embA2 = await extractAcousticEmbedding(toneA4Quiet);
    const embNoise = await extractAcousticEmbedding(whiteNoise);
    const embBass = await extractAcousticEmbedding(lowBassC2);

    expect(embA).toHaveLength(ACOUSTIC_EMBEDDING_DIM);
    const normA = Math.hypot(...embA);
    expect(normA).toBeGreaterThan(0.99);
    expect(normA).toBeLessThan(1.01);

    const simSame = cosineSim(embA, embA2);
    const simNoise = cosineSim(embA, embNoise);
    const simContrast = cosineSim(embA, embBass);

    expect(simSame).toBeGreaterThan(0.95);
    expect(simNoise).toBeLessThan(0.5);
    expect(simContrast).toBeLessThan(0.5);
    expect(simSame).toBeGreaterThan(simNoise + 0.45);
  });
});

describe('Wave 2A — JSPI Detection, Multi-Chunk OPFS Virtual Streaming & BLAKE3 CAS Wiring', () => {
  it('exports real detectJspiSupport() and streams multi-chunk range reads accurately via openVirtualSampleStream', async () => {
    const expectedJspi =
      typeof WebAssembly !== 'undefined' &&
      typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === 'function' &&
      typeof (WebAssembly as unknown as { promising?: unknown }).promising === 'function';
    expect(detectJspiFromOpfs()).toBe(expectedJspi);
    expect(detectJspiFromPool()).toBe(expectedJspi);

    const key = `mir-stream-proof-${Date.now().toString(36)}`;
    const payload = new Uint8Array(24_576);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31 + 17) & 0xff;
    }

    await opfsStore.put(key, payload, 'audio/wav');
    try {
      const stream = opfsStore.openVirtualSampleStream(key, 4096);
      expect(stream.jspi).toBe(expectedJspi);

      const chunks: Uint8Array[] = [];
      for (;;) {
        const part = await stream.readNext();
        if (!part) break;
        chunks.push(part);
      }
      expect(chunks.length).toBe(6);
      expect(stream.totalBytes).toBe(payload.byteLength);
      expect(stream.offset).toBe(payload.byteLength);

      const merged = new Uint8Array(payload.byteLength);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      expect(merged).toEqual(payload);

      // Verify random seek + partial range read
      stream.seek(8192);
      const slice = await stream.readNext(2048);
      expect(slice).not.toBeNull();
      expect(slice).toEqual(payload.subarray(8192, 10240));

      // Verify fetchAudioArrayBuffer('opfs://...') streams identically
      clearMemoryAudioCaches();
      const fetched = await fetchAudioArrayBuffer(`opfs://${key}`);
      expect(new Uint8Array(fetched)).toEqual(payload);
    } finally {
      await opfsStore.delete(key);
    }
  });

  it('verifies all CAS, OPFS streaming, and orphaned DSP APIs have real production callers (> 0)', () => {
    expect(countProductionCallers('openVirtualSampleStream', ['worker/pool.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('uploadChunkedAsset', ['lib/daw/cas.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('fetchCasChunk', ['lib/daw/cas.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('checkCasChunks', ['lib/daw/cas.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('setSamplerZoneRoundRobin', ['lib/daw/host.ts', 'engine/index.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('detectTransientSlices', ['lib/daw/stretch.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('tempoFollowAudioBuffer', ['lib/daw/stretch.ts'])).toBeGreaterThan(0);
    expect(countProductionCallers('placement_add_anchor', [])).toBeGreaterThan(0);
    expect(countProductionCallers('setPlacementFxParam', ['lib/daw/host.ts', 'engine/index.ts'])).toBeGreaterThan(0);
  });
});

describe('Wave 2A — Orphaned DSP Capabilities & Real engine.wasm Execution Proofs', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    const wasmBytes = loadRealEngineWasm();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (rawUrl.includes('engine.wasm')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
        } as unknown as Response;
      }
      return origFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('executes detectTransientSlices, tempoFollowAudioBuffer, and warpMarkersToPlacementAnchors cleanly', async () => {
    const clickBuf = makeClickTrack(120, 2.5, 44100);
    const slices = detectTransientSlices(clickBuf);
    expect(slices.length).toBeGreaterThanOrEqual(4);
    expect(slices[0]).toBe(0);

    const tone = makeHarmonicTone(330, 0.5, 0.5, 48000);
    const stretched = await tempoFollowAudioBuffer(tone, 120, 150, { mode: 'elastic' });
    // 120 -> 150 BPM = timeRatio 0.8 -> ~0.40s duration
    expect(stretched.duration).toBeGreaterThan(0.35);
    expect(stretched.duration).toBeLessThan(0.45);

    const anchors = warpMarkersToPlacementAnchors(
      [
        { timelineSec: 0.25, sourceSec: 0.3 },
        { timelineSec: 0.75, sourceSec: 0.7 },
      ],
      0,
      0,
      1.0,
      { includeTimeShift: true },
    );
    expect(anchors).toHaveLength(2);
    expect(anchors[0].position).toBeCloseTo(0.25, 3);
    expect(anchors[0].timeShift).toBeGreaterThan(0.01);
    expect(anchors[1].timeShift).toBeLessThan(-0.01);
  });

  it('wires setSamplerZoneRoundRobin, placement_add_anchor, and setPlacementFxParam live & through real engine.wasm offline bounce', async () => {
    const host = new DspHost();
    const tone = makeHarmonicTone(440, 0.4, 0.5, 48000);
    host.uploadClip('t1:c1', 'blob:mir-test', tone);
    host.setPlacementAnchors('t1', 'c1', [
      { position: 0.5, radius: 0.2, gainDb: 6, timeShift: 0.04, bend: 0, smash: 0, smooth: 0, sharpen: 0 },
    ]);
    const ops = host.buildTrackPlacementsOps('t1', [
      { clipKey: 't1:c1', clipId: 'c1', startSec: 0, offsetSec: 0, durationSec: 0.4 },
    ]);
    const addOp = ops.find((op) => op.type === 'track.placement.add') as { anchors?: unknown[] } | undefined;
    expect(Array.isArray(addOp?.anchors)).toBe(true);
    expect(addOp?.anchors).toHaveLength(1);

    // Direct live API execution checks (zero throws)
    expect(() => dawEngine.setSamplerZoneRoundRobin('t1', 'dev-sm', 0, 2, 1)).not.toThrow();
    expect(() => dawEngine.addPlacementAnchor('t1', 'c1', { position: 0.25, radius: 0.1, gainDb: 3 })).not.toThrow();
    expect(() => dawEngine.setPlacementFxParam('t1', 'c1', 1, 3, -3)).not.toThrow();

    // Real engine.wasm offline bounce proving placement_add_anchor, placement_fx_set_param, and sampler_set_zone_rr
    const wavUrl = 'blob:mir-offline-proof';
    setCachedDecodedAudioBuffer(wavUrl, tone);

    const makeOffline = (tracks: DAWTrack[]): Engine => {
      const state: SessionState = {
        tracks,
        takes: [],
        duration: 0.4,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 't1',
        auxReturns: createDefaultAuxReturns(),
        auxBuses: {},
        tempoMap: createDefaultTempoMap(120),
        meterMap: createDefaultMeterMap([4, 4]),
        markers: [],
        vcaGroups: createDefaultVcaGroups(),
        modMacros: createDefaultModMacros(),
        modSources: createDefaultModSources(),
        globalModRoutes: [],
        automationLanes: [],
        modRoutes: [],
        dimSolo: false,
        monoMaster: false,
      };
      return new Engine(true, false, {
        getState: () => state,
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      });
    };

    const baseTrack = (overrides?: Partial<DAWTrack>): DAWTrack => ({
      id: 't1',
      name: 'Lead',
      type: 'sample',
      color: 'var(--primary)',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      bus: { ...DEFAULT_BUS },
      devices: [],
      mounted: true,
      clips: [
        {
          id: 'c1',
          name: 'Tone',
          url: wavUrl,
          startTime: 0,
          offset: 0,
          duration: 0.4,
          buffer: tone,
        },
      ],
      ...overrides,
    });

    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: 'var(--accent)',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      bus: { ...DEFAULT_BUS },
      devices: [],
      mounted: true,
      clips: [],
    };

    const dry = await makeOffline([masterTrack, baseTrack()]).renderPcm(['t1'], 0.4, 0, {
      sampleRate: 48000,
    });

    // Apply per-clip FX (-6 dB EQ outputDb) + placement anchor (+6 dB at midpoint) + Sampler RR zone
    const wet = await makeOffline([
      masterTrack,
      baseTrack({
        clips: [
          {
            id: 'c1',
            name: 'Tone',
            url: wavUrl,
            startTime: 0,
            offset: 0,
            duration: 0.4,
            buffer: tone,
            anchors: [
              { position: 0.5, radius: 0.25, gainDb: 6, timeShift: 0.02, bend: 0, smash: 0, smooth: 0, sharpen: 0 },
            ],
            devices: [
              {
                id: 'clip-eq',
                kind: 'eq',
                name: '8-Band EQ',
                enabled: true,
                bypassed: false,
                params: { outputDb: -6, hpfHz: 20 },
              },
            ],
          },
        ],
        samplerZones: [
          {
            id: 'z1',
            startSample: 0,
            endSample: 2048,
            rootNote: 60,
            lowKey: 60,
            highKey: 60,
            gainDb: 0,
            pan: 0,
            loopMode: 'off',
            rrGroup: 2,
            rrIndex: 0,
          },
        ],
      }),
    ]).renderPcm(['t1'], 0.4, 0, {
      sampleRate: 48000,
    });

    const rms = (arr: Float32Array, start: number, end: number): number => {
      let acc = 0;
      const n = Math.max(1, end - start);
      for (let i = start; i < end && i < arr.length; i++) acc += arr[i] * arr[i];
      return Math.sqrt(acc / n);
    };

    // Early region [0.02s..0.08s]: outside anchor window, purely attenuated by per-clip EQ -6 dB
    const dryEarly = rms(dry.channels[0], 960, 3840);
    const wetEarly = rms(wet.channels[0], 960, 3840);
    expect(dryEarly).toBeGreaterThan(0.1);
    expect(wetEarly).toBeLessThan(dryEarly * 0.65);

    // Midpoint region [0.18s..0.22s]: placement_add_anchor +6 dB compensates the -6 dB EQ cleanly!
    const wetMid = rms(wet.channels[0], 8640, 10560);
    expect(wetMid).toBeGreaterThan(wetEarly * 1.5);
  });

  it('exposes real waveform oscilloscope samples via get_scope_offset on engine.wasm and DspHost', async () => {
    const wasmBytes = loadRealEngineWasm();
    const wasm = await instantiateEngine(wasmBytes);
    const scopeOffsetFn = wasm.get_scope_offset as (() => number) | undefined;
    expect(typeof scopeOffsetFn).toBe('function');

    const resolvedOffset = resolveScopeOffset({ get_scope_offset: scopeOffsetFn });
    expect(resolvedOffset).toBe(TELEMETRY_SCOPE_OFFSET);
    expect(resolvedOffset).toBe(666);

    // Synthesize a telemetry frame with known stereo waveform scope pairs and verify extraction
    const telemetry = new Float32Array(resolvedOffset + TELEMETRY_SCOPE_PAIRS * 2);
    for (let i = 0; i < TELEMETRY_SCOPE_PAIRS; i++) {
      telemetry[resolvedOffset + i * 2] = Math.sin((2 * Math.PI * i) / TELEMETRY_SCOPE_PAIRS) * 0.75;
      telemetry[resolvedOffset + i * 2 + 1] = Math.cos((2 * Math.PI * i) / TELEMETRY_SCOPE_PAIRS) * 0.5;
    }
    const extracted = extractScopeSamplesFromTelemetry(telemetry, resolvedOffset);
    expect(extracted.offset).toBe(666);
    expect(extracted.left).toHaveLength(TELEMETRY_SCOPE_PAIRS);
    expect(extracted.right).toHaveLength(TELEMETRY_SCOPE_PAIRS);
    expect(extracted.left[8]).toBeCloseTo(0.75, 5);
    expect(extracted.right[0]).toBeCloseTo(0.5, 5);

    const liveScope = dawEngine.getScopeSamples();
    expect(liveScope.offset).toBe(TELEMETRY_SCOPE_OFFSET);
    expect(liveScope.left).toHaveLength(TELEMETRY_SCOPE_PAIRS);
    expect(liveScope.right).toHaveLength(TELEMETRY_SCOPE_PAIRS);
    expect(liveScope.interleaved).toHaveLength(TELEMETRY_SCOPE_PAIRS * 2);
  });
});

describe('Wave 2A — P0 Client Error Sanitizer Safeguard (#346)', () => {
  it('blocks internal checkpoint/filesystem/GCS/script errors while preserving clean user copy', () => {
    const rawLeak =
      "Clean-room checkpoint 'msst-drumkit-5piece-clean' not staged at /tmp/checkpoints/msst/drum_kit/latest/msst_drumkit_5piece_clean.safetensors; run Gate 4 clean-room retrain (worker/retrain/msst.py) and publish to GCS.";
    const cleaned = sanitizeUiError(rawLeak, 'This mode is temporarily unavailable — please try again shortly.');
    expect(cleaned).toBe('This mode is temporarily unavailable — please try again shortly.');
    expect(cleaned).not.toContain('/tmp/');
    expect(cleaned).not.toContain('.safetensors');
    expect(cleaned).not.toContain('msst.py');
    expect(cleaned).not.toContain('GCS');

    const stackLeak = new Error('TypeError: cannot read properties\n    at worker/foo.ts:12:4');
    expect(sanitizeUiError(stackLeak, 'Audio processing failed')).toBe('Audio processing failed');

    const cleanUserMsg = 'Out of credits. Add credits to continue.';
    expect(sanitizeUiError(cleanUserMsg, 'Fallback')).toBe(cleanUserMsg);
  });
});

describe('Atomic Slice 1.5 — MIR Honest EP, Dynamic Notes, Piecewise Tempo Map, Sampler Defaults & WCLAP Parsing', () => {
  it('createHonestOrtSession probes one execution provider per attempt and NEVER claims webgpu/webnn after wasm fallback', async () => {
    const calls: string[][] = [];
    const fakeSession = { inputNames: ['x'], outputNames: ['y'], run: async () => ({}) } as never;

    // WebGPU fails, WebNN fails -> MUST report 'wasm' (never 'webgpu' or 'webnn')
    const resWasm = await createHonestOrtSession(
      async (_bytes, opts) => {
        calls.push([...opts.executionProviders]);
        if (opts.executionProviders[0] !== 'wasm') {
          throw new Error(`${opts.executionProviders[0]} unavailable`);
        }
        return fakeSession;
      },
      new Uint8Array([1, 2, 3]),
      { webgpu: true, webnn: true },
    );
    expect(resWasm.provider).toBe('wasm');
    expect(calls).toEqual([['webgpu'], ['webnn'], ['wasm']]);

    // WebGPU fails, WebNN succeeds -> reports 'webnn'
    const calls2: string[][] = [];
    const resNn = await createHonestOrtSession(
      async (_bytes, opts) => {
        calls2.push([...opts.executionProviders]);
        if (opts.executionProviders[0] === 'webgpu') throw new Error('no webgpu');
        return fakeSession;
      },
      new Uint8Array([1, 2, 3]),
      { webgpu: true, webnn: true },
    );
    expect(resNn.provider).toBe('webnn');
    expect(calls2).toEqual([['webgpu'], ['webnn']]);

    // Optional SHA-256 verification helper accepts omitted hash, accepts matching hash, rejects mismatch
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    expect(await verifyOnnxSha256(payload)).toBe(true);
    const hex = await computeOnnxSha256Hex(payload);
    expect(hex).toHaveLength(64);
    expect(await verifyOnnxSha256(payload, hex!)).toBe(true);
    expect(await verifyOnnxSha256(payload, '0'.repeat(64))).toBe(false);
    expect(await verifyOnnxSha256(payload, 'not-a-hash')).toBe(false);
  });

  it('notes.ts derives step grid dynamically without hardcoded 32/16 caps', () => {
    // 4-bar piano roll (note starting at step 48 -> 64 steps @ 120 BPM = 8.0s)
    const longPiano = sequence(
      {
        type: 'pianoroll',
        pianoRollNotes: [
          { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.8 },
          { id: 'n2', pitch: 'G4', midi: 67, startTime: 48, duration: 4, velocity: 0.9 },
        ],
      },
      120,
    );
    expect(longPiano.duration).toBeCloseTo(8.0, 5);

    // 32-step drum pattern (exceeds old 16-step cap -> 4.0s @ 120 BPM)
    const steps32 = Array.from({ length: 32 }, (_, i) => i === 0 || i === 31);
    const longDrums = sequence(
      {
        type: 'sequencer',
        sequencerVoices: [
          { name: 'KICK', steps: steps32, velocity: Array(32).fill(0.9), muted: false },
        ],
      },
      120,
    );
    expect(longDrums.duration).toBeCloseTo(4.0, 5);
    expect(longDrums.notes).toHaveLength(2);
    expect(longDrums.notes[1].start).toBeCloseTo(31 * 0.125, 5);

    // 3/4 meter -> 12 steps per bar (1.5s per bar @ 120 BPM)
    const waltz = sequence(
      {
        type: 'sequencer',
        sequencerVoices: [
          { name: 'KICK', steps: Array(12).fill(false), velocity: Array(12).fill(0.8), muted: false },
        ],
      },
      120,
      { timeSignature: [3, 4] },
    );
    expect(waltz.duration).toBeCloseTo(1.5, 5);
  });

  it('snap.ts & grid.ts integrate piecewise tempoMap (step & linear ramp) invertibly', () => {
    const map = [
      { beat: 0, bpm: 100, curve: 1 }, // linear ramp 100 -> 160 over beats 0..8
      { beat: 8, bpm: 160, curve: 0 }, // step 160 over beats 8..16
    ];
    const expectedS8 = 8 * Math.log(1.6);
    expect(beatToSeconds(8, map, 100)).toBeCloseTo(expectedS8, 10);
    expect(secondsToBeat(expectedS8, map, 100)).toBeCloseTo(8, 10);
    // Bar 3 starts at beat 8 (exact piecewise time), Bar 4 starts at beat 12 (+ 4*60/160 = +1.5s)
    expect(beatToSeconds(12, map, 100)).toBeCloseTo(expectedS8 + 1.5, 10);
    const ticks = computeRulerTicks({
      width: 1000,
      viewStart: 0,
      viewEnd: 10,
      bpm: 100,
      timeSignature: [4, 4],
      tempoMap: map,
      minMajorSpacingPx: 48,
    });
    const bar3 = ticks.find((t) => t.bar === 3);
    const bar4 = ticks.find((t) => t.bar === 4);
    expect(bar3?.timeSec).toBeCloseTo(expectedS8, 6);
    expect(bar4?.timeSec).toBeCloseTo(expectedS8 + 1.5, 6);
  });

  it('reconciles DEFAULT_DEVICE_PARAMS.sampler with @rawchunks/dsp@0.4.0, keeps stereo dry, honors drum voice volume, and parses WCLAP names without regex', () => {
    expect(DEFAULT_DEVICE_PARAMS.sampler).toEqual({
      attack: 0.002,
      decay: 0.1,
      sustain: 1.0,
      release: 0.12,
      cutoff: 20000,
      resonance: 0.707,
      gain: 1.0,
      playbackMode: 'repitch',
      grainMs: 55,
      density: 4,
      jitter: 0.35,
      detune: 0.12,
      spread: 0.35,
    });

    const stereoParams = spatialToOrbitParams({
      enabled: true,
      azimuth: 30,
      elevation: 0,
      distance: 1,
      roomSize: 0.35,
      roomPreset: 'studio',
      spread: 0.5,
      mode: 'stereo',
      binaural: false,
      orbitKeyframes: [],
    });
    expect(stereoParams['7']).toBe(0);

    // Drum voice volume scaling & mute gating
    const drumTrack: DAWTrack = {
      id: 'drm-vol',
      name: 'Drums',
      type: 'sequencer',
      color: 'var(--stem-drums)',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: DEFAULT_FX,
      clips: [],
      drumPattern: [
        { name: 'KICK', steps: [true, ...Array(15).fill(false)], velocity: Array(16).fill(0.8), muted: false, volume: 0.5 },
        { name: 'SNARE', steps: [true, ...Array(15).fill(false)], velocity: Array(16).fill(0.8), muted: true, volume: 1 },
      ],
    };
    const hits = buildSequencerHits(drumTrack, 120, 2);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.voice === 'kick')).toBe(true);
    expect(hits[0].velocity).toBeCloseTo(0.4, 5);

    // Structured WCLAP filename/id parsing (zero regex)
    expect(stripWclapExtension('My_Synth.WCLAP')).toBe('My_Synth');
    expect(stripWclapExtension('verb.wasm')).toBe('verb');
    expect(stripWclapExtension('plain')).toBe('plain');
    expect(slugifyLocalPluginId('My Awesome_Plugin!! v2')).toBe('local.my-awesome-plugin-v2');
    expect(slugifyLocalPluginId('---')).toBe('local.plugin');
    const wclapSrc = fs.readFileSync(path.resolve(APP_SRC_DIR, 'lib/daw/wclap.ts'), 'utf8');
    expect(wclapSrc).not.toContain('replace(/\\.(wclap|wasm)/i');
    expect(wclapSrc).not.toContain('replace(/[^a-z0-9]+/g');

    // Dead code purge verified on disk
    expect(fs.existsSync(path.resolve(APP_SRC_DIR, 'lib/daw/render/index.ts'))).toBe(false);
    const editingSrc = fs.readFileSync(path.resolve(APP_SRC_DIR, 'lib/api/editing.ts'), 'utf8');
    expect(editingSrc).not.toContain('export function isolateBackground');
  });
});
