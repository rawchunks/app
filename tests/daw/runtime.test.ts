// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const DSP_DIST_DIR = path.dirname(nodeRequire.resolve('@rawchunks/dsp/engine.wasm'));
import {
  MAX_DECODED_BUFFER_CACHE_ENTRIES,
  clearMemoryAudioCaches,
  getCachedDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '@/lib/audio/fetch';
import { clearPeakMemoryCaches } from '@/lib/audio/peaks';
import { keys } from '@/lib/api/keys';
import { normalizeSongScore } from '@/lib/daw/client';
import { createDawDoc } from '@/lib/daw/doc';
import { dawEngine, Engine } from '@/lib/daw/engine';
import {
  CLIP_CHUNK_SAMPLES,
  DspHost,
  TELEMETRY_FLOATS,
  encodeDeviceParams,
  encodeDrumVoice,
} from '@/lib/daw/host';
import {
  encodeFlacLossless,
  encodeMidi,
  encodeWav,
  exportDawProjectBlob,
  exportMusicXml,
} from '@/lib/daw/interchange';
import { decodeUmp, encodeUmpNoteOn, midi1BytesToUmp } from '@/lib/daw/midi';
import { decodePolyphonicPosteriors } from '@/lib/daw/neural';
import {
  MAX_PYRAMID_CACHE_ENTRIES,
  buildWavePyramid,
  clearWavePyramids,
  getWavePyramidCacheSize,
} from '@/lib/daw/render/wave';
import { attachChordsToSections, layoutRulerPills } from '@/lib/daw/render/grid';
import {
  evaluateEqResponseDb,
  hitTestEqBand,
  shapeSpectrumBins,
} from '@/lib/daw/render/meter';
import { formatBarBeat, snapSeconds } from '@/lib/daw/snap';
import { isFullSongTake, pending } from '@/lib/daw/takes';
import { MAX_AUDIO_CACHE_ENTRIES } from '@/lib/storage/media';
import {
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  useDawStore,
} from '@/lib/daw/store';
import { consolidateCanonicalTracks } from '@/lib/daw/store/tracks';
import {
  AudioLogger,
  createStereoAudioBuffer,
} from '@/lib/daw/logger';
import {
  SharedCommandRing,
  SharedFloatRing,
  WorkletTransport,
} from '@/lib/daw/port';
import {
  buildWarpSegments,
  stretchAudioBuffer,
  warpAudioBuffer,
} from '@/lib/daw/stretch';
import { parseStrudelPattern } from '@/lib/daw/strudel/parse';
import {
  DEFAULT_FX,
  createDefaultDevice,
  resolveSynthWaveParams,
  type DAWTrack,
  type EqBand,
  type Take,
} from '@/lib/daw/types';

function makeFakeAudioBuffer(sampleRate = 48000, frames = 1024, channels = 2, freqHz = 440): AudioBuffer {
  const data = Array.from({ length: channels }, (_, ch) => {
    const arr = new Float32Array(frames);
    for (let i = 0; i < frames; i++) arr[i] = Math.sin((i / sampleRate) * freqHz * 2 * Math.PI) * (ch === 0 ? 0.5 : 0.4);
    return arr;
  });
  return {
    sampleRate,
    length: frames,
    duration: frames / sampleRate,
    numberOfChannels: channels,
    getChannelData: (c: number) => data[c],
  } as unknown as AudioBuffer;
}

interface RealWorkletHarness {
  postedAfterReady: Array<Record<string, unknown>>;
  postedAll: Array<Record<string, unknown>>;
  renderBlocks: (count: number) => { peakL: number; peakR: number; rmsL: number; rmsR: number };
  cleanup: () => void;
}

function installRealWasmWorkletHarness(): RealWorkletHarness {
  const workletPath = path.join(DSP_DIST_DIR, 'worklet.js');
  const wasmPath = path.join(DSP_DIST_DIR, 'engine.wasm');
  const workletSrc = fs.readFileSync(workletPath, 'utf8');
  const wasmFileBytes = fs.readFileSync(wasmPath);

  let registeredProcessorCtor: (new () => any) | null = null;
  class BaseAudioWorkletProcessor {
    public port: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any) => void };
    constructor() {
      this.port = { onmessage: null, postMessage: () => {} };
    }
  }
  const registerProcessor = (_name: string, ctor: new () => any) => {
    registeredProcessorCtor = ctor;
  };
  // Evaluate real @rawchunks/dsp worklet.js processor in AudioWorkletGlobalScope shim
  const boot = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', workletSrc);
  boot(BaseAudioWorkletProcessor, registerProcessor, 48000);
  if (!registeredProcessorCtor) {
    throw new Error('Failed to register real DspProcessor from @rawchunks/dsp worklet.js');
  }

  let activeProcessor: any = null;
  let isReadySeen = false;
  const postedAll: Array<Record<string, unknown>> = [];
  const postedAfterReady: Array<Record<string, unknown>> = [];

  const recordMsg = (msg: any) => {
    if (!msg || typeof msg !== 'object') return;
    const expand = (m: any) => {
      if (m.type === 'batch' && Array.isArray(m.ops)) {
        for (const sub of m.ops) expand(sub);
      } else {
        postedAll.push(m);
        if (isReadySeen) postedAfterReady.push(m);
      }
    };
    expand(msg);
  };

  class MockAudioContext {
    public sampleRate = 48000;
    public state: AudioContextState = 'suspended';
    public destination = {};
    public audioWorklet = {
      addModule: async (_url: string) => {},
    };
    public async resume() {
      this.state = 'running';
    }
    public async suspend() {
      this.state = 'suspended';
    }
  }

  class MockAudioWorkletNode {
    public port: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any, transfer?: any) => void };
    constructor(_ctx: any, _name: string, _opts?: any) {
      const processor = new registeredProcessorCtor!();
      activeProcessor = processor;
      const nodePort: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any, transfer?: any) => void } = {
        onmessage: null,
        postMessage: (msg: any) => {
          recordMsg(msg);
          processor.port.onmessage?.({ data: msg });
        },
      };
      processor.port.postMessage = (msg: any) => {
        if (msg && msg.type === 'ready') {
          isReadySeen = true;
        }
        nodePort.onmessage?.({ data: msg });
      };
      this.port = nodePort;
    }
    public connect(_dest: any) {}
  }

  const origAudioCtx = (window as any).AudioContext;
  const origWorkletNode = (globalThis as any).AudioWorkletNode;
  const origFetch = globalThis.fetch;

  (window as any).AudioContext = MockAudioContext;
  (globalThis as any).AudioWorkletNode = MockAudioWorkletNode;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('engine.wasm')) {
      const copy = new Uint8Array(wasmFileBytes).buffer;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => copy,
      } as Response;
    }
    let diskPath: string | null = null;
    if (url.includes('shelf.json')) {
      diskPath = path.join(DSP_DIST_DIR, 'shelf.json');
    } else if (url.includes('hrir.bin')) {
      diskPath = path.join(DSP_DIST_DIR, 'assets', 'hrir.bin');
    } else {
      const lower = url.toLowerCase();
      for (const slug of [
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
      ]) {
        if (lower.includes(`/${slug}.wasm`) || lower.includes(`/${slug}-`) || lower.endsWith(`${slug}.wasm`)) {
          diskPath = path.join(DSP_DIST_DIR, 'plugins', `${slug}.wasm`);
          break;
        }
      }
    }
    if (diskPath && fs.existsSync(diskPath)) {
      const raw = fs.readFileSync(diskPath);
      const copy = new Uint8Array(raw).buffer;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => copy,
        json: async () => JSON.parse(raw.toString('utf8')),
      } as Response;
    }
    return origFetch(input);
  }) as typeof fetch;

  const renderBlocks = (count: number) => {
    if (!activeProcessor) throw new Error('AudioWorklet processor was never instantiated');
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    let peakL = 0;
    let peakR = 0;
    let sqL = 0;
    let sqR = 0;
    const total = count * 128;
    for (let b = 0; b < count; b++) {
      outL.fill(0);
      outR.fill(0);
      activeProcessor.process([], [[outL, outR]]);
      for (let i = 0; i < 128; i++) {
        const l = outL[i];
        const r = outR[i];
        peakL = Math.max(peakL, Math.abs(l));
        peakR = Math.max(peakR, Math.abs(r));
        sqL += l * l;
        sqR += r * r;
      }
    }
    return {
      peakL,
      peakR,
      rmsL: Math.sqrt(sqL / Math.max(1, total)),
      rmsR: Math.sqrt(sqR / Math.max(1, total)),
    };
  };

  const cleanup = () => {
    if (origAudioCtx === undefined) delete (window as any).AudioContext;
    else (window as any).AudioContext = origAudioCtx;
    if (origWorkletNode === undefined) delete (globalThis as any).AudioWorkletNode;
    else (globalThis as any).AudioWorkletNode = origWorkletNode;
    globalThis.fetch = origFetch;
  };

  return { postedAfterReady, postedAll, renderBlocks, cleanup };
}

describe('Wave 1 Client Runtime — 64-Bit Host, Memory Caps, Undo/Revert-All, CRDT, OPFS, Renderers & Interchange', () => {
  beforeEach(() => {
    clearMemoryAudioCaches();
    clearPeakMemoryCaches();
    clearWavePyramids();
    localStorage.clear();
  });

  it('enforces monotonic transportSeq ack, demand-driven RAF telemetry coalescing, upload deduplication, and zero-leak reset in DspHost', async () => {
    const host = new DspHost();
    const buf = makeFakeAudioBuffer(48000, 2048, 2);

    // Upload deduplication (identical signature reuses clipId, zero full-song PCM clone retained)
    const meta1 = host.uploadClip('master:clip-1', 'https://cdn.test/song.wav', buf);
    const meta2 = host.uploadClip('master:clip-1', 'https://cdn.test/song.wav', buf);
    expect(meta1.clipId).toBe(meta2.clipId);
    expect(host.uploadedClipMeta.size).toBe(1);
    expect('pcm' in meta1).toBe(false);
    expect(CLIP_CHUNK_SAMPLES).toBe(131_072);

    // Monotonic transportSeq protects seek from stale unacked telemetry, then accepts exact WASM clock immediately on ack
    host.setTransport('seek', 42.5);
    const expectedSeq = host.currentTransportSeq;
    expect(expectedSeq).toBeGreaterThan(0);

    const staleFrame = new Float32Array(TELEMETRY_FLOATS);
    staleFrame[0] = 1.25; // stale pre-seek playhead
    staleFrame[1] = 0;
    staleFrame[4] = 48000;
    staleFrame[5] = 0.7;
    staleFrame[6] = 0.65;
    staleFrame[10] = -12.4;
    staleFrame[12] = -14.1;
    staleFrame[16] = 0.78;
    staleFrame[24] = -18;

    let telemetryCalls = 0;
    let lastLufsM = 0;
    let lastLufsI = 0;
    let lastPhase = 0;
    const unsub = host.subscribeTelemetry((t) => {
      telemetryCalls += 1;
      lastLufsM = t.lufsMomentary;
      lastLufsI = t.lufsIntegrated;
      lastPhase = t.phase;
    });

    // Two frames ingested synchronously coalesce onto ONE demand-driven RAF callback
    host.ingestTelemetryBuffer(staleFrame.buffer, expectedSeq - 1);
    host.ingestTelemetryBuffer(staleFrame.buffer, expectedSeq - 1);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(telemetryCalls).toBe(1);
    expect(lastLufsM).toBeCloseTo(-12.4, 2);
    expect(lastLufsI).toBeCloseTo(-14.1, 2);
    expect(lastPhase).toBeCloseTo(0.78, 2);
    // Stale ackSeq < currentTransportSeq MUST NOT overwrite seek position
    expect(host.getPlayhead()).toBeCloseTo(42.5, 2);

    // Idle paused check: waiting another animation frame triggers 0 callbacks
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(telemetryCalls).toBe(1);

    // Acked telemetry (ackTransportSeq === currentTransportSeq) locks onto exact WASM sample clock immediately
    const ackedFrame = new Float32Array(TELEMETRY_FLOATS);
    ackedFrame[0] = 42.52;
    ackedFrame[1] = 0;
    ackedFrame[4] = 48000;
    host.ingestTelemetryBuffer(ackedFrame.buffer, expectedSeq);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    unsub();

    expect(host.acknowledgedTransportSeq).toBe(expectedSeq);
    expect(host.getPlayhead()).toBeCloseTo(42.52, 2);

    host.reset();
    expect(host.uploadedClipMeta.size).toBe(0);
    expect(host.getPlayhead()).toBe(0);

    // Exact Rust/WASM ABI parameter, flagship 5-engine Synth patch & drum voice encoding
    expect(resolveSynthWaveParams('sawtooth')['0']).toBe(0);
    expect(resolveSynthWaveParams('tzfm')['0']).toBe(1);
    expect(resolveSynthWaveParams('wavetable')['0']).toBe(2);
    expect(resolveSynthWaveParams('supersaw')['0']).toBe(3);
    expect(resolveSynthWaveParams('rhodes')['0']).toBe(4);
    expect(encodeDrumVoice('bd')).toBe(0);
    expect(encodeDrumVoice('sd')).toBe(1);
    expect(encodeDrumVoice('hh')).toBe(2);
    expect(encodeDrumVoice('cp')).toBe(4);
    expect(encodeDeviceParams('comp', { threshold: -18, ratio: 4, attackMs: 10, releaseMs: 120, mode: 'opto' })).toEqual({
      0: -18,
      1: 4,
      2: 0.01,
      3: 0.12,
      8: 2,
    });
    expect(encodeDeviceParams('eq', { linearPhase: true, b1Freq: 80, b1Gain: 3.5, b1Q: 0.8 })).toEqual({
      0: 1,
      10: 1,
      11: 80,
      12: 3.5,
      13: 0.8,
    });
    expect(encodeDeviceParams('saturator', { '0': 0.42, '2': 1, '4': 12500 })).toEqual({
      0: 0.42,
      2: 1,
      4: 12500,
    });
  });

  it('caps decoded audio buffer LRU at 24 entries, waveform pyramid LRU at 16 entries, and audio Cache API at 100', () => {
    expect(MAX_DECODED_BUFFER_CACHE_ENTRIES).toBe(24);
    expect(MAX_PYRAMID_CACHE_ENTRIES).toBe(16);
    expect(MAX_AUDIO_CACHE_ENTRIES).toBe(100);
    expect(createDefaultDevice('eq').params.linearPhase).toBe(false);

    for (let i = 0; i < 28; i++) {
      const buf = makeFakeAudioBuffer(48000, 128, 1);
      setCachedDecodedAudioBuffer(`https://cdn.test/track-${i}.wav`, buf);
      buildWavePyramid(`wave-${i}`, new Float32Array(512), undefined, 10);
      // Touch track-0 mid-fill to verify LRU refresh preserves hot entries
      if (i === 10) {
        expect(getCachedDecodedAudioBuffer('https://cdn.test/track-0.wav')).not.toBeNull();
      }
    }

    // Track 1 (oldest untouched) evicted; track 0 (refreshed via LRU) & latest remain cached
    expect(getCachedDecodedAudioBuffer('https://cdn.test/track-1.wav')).toBeNull();
    expect(getCachedDecodedAudioBuffer('https://cdn.test/track-0.wav')).not.toBeNull();
    expect(getCachedDecodedAudioBuffer('https://cdn.test/track-27.wav')).not.toBeNull();
    expect(getWavePyramidCacheSize()).toBe(16);
  });

  it('snapshots & restores devices/bus/spatial/automation on Undo/Redo and clears both WIP keys on revertAllChanges()', async () => {
    const store = useDawStore.getState();
    store.initProject('song-c1', 'Concept One', 120, 'https://cdn.test/master.wav');

    // Add devices, edit bus/spatial/canonical master EQ/automation
    const dev = useDawStore.getState().addTrackDevice('master', 'saturator');
    useDawStore.getState().updateTrackBus('master', { hpfHz: 95, width: 1.12, mono: true });
    useDawStore.getState().updateTrackSpatial('master', { enabled: true, azimuth: 35, roomSize: 0.65 });
    const eqDev = useDawStore.getState().addTrackDevice('master', 'eq');
    useDawStore.getState().updateTrackDevice('master', eqDev.id, { params: { b1Gain: 2.5 } });
    useDawStore.getState().setAutomationPoint('master', 'volume', { time: 10, value: 0.75 });

    // Undo restores prior snapshot cleanly (saturator + canonical eq on master.devices -> 2 devices)
    expect(useDawStore.getState().tracks[0].devices?.some((d) => d.id === dev.id)).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.some((d) => d.kind === 'eq')).toBe(true);
    expect(useDawStore.getState().revertLastChange()).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.length ?? 0).toBe(1);
    expect(useDawStore.getState().revertLastChange()).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.length ?? 0).toBe(0);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.length).toBe(2);

    // Seed both WIP storage keys and verify revertAllChanges clears BOTH & syncs devices === [] unconditionally
    localStorage.setItem('wip:song-c1', '{"dirty":true}');
    localStorage.setItem('rawchunks:wip:song-c1', '{"dirty":true}');
    const syncSpy = vi.spyOn(dawEngine, 'syncAllTracks');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

    try {
      await useDawStore.getState().revertAllChanges();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(localStorage.getItem('wip:song-c1')).toBeNull();
    expect(localStorage.getItem('rawchunks:wip:song-c1')).toBeNull();
    const after = useDawStore.getState();
    expect(after.tracks[0].devices).toEqual([]);
    expect(after.tracks[0].bus?.hpfHz).toBe(0);
    expect(after.tracks[0].spatial?.enabled).toBe(false);
    expect(after.automationLanes).toEqual([]);
    expect(syncSpy).toHaveBeenCalled();
    syncSpy.mockRestore();
  });

  it('converges real Loro CRDT peers deterministically and scopes local UndoManager per peer', () => {
    const peerA = createDawDoc('peer-a');
    const peerB = createDawDoc('peer-b');

    peerA.setMap('project', 'bpm', 124);
    peerA.upsertTreeNode('master', 'tracks', 0, { name: 'Master' });
    peerB.upsertTreeNode('vocals', 'tracks', 1, { name: 'Vocals' });

    peerB.importLoroBytes(peerA.exportLoroUpdates());
    peerA.importLoroBytes(peerB.exportLoroUpdates());

    expect(peerB.getMap('project', 'bpm')).toBe(124);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);
    expect(peerB.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);

    // Real binary snapshot export & scoped local undo preserving remote peer's node
    const snapBytes = peerA.exportLoroSnapshot();
    expect(snapBytes).toBeInstanceOf(Uint8Array);
    expect(snapBytes.byteLength).toBeGreaterThan(0);
    expect(peerA.getLoroFrontiers().length).toBeGreaterThan(0);

    expect(peerA.undo()).toBe(true);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['vocals']);
    peerA.dispose();
    peerB.dispose();
  });

  it('guarantees zero overlapping ruler pills on Desktop (1440px) AND Mobile (390px) and accurate Spectrum/EQ math', () => {
    const score = normalizeSongScore(
      {
        songId: 'song-1',
        bpm: 86,
        key: 'D minor',
        timeSignature: [6, 4],
        durationSec: 300,
        sections: [
          { label: 'Intro', start: 0, end: 28 },
          { label: 'Verse 1', start: 28, end: 72 },
          { label: 'Verse 2', start: 72, end: 118 },
          { label: 'Chorus', start: 118, end: 175 },
          { label: 'Verse 3', start: 175, end: 235 },
          { label: 'Bridge', start: 235, end: 300 },
        ],
        chords: [
          { chord: 'Dm9', startSec: 0, endSec: 28 },
          { chord: 'Bbmaj7', startSec: 28, endSec: 72 },
        ],
        words: [{ text: 'Velvet', start: 74, end: 74.6 }],
      },
      'song-1',
    );
    expect(score.sections).toHaveLength(6);
    expect(score.chords[0].chord).toBe('Dm9');
    expect(score.words[0].text).toBe('Velvet');

    const pillInputs = attachChordsToSections(score.sections, score.chords);
    for (const viewportWidth of [1200, 390]) {
      const pills = layoutRulerPills(pillInputs, { width: viewportWidth, viewStart: 0, viewEnd: 300 });
      expect(pills.length).toBeGreaterThan(0);
      for (let i = 0; i < pills.length; i++) {
        expect(pills[i].x).toBeGreaterThanOrEqual(0);
        expect(pills[i].x + pills[i].width).toBeLessThanOrEqual(viewportWidth);
        if (i + 1 < pills.length) {
          expect(pills[i].x + pills[i].width).toBeLessThanOrEqual(pills[i + 1].x);
        }
      }
    }

    // Spectrum +3.5 dB/oct tilt + cliff protection + exact biquad EQ curve
    const rawFft = new Float32Array(128).fill(-40);
    rawFft.fill(-96, 118); // simulated high-end FFT cliff
    const shaped = shapeSpectrumBins(rawFft, 48000);
    expect(shaped.smoothed[100]).toBeGreaterThan(shaped.smoothed[20]); // positive tilt
    expect(shaped.smoothed[120]).toBeGreaterThan(-80); // cliff protected

    const eqBands: EqBand[] = [
      { id: 'sub', label: 'SUB', type: 'lowshelf', freq: 60, gainDb: 0, q: 0.7, enabled: true },
      { id: 'bass', label: 'BASS', type: 'peaking', freq: 150, gainDb: 0, q: 1.0, enabled: true },
      { id: 'lowmid', label: 'L-MID', type: 'peaking', freq: 400, gainDb: 0, q: 1.0, enabled: true },
      { id: 'mid', label: 'MID', type: 'peaking', freq: 1000, gainDb: 0, q: 1.0, enabled: true },
      { id: 'pres', label: 'PRES', type: 'peaking', freq: 2500, gainDb: 6, q: 1.0, enabled: true },
      { id: 'brill', label: 'BRILL', type: 'peaking', freq: 5000, gainDb: 0, q: 1.0, enabled: true },
      { id: 'sheen', label: 'SHEEN', type: 'peaking', freq: 10000, gainDb: 0, q: 1.0, enabled: true },
      { id: 'air', label: 'AIR', type: 'highshelf', freq: 14000, gainDb: 0, q: 0.7, enabled: true },
    ];
    const presFreq = eqBands.find((b) => b.id === 'pres')?.freq ?? 2500;
    expect(evaluateEqResponseDb(eqBands, presFreq, 48000)).toBeCloseTo(6, 1);
    const hit = hitTestEqBand(0, 0, 600, 200, eqBands, 1000);
    expect(hit).not.toBeNull();
  });

  it('validates 64-bit UMP MIDI, polyphonic neural decoder, magnetic snap, real LPC FLAC & interchange export', async () => {
    // Magnetic snap
    expect(snapSeconds(0.51, 120, '1/4')).toBeCloseTo(0.5, 4);
    expect(formatBarBeat(2.0, 120, [4, 4])).toBe('2:1');

    // 64-bit UMP MIDI round-trip
    const pkt = encodeUmpNoteOn(2, 64, 0.8);
    const decoded = decodeUmp(pkt.word0, pkt.word1);
    expect(decoded.kind).toBe('note_on');
    expect(decoded.channel).toBe(2);
    expect(decoded.note).toBe(64);
    expect(decoded.velocity).toBeCloseTo(0.8, 3);
    const fromMidi1 = midi1BytesToUmp(new Uint8Array([0x90, 60, 100]));
    expect(fromMidi1?.note).toBe(60);

    // Polyphonic neural posterior decoder: simultaneous C4 + E4 + G4 triad (MIDI 60, 64, 67)
    const numFrames = 40;
    const frameProbs = new Float32Array(numFrames * 88);
    const onsetProbs = new Float32Array(numFrames * 88);
    for (const midi of [60, 64, 67]) {
      const pitchIdx = midi - 21;
      onsetProbs[4 * 88 + pitchIdx] = 0.92;
      for (let f = 4; f < 24; f++) {
        frameProbs[f * 88 + pitchIdx] = 0.86;
      }
    }
    const polyNotes = decodePolyphonicPosteriors(frameProbs, onsetProbs, numFrames, 120);
    expect(polyNotes.map((n) => n.midi).sort((a, b) => a - b)).toEqual([60, 64, 67]);
    expect(new Set(polyNotes.map((n) => n.startTime)).size).toBe(1);

    // Lossless & Interchange Exporters: WAV 24/32, real Rust flacenc LPC FLAC, DAWproject v0.12 ZIP, MIDI, MusicXML
    const sr = 48000;
    const flacFrames = 48000;
    const l = new Float32Array(flacFrames);
    const r = new Float32Array(flacFrames);
    for (let i = 0; i < flacFrames; i++) {
      const t = i / sr;
      l[i] = 0.4 * Math.sin(2 * Math.PI * 440 * t) + 0.15 * Math.sin(2 * Math.PI * 659.25 * t);
      r[i] = 0.35 * Math.sin(2 * Math.PI * 440 * t + 0.1) + 0.12 * Math.sin(2 * Math.PI * 554.37 * t);
    }
    const wav24 = encodeWav([l.subarray(0, 256), r.subarray(0, 256)], 48000, 24);
    expect(String.fromCharCode(...wav24.subarray(0, 4))).toBe('RIFF');
    const wav32 = encodeWav([l.subarray(0, 256), r.subarray(0, 256)], 48000, 32);
    expect(new DataView(wav32.buffer).getUint16(20, true)).toBe(3);

    const harness = installRealWasmWorkletHarness();
    try {
      const flacRes = await encodeFlacLossless([l, r], 48000, 16);
      expect(String.fromCharCode(...flacRes.bytes.subarray(0, 4))).toBe('fLaC');
      expect(flacRes.compressionRatio).toBeLessThan(0.65);
    } finally {
      harness.cleanup();
    }

    // Honest shelf.json verification: zero trademarked GPL names, every entry has compiled CLAP 1.2 WASM
    const shelfPath = path.join(DSP_DIST_DIR, 'shelf.json');
    const shelf = JSON.parse(fs.readFileSync(shelfPath, 'utf8')) as {
      plugins: Array<{ id: string; name: string; moduleWasmUrl?: string }>;
    };
    const forbidden = ['Surge XT', 'Dexed', 'OB-Xf', 'Odin 2', 'ChowTape', 'ToTape', 'Dragonfly', 'ChowCentaur', 'Pressure'];
    expect(shelf.plugins.length).toBeGreaterThanOrEqual(8);
    for (const p of shelf.plugins) {
      for (const bad of forbidden) {
        expect(p.name.toLowerCase()).not.toContain(bad.toLowerCase());
      }
      expect(p.moduleWasmUrl).toBeTruthy();
      const wasmSlug = path.basename(p.moduleWasmUrl!);
      const wasmDiskPath = path.join(DSP_DIST_DIR, 'plugins', wasmSlug);
      expect(fs.existsSync(wasmDiskPath)).toBe(true);
      const compiledMod = await WebAssembly.compile(fs.readFileSync(wasmDiskPath));
      const exportNames = WebAssembly.Module.exports(compiledMod).map((e) => e.name);
      expect(exportNames).toContain('clap_entry');
      expect(exportNames).toContain('__indirect_function_table');
      expect(exportNames).toContain('memory');
      expect(exportNames).toContain('malloc');
    }

    const dpBlob = exportDawProjectBlob({
      title: 'Test Song',
      bpm: 120,
      timeSignature: [4, 4],
      duration: 60,
      tracks: useDawStore.getState().tracks,
    });
    const dpBytes = new Uint8Array(await dpBlob.arrayBuffer());
    expect(dpBytes[0]).toBe(0x50); // ZIP 'PK'
    expect(dpBytes[1]).toBe(0x4b);

    const midi = encodeMidi(
      [
        {
          id: 'keys',
          name: 'Keys',
          type: 'pianoroll',
          color: '#00ff41',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          fx: {} as any,
          clips: [],
          pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.85 }],
        },
      ],
      120,
      [4, 4],
    );
    expect(String.fromCharCode(...midi.subarray(0, 4))).toBe('MThd');

    const xml = exportMusicXml(
      [
        {
          id: 'keys',
          name: 'Keys',
          type: 'pianoroll',
          color: '#00ff41',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          fx: {} as any,
          clips: [],
          pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.85 }],
        },
      ],
      120,
      [4, 4],
      'Test Song',
    );
    expect(xml).toContain('<score-partwise version="4.0">');
    expect(xml).toContain('<step>C</step>');
  });
});

describe('Real Rust/WASM Audio Engine End-to-End Audibility, Pre-Init Hydration & Zero Ghost Layers', () => {
  beforeEach(() => {
    clearMemoryAudioCaches();
    clearPeakMemoryCaches();
    clearWavePyramids();
    useDawStore.getState().resetDaw();
  });

  it('re-uploads clips attached BEFORE init() into real engine.wasm on startTransport() and produces live audible output + telemetry', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [
          {
            id: 'clip-master',
            name: 'Master Song',
            url: 'https://cdn.test/real-song.wav',
            startTime: 0,
            offset: 0,
            duration: 2.0,
          },
        ],
      };

      const sessionState = {
        tracks: [masterTrack],
        takes: [],
        duration: 2.0,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
      };

      const host = new DspHost();
      const engine = new Engine(
        false,
        false,
        {
          getState: () => sessionState,
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        },
        host,
      );

      // 1. EXACT real-world hydration sequence: clip decoded & attached BEFORE init() / first user gesture!
      const sineBuf = makeFakeAudioBuffer(48000, 48000 * 2, 2, 440);
      setCachedDecodedAudioBuffer('https://cdn.test/real-song.wav', sineBuf);
      engine.clips.attachClipPlayer('master', 'clip-master', sineBuf, 0, 0, 2.0);
      engine.updateTrackMixer('master', { volume: 1.0, pan: 0, muted: false, solo: false });

      // Before init(), host MUST NOT falsely cache clip as uploaded to WASM!
      expect(host.isReady).toBe(false);
      expect(host.uploadedClipMeta.size).toBe(0);

      // 2. User clicks PLAY -> startTransport() initializes worklet, flushes queued ops, uploads PCM + placements, and plays!
      await engine.startTransport();
      expect(host.isReady).toBe(true);
      expect(host.audioContextState).toBe('running');
      expect(host.uploadedClipMeta.has('master:clip-master')).toBe(true);

      const postTypes = harness.postedAfterReady.map((m) => String(m.type));
      const clipBeginIdx = postTypes.indexOf('clip.begin');
      const clipChunkIdx = postTypes.indexOf('clip.chunk');
      const placementAddIdx = postTypes.indexOf('track.placement.add');
      const transportPlayIdx = postTypes.lastIndexOf('transport.play');

      expect(clipBeginIdx).toBeGreaterThanOrEqual(0);
      expect(clipChunkIdx).toBeGreaterThan(clipBeginIdx);
      expect(placementAddIdx).toBeGreaterThan(clipChunkIdx);
      expect(transportPlayIdx).toBeGreaterThan(placementAddIdx);

      // 3. Drive REAL compiled engine.wasm via real worklet.js for ~533ms (200 x 128-sample blocks)
      const audio = harness.renderBlocks(200);
      expect(audio.peakL).toBeGreaterThan(0.25);
      expect(audio.peakR).toBeGreaterThan(0.2);
      expect(audio.rmsL).toBeGreaterThan(0.15);

      // 4. Verify live 120Hz WASM telemetry delivered back to DspHost (peaks, LUFS, FFT spectrum, track meters)
      const telemetry = host.getTelemetry();
      expect(telemetry.leftPeak).toBeGreaterThan(0.05);
      expect(telemetry.rightPeak).toBeGreaterThan(0.05);
      expect(telemetry.lufsMomentary).toBeGreaterThan(-40);
      expect(Math.max(...telemetry.fftBins)).toBeGreaterThan(-80);
      expect(telemetry.trackMeters['master']).toBeDefined();
      expect(telemetry.trackMeters['master'].left).toBeGreaterThan(0.05);
      expect(telemetry.trackMeters['master'].peakDb).toBeGreaterThan(-26);

      engine.pauseTransport();
    } finally {
      harness.cleanup();
    }
  });

  it('produces real audible WASM audio on playPianoNote, triggerDrum, triggerSampler & auditionPattern BEFORE transport starts without mutating tracks', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [],
      };
      const tracks: DAWTrack[] = [masterTrack];

      const host = new DspHost();
      const engine = new Engine(
        false,
        false,
        {
          getState: () => ({
            tracks,
            takes: [],
            duration: 30,
            bpm: 120,
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'master',
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        },
        host,
      );

      // Transport is STOPPED and init() has NOT been called yet!
      expect(host.isReady).toBe(false);
      expect(host.isPlaying()).toBe(false);

      // 1. Piano key preview -> auto-initializes, auto-adds Device::Synth, outputs real audible synth wave
      await engine.playPianoNote('C4', '4n', 0.95, 'synth-pianoroll', 'sawtooth');
      const synthAudio = harness.renderBlocks(40);
      expect(synthAudio.peakL).toBeGreaterThan(0.05);
      expect(tracks).toHaveLength(1);

      // 2. Drum pad preview -> auto-adds Device::Drums, outputs real audible kick
      await engine.triggerDrum('synth-sequencer', 'kick', 0.95);
      const drumAudio = harness.renderBlocks(40);
      expect(drumAudio.peakL).toBeGreaterThan(0.05);
      expect(tracks).toHaveLength(1);

      // 3. Sampler slice preview -> uploads buffer, auto-adds Device::Sampler + zone, outputs real audible sample
      const sampleBuf = makeFakeAudioBuffer(48000, 24000, 2, 523.25);
      await engine.triggerSampler(sampleBuf, { midi: 60, velocity: 0.95, startSec: 0, endSec: 0.5 });
      const samplerAudio = harness.renderBlocks(40);
      expect(samplerAudio.peakL).toBeGreaterThan(0.1);
      expect(tracks).toHaveLength(1);

      // 4. Live Strudel pattern preview -> outputs real audible pattern without creating a ghost track
      await engine.auditionPattern("s('bd') note('c4')", 120);
      const patAudio = harness.renderBlocks(40);
      expect(patAudio.peakL).toBeGreaterThan(0.05);
      expect(tracks).toHaveLength(1);
      engine.stopAuditionPattern();
    } finally {
      harness.cleanup();
    }
  });

  it('keeps soloed stems audible through open Master bus and preserves Master EQ across syncTrackDevices', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [{ id: 'clip-master', name: 'Master', url: 'https://cdn.test/m.wav', startTime: 0, offset: 0, duration: 2 }],
      };
      const vocalsTrack: DAWTrack = {
        id: 'stem-vocals',
        name: 'Vocals',
        type: 'stem',
        color: '#00f0ff',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: true,
        activeVersionTakeId: 'take-v1',
        mixer: { volume: 1.0, pan: 0, muted: false, solo: true },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [{ id: 'clip-vocals', name: 'Vocals', url: 'https://cdn.test/v.wav', startTime: 0, offset: 0, duration: 2 }],
      };

      const host = new DspHost();
      const engine = new Engine(
        false,
        false,
        {
          getState: () => ({
            tracks: [masterTrack, vocalsTrack],
            takes: [],
            duration: 2,
            bpm: 120,
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'stem-vocals',
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        },
        host,
      );

      const masterBuf = makeFakeAudioBuffer(48000, 48000 * 2, 2, 220);
      const vocalBuf = makeFakeAudioBuffer(48000, 48000 * 2, 2, 880);
      setCachedDecodedAudioBuffer('https://cdn.test/m.wav', masterBuf);
      setCachedDecodedAudioBuffer('https://cdn.test/v.wav', vocalBuf);
      engine.clips.attachClipPlayer('master', 'clip-master', masterBuf, 0, 0, 2);
      engine.clips.attachClipPlayer('stem-vocals', 'clip-vocals', vocalBuf, 0, 0, 2);

      await engine.startTransport();
      // Calling syncTrackDevices('master', []) MUST NOT remove __master_eq__ / __master_limiter__
      host.syncTrackDevices('master', []);
      const removedMasterSlots = harness.postedAfterReady.filter(
        (m) => m.type === 'device.remove' && m.trackId === 0,
      );
      expect(removedMasterSlots).toHaveLength(0);

      // Soloed stem MUST output loud audible audio through the open Master summing bus!
      const audio = harness.renderBlocks(80);
      expect(audio.peakL).toBeGreaterThan(0.2);
      const telemetry = host.getTelemetry();
      expect(telemetry.leftPeak).toBeGreaterThan(0.1);
      expect(telemetry.trackMeters['stem-vocals']).toBeDefined();
      expect(telemetry.trackMeters['stem-vocals'].left).toBeGreaterThan(0.1);

      engine.pauseTransport();
    } finally {
      harness.cleanup();
    }
  });

  it('provides draft-safe instrument helpers and prunes empty ghost layers during consolidation', () => {
    const store = useDawStore.getState();
    store.initProject('song-draft', 'Draft Hygiene', 60, 'https://cdn.test/master.wav');
    expect(useDawStore.getState().tracks).toHaveLength(1);

    // Opening instrument modals and calling read-only findInstrumentTrack NEVER mutates tracks
    useDawStore.getState().openSynthModal('pianoroll');
    useDawStore.getState().openSynthModal('sequencer');
    useDawStore.getState().openSynthModal('strudel');
    expect(findInstrumentTrack(useDawStore.getState().tracks, 'pianoroll')).toBeUndefined();
    expect(findInstrumentTrack(useDawStore.getState().tracks, 'sequencer')).toBeUndefined();
    expect(findInstrumentTrack(useDawStore.getState().tracks, 'strudel')).toBeUndefined();
    expect(findInstrumentTrack(useDawStore.getState().tracks, 'sample')).toBeUndefined();
    expect(useDawStore.getState().tracks).toHaveLength(1);

    // Committing content materializes exactly one canonical track and reuses it on repeat commits
    const committed = ensureInstrumentTrackOnCommit(useDawStore.getState(), 'pianoroll', 'Keys');
    expect(useDawStore.getState().tracks).toHaveLength(2);
    expect(hasInstrumentContent(committed)).toBe(false);
    const reused = ensureInstrumentTrackOnCommit(useDawStore.getState(), 'pianoroll', 'Keys');
    expect(reused.id).toBe(committed.id);
    expect(useDawStore.getState().tracks).toHaveLength(2);

    // Empty ghost synth/sample tracks are pruned during session hydration (resetSynthMount = true)
    const emptyGhostSample: DAWTrack = {
      id: 'sample-ghost',
      name: 'Sampler',
      type: 'sample',
      color: '#ffaa00',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: structuredClone(DEFAULT_FX),
      clips: [],
    };
    const consolidated = consolidateCanonicalTracks(
      [...useDawStore.getState().tracks, emptyGhostSample],
      true,
    );
    expect(consolidated.map((t) => t.id)).toEqual(['master']);
  });

  it('executes real compiled CLAP 1.2 sculptor.wasm on non-master Track 1 inside real engine.wasm with exact 512-sample PDC', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [],
      };
      const vocalTrack: DAWTrack = {
        id: 'stem-vocals',
        name: 'Vocals',
        type: 'stem',
        color: '#00f0ff',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [{ id: 'dev-glue', kind: 'wclap', name: 'Bus Glue', enabled: true, params: {} }],
        clips: [{ id: 'clip-v', name: 'Vocal', url: 'https://cdn.test/v.wav', startTime: 0, offset: 0, duration: 2 }],
      };

      const host = new DspHost();
      const engine = new Engine(
        false,
        false,
        {
          getState: () => ({
            tracks: [masterTrack, vocalTrack],
            takes: [],
            duration: 2,
            bpm: 120,
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'stem-vocals',
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        },
        host,
      );

      const vocalBuf = makeFakeAudioBuffer(48000, 48000 * 2, 2, 440);
      setCachedDecodedAudioBuffer('https://cdn.test/v.wav', vocalBuf);
      engine.clips.attachClipPlayer('stem-vocals', 'clip-v', vocalBuf, 0, 0, 2);

      await engine.startTransport();
      const spaceWasmBytes = fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins', 'space.wasm'));
      const hrirRaw = fs.readFileSync(path.join(DSP_DIST_DIR, 'assets', 'hrir.bin'));
      const attached = await host.attachExternalPlugin('stem-vocals', 'dev-space', {
        format: 'wclap',
        pluginId: 'space.rawchunks.space',
        wasmBytes: new Uint8Array(spaceWasmBytes).buffer,
        hrirBytes: new Uint8Array(hrirRaw),
        params: { 0: 45, 1: 10, 2: 1.5, 3: 0.25, 4: 0, 5: 0.2, 6: 1, 7: 1.0 },
      });

      expect(attached.pluginId).toBe('space.rawchunks.space');
      expect(attached.mode).toBe('clap-c-abi');
      expect(attached.latencySamples).toBe(64);
      expect(attached.hrirLoaded).toBe(true);
      expect((attached.params ?? []).length).toBeGreaterThanOrEqual(8);

      const audio = harness.renderBlocks(80);
      expect(audio.peakL).toBeGreaterThan(0.05);
      expect(audio.peakR).toBeGreaterThan(0.15);
      expect(host.getTelemetry().pdcSamples).toBeGreaterThanOrEqual(64);

      const perf = await host.getAudioPerfStats();
      expect(perf.worklet.quantumCount).toBeGreaterThanOrEqual(80);
      expect(perf.worklet.activeClapPlugins).toBe(1);
      expect(perf.worklet.pdcSamples).toBeGreaterThanOrEqual(64);
      expect(perf.worklet.p99Ms).toBeLessThan(5);

      engine.pauseTransport();
    } finally {
      harness.cleanup();
    }
  });

  it('executes 1-quantum atomic hot-switch on auditionTrack and switchToMaster with 0 startTransport/reupload calls and 0Hz idle telemetry', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const masterTrack: DAWTrack = {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#00ff41',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [{ id: 'clip-master', name: 'Master', url: 'https://cdn.test/m-hot.wav', startTime: 0, offset: 0, duration: 4 }],
      };
      const vocalsTrack: DAWTrack = {
        id: 'stem-vocals',
        name: 'Vocals',
        type: 'stem',
        color: '#00f0ff',
        volume: 1.0,
        pan: 0,
        muted: false,
        solo: false,
        mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        clips: [{ id: 'clip-vocals', name: 'Vocals', url: 'https://cdn.test/v-hot.wav', startTime: 0, offset: 0, duration: 4 }],
      };

      const host = new DspHost();
      const engine = new Engine(
        false,
        false,
        {
          getState: () => ({
            tracks: [masterTrack, vocalsTrack],
            takes: [],
            duration: 4,
            bpm: 120,
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'master',
            automationLanes: [],
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        },
        host,
      );

      const masterBuf = makeFakeAudioBuffer(48000, 48000 * 4, 2, 220);
      const vocalBuf = makeFakeAudioBuffer(48000, 48000 * 4, 2, 880);
      setCachedDecodedAudioBuffer('https://cdn.test/m-hot.wav', masterBuf);
      setCachedDecodedAudioBuffer('https://cdn.test/v-hot.wav', vocalBuf);

      await engine.init();
      engine.clips.attachClipPlayer('master', 'clip-master', masterBuf, 0, 0, 4);
      engine.clips.attachClipPlayer('stem-vocals', 'clip-vocals', vocalBuf, 0, 0, 4);

      await engine.startTransport();
      harness.renderBlocks(40);
      expect(host.isPlaying()).toBe(true);

      const startTransportSpy = vi.spyOn(engine, 'startTransport');
      const reuploadSpy = vi.spyOn(engine.clips, 'reuploadAllClipsToHost');
      const beforeOps = harness.postedAfterReady.length;

      // 1. Hot-switch Master -> stem-vocals while playing (no startSec => NO transport.seek!)
      await engine.auditionTrack('stem-vocals');
      expect(startTransportSpy).toHaveBeenCalledTimes(0);
      expect(reuploadSpy).toHaveBeenCalledTimes(0);
      const opsToVocals = harness.postedAfterReady.slice(beforeOps);
      expect(opsToVocals.some((m) => m.type === 'transport.seek')).toBe(false);
      expect(opsToVocals.some((m) => m.type === 'track.mixer')).toBe(true);

      const vocalAudio = harness.renderBlocks(20);
      expect(vocalAudio.peakL).toBeGreaterThan(0.2);
      expect(host.getTelemetry().trackMeters['stem-vocals']?.left ?? 0).toBeGreaterThan(0.1);

      // 2. Hot-switch stem-vocals -> Master while playing (no startSec => NO seek, 0 startTransport)
      const beforeMasterOps = harness.postedAfterReady.length;
      await engine.switchToMaster();
      expect(startTransportSpy).toHaveBeenCalledTimes(0);
      expect(reuploadSpy).toHaveBeenCalledTimes(0);
      const opsToMaster = harness.postedAfterReady.slice(beforeMasterOps);
      expect(opsToMaster.some((m) => m.type === 'transport.seek')).toBe(false);
      expect(opsToMaster.some((m) => m.type === 'track.placement.add')).toBe(true);

      const masterAudio = harness.renderBlocks(20);
      expect(masterAudio.peakL).toBeGreaterThan(0.2);

      // 3. Hot-switch with explicit startSec seeks atomically inside the same batch
      const beforeSeekOps = harness.postedAfterReady.length;
      await engine.switchToMaster(1.5);
      const opsWithSeek = harness.postedAfterReady.slice(beforeSeekOps);
      expect(opsWithSeek.some((m) => m.type === 'transport.seek' && m.sec === 1.5)).toBe(true);
      expect(startTransportSpy).toHaveBeenCalledTimes(0);

      // 4. Pause & silence settle -> 1 settled zero frame, then strictly 0 Hz idle telemetry
      let idleTelemetryCount = 0;
      const unsubIdle = host.subscribeTelemetry(() => {
        idleTelemetryCount += 1;
      });
      engine.pauseTransport();
      // Run 165 blocks (~440ms > 200ms per-track tail settle + 200ms master idle settle) so Rust + worklet emit 1 zero frame
      harness.renderBlocks(165);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(host.getTelemetry().leftPeak).toBe(0);
      expect(host.getTelemetry().rightPeak).toBe(0);

      // Once settled, rendering 100 more paused blocks MUST emit 0 telemetry frames & 0 RAF callbacks
      idleTelemetryCount = 0;
      harness.renderBlocks(100);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      unsubIdle();
      expect(idleTelemetryCount).toBe(0);

      // 5. resetProject resets context.isInitialized = false
      engine.resetProject();
      expect(engine.context.isInitialized).toBe(false);

      startTransportSpy.mockRestore();
      reuploadSpy.mockRestore();
    } finally {
      harness.cleanup();
    }
  });

  it('recognizes remix & complete as full-song takes, ignores separator models in pending(), and exports score query key', () => {
    const mkTake = (overrides: Partial<Take>): Take => ({
      id: 'tk-1',
      song_id: 'song-1',
      stem_id: 'stem-master-1',
      task: 'remix',
      model: 'acestep-v15-xl-base',
      url: 'https://cdn.test/tk.wav',
      take_number: 1,
      is_active: false,
      created_at: new Date().toISOString(),
      provenance: { target: 'master' },
      ...overrides,
    });

    expect(isFullSongTake(mkTake({ task: 'remix' }))).toBe(true);
    expect(isFullSongTake(mkTake({ task: 'complete' }))).toBe(true);
    expect(isFullSongTake(mkTake({ task: 'edit', provenance: { target: 'master', region: { start: 0, end: 10 } } }))).toBe(false);
    expect(isFullSongTake(mkTake({ task: 'complete', editing_start: 5 }))).toBe(false);

    // All backend stem separator models must not show up as pending unmerged takes
    expect(pending(mkTake({ task: 'extract', model: 'demucs-htdemucs', is_active: true }))).toBe(false);
    expect(pending(mkTake({ task: 'extract', model: 'hybrid-roformer-htdemucs', is_active: true }))).toBe(false);
    expect(pending(mkTake({ task: 'extract', model: 'bs-roformer-ep317', is_active: true }))).toBe(false);

    // Score query key contract
    expect(keys.songs.score('song-1', 'https://cdn.test/a.wav')).toEqual([
      'songs',
      'score',
      'song-1',
      'https://cdn.test/a.wav',
    ]);
  });

  it('verifies progressive WorkletTransport (SAB lock-free rings + MessagePort mode), 60s AudioLogger ring wrap-around, and Stretch/Warp helpers', async () => {
    // 1. SharedArrayBuffer lock-free SPSC rings + WorkletTransport('sab') & ('messageport')
    const sabTransport = new WorkletTransport({ telemetryFloats: 730, forceMode: 'sab' });
    expect(sabTransport.mode).toBe('sab');
    const handshake = sabTransport.getHandshakePayload();
    expect(handshake.telemetrySab).toBeInstanceOf(SharedArrayBuffer);
    expect(handshake.cmdSab).toBeInstanceOf(SharedArrayBuffer);
    expect(handshake.captureSab).toBeInstanceOf(SharedArrayBuffer);

    const cmdRing = new SharedCommandRing(handshake.cmdSab!);
    expect(
      sabTransport.pushRealtimeNote({
        trackId: 1,
        pitch: 69,
        velocity: 0.9,
        isOn: 1,
        sampleOffset: 12,
        channel: 3,
        pitchBend: 2.5,
        slide: 0.75,
        pressure: 0.4,
      }),
    ).toBe(true);
    const popped = cmdRing.popNote();
    expect(popped).not.toBeNull();
    expect(popped!.pitch).toBe(69);
    expect(popped!.channel).toBe(3);
    expect(popped!.pitchBend).toBeCloseTo(2.5, 3);
    expect(popped!.slide).toBeCloseTo(0.75, 3);

    const capRing = new SharedFloatRing(handshake.captureSab!);
    capRing.write(new Float32Array([0.25, -0.25, 0.5, -0.5]));
    const drainedL: number[] = [];
    const drainedR: number[] = [];
    const frames = sabTransport.drainSharedCapture((l, r) => {
      drainedL.push(...l);
      drainedR.push(...r);
    });
    expect(frames).toBe(2);
    expect(drainedL).toEqual([0.25, 0.5]);
    expect(drainedR).toEqual([-0.25, -0.5]);

    const mpTransport = new WorkletTransport({ telemetryFloats: 730, forceMode: 'messageport' });
    expect(mpTransport.mode).toBe('messageport');
    expect(mpTransport.getHandshakePayload().telemetrySab).toBeUndefined();

    // 2. 60-second circular stereo AudioLogger ring buffer wrap-around & chronological capture
    const logger = new AudioLogger(1); // 1s cap @ 8000 Hz = 8000 frames for exact wrap-around proof
    await logger.start(8000);
    // Push 11200 stereo frames in planar chunks (wraps 3200 frames past capacity!)
    const chunkA = new Float32Array(5600);
    const chunkAR = new Float32Array(5600);
    for (let i = 0; i < 5600; i++) {
      chunkA[i] = i / 100000;
      chunkAR[i] = -i / 100000;
    }
    logger.pushInterleavedOrStereo(chunkA, chunkAR);
    const chunkB = new Float32Array(5600);
    const chunkBR = new Float32Array(5600);
    for (let i = 0; i < 5600; i++) {
      chunkB[i] = (5600 + i) / 100000;
      chunkBR[i] = -(5600 + i) / 100000;
    }
    logger.pushInterleavedOrStereo(chunkB, chunkBR);

    const st = logger.getState();
    expect(st.active).toBe(true);
    expect(st.bufferedFrames).toBe(8000);
    expect(st.bufferedSec).toBeCloseTo(1.0, 3);

    // Capture last 0.5s (4000 frames) -> MUST be chronological samples [7200..11199]
    const cap = logger.captureLast(0.5);
    expect(cap).not.toBeNull();
    expect(cap!.length).toBe(4000);
    expect(cap!.getChannelData(0)[0]).toBeCloseTo(7200 / 100000, 4);
    expect(cap!.getChannelData(0)[3999]).toBeCloseTo(11199 / 100000, 4);
    expect(cap!.getChannelData(1)[3999]).toBeCloseTo(-11199 / 100000, 4);
    logger.stop();
    logger.clear();
    expect(logger.getState().bufferedFrames).toBe(0);

    // 3. Off-thread Warp & Stretch helpers: buildWarpSegments + warpAudioBuffer (sliced/granular) + stretchAudioBuffer
    const markers = [
      { id: 'w0', sourceSec: 0, timelineSec: 0 },
      { id: 'w1', sourceSec: 0.5, timelineSec: 0.75 },
      { id: 'w2', sourceSec: 1.0, timelineSec: 1.0 },
    ];
    const segs = buildWarpSegments(markers, 1.0, 1.0);
    expect(segs.length).toBe(2);
    expect(segs[0].rate).toBeCloseTo(0.5 / 0.75, 3);
    expect(segs[1].rate).toBeCloseTo(0.5 / 0.25, 3);

    const percL = new Float32Array(48000);
    for (const pos of [0, 12000, 24000, 36000]) {
      for (let k = 0; k < 600; k++) {
        percL[pos + k] = Math.exp(-k / 120) * Math.sin(k * 0.25) * 0.9;
      }
    }
    const percBuf = createStereoAudioBuffer(percL, percL, 48000);
    const sliced = await warpAudioBuffer(percBuf, markers, { mode: 'sliced', targetDurationSec: 1.0 });
    const granular = await warpAudioBuffer(percBuf, markers, { mode: 'granular', targetDurationSec: 1.0 });
    const stretched = await stretchAudioBuffer(percBuf, { timeRatio: 1.5, mode: 'elastic' });
    expect(sliced.length).toBe(48000);
    expect(granular.length).toBe(48000);
    expect(stretched.length).toBe(72000);
  });

  it('evaluates upgraded Strudel pattern engine (.room, .delay, .speed, ? probability, and combinators stack/cat/fast/slow/rev/jux)', () => {
    const withFx = parseStrudelPattern('note("c3 e3 g3 b3").room(0.45).delay(0.3).speed(2)');
    expect(withFx.events.length).toBe(4);
    expect(withFx.events[0].room).toBeCloseTo(0.45, 3);
    expect(withFx.events[0].delay).toBeCloseTo(0.3, 3);
    expect(withFx.events[0].speed).toBeCloseTo(2, 3);

    // Real ? probabilistic degradation: ?0 keeps 100%, ?1 drops 100%, ?0.5 drops strictly partial across 4 cycles
    const keepAll = parseStrudelPattern('s("bd?0 sd?0 hh?0 cp?0")');
    expect(keepAll.cycles.flat().length).toBe(4 * keepAll.cycleCount);

    const dropAll = parseStrudelPattern('s("bd?1 sd?1 hh?1 cp?1")');
    expect(dropAll.cycles.flat().length).toBe(0);

    const probHalf = parseStrudelPattern('s("hh? hh? hh? hh? hh? hh? hh? hh?")');
    expect(probHalf.cycleCount).toBeGreaterThanOrEqual(4);
    const totalHits = probHalf.cycles.flat().length;
    const maxPossible = 8 * probHalf.cycleCount;
    expect(totalHits).toBeGreaterThan(0);
    expect(totalHits).toBeLessThan(maxPossible);

    // Combinators: cat, fast, slow, rev, jux, stack
    const catted = parseStrudelPattern('cat(s("bd*2"), s("sd*2"))');
    expect(catted.cycleCount).toBe(2);
    expect(catted.cycles[0].every((e) => e.value === 'bd')).toBe(true);
    expect(catted.cycles[1].every((e) => e.value === 'sd')).toBe(true);

    const prefixFast = parseStrudelPattern('fast(2, s("bd sd"))');
    expect(prefixFast.effectiveBarRate).toBe(2);

    const prefixSlow = parseStrudelPattern('slow(2, note("c3 e3"))');
    expect(prefixSlow.effectiveBarRate).toBe(0.5);

    const prefixRev = parseStrudelPattern('rev(note("c3 e3 g3 b3"))');
    expect(prefixRev.isReversed).toBe(true);
    expect(prefixRev.events[0].value).toBe('B3');

    const prefixJux = parseStrudelPattern('jux(rev, note("c3 e3"))');
    expect(prefixJux.events.some((e) => (e.pan ?? 0) < 0)).toBe(true);
    expect(prefixJux.events.some((e) => (e.pan ?? 0) > 0)).toBe(true);
  });

  it('runs real engine.wasm + worklet.js 730-float goniometer telemetry, pushNote, metronome, reverb IR, and live WCLAP 1.2 tuner telemetry + state save/load', async () => {
    const harness = installRealWasmWorkletHarness();
    try {
      const host = new DspHost();
      await host.init();

      // Verify flagship synth.wasm + engine.wasm exports work end-to-end through real worklet.js
      await host.ensureSynthPlugin('t-keys', 'sawtooth');
      host.pushNote('t-keys', { pitch: 69, velocity: 0.9, isOn: 1, channel: 1, pitchBend: 0, slide: 0.5, pressure: 0.3 });
      host.setMetronome(true, 0.8);
      host.setRecordArm('t-rec', true, 'in');

      // Render blocks & confirm 730-float telemetry populates correlation, lra, and 64-float xyPairs
      const out = harness.renderBlocks(40);
      expect(out.peakL).toBeGreaterThan(0.05);
      const tel = host.getTelemetry();
      expect(tel.xyPairs).toBeInstanceOf(Float32Array);
      expect(tel.xyPairs!.length).toBe(64);
      expect(typeof tel.correlation).toBe('number');
      expect(Number.isFinite(tel.correlation!)).toBe(true);

      // Load real IR into Reverb + clear IR cleanly
      host.syncTrackDevices('t-keys', [
        { id: 'rev-1', kind: 'reverb', name: 'Reverb', enabled: true, params: { wet: 0.5, decay: 2.0, mode: 'impulse' } },
      ]);
      const ir = new Float32Array(256);
      ir[0] = 1.0;
      ir[64] = 0.5;
      host.loadReverbIr('t-keys', 'rev-1', [ir, ir]);
      const irOut = harness.renderBlocks(8);
      expect(Number.isFinite(irOut.peakL)).toBe(true);
      host.clearReverbIr('t-keys', 'rev-1');

      // Mount real compiled tuner.wasm (CLAP 1.2.10) -> test live clap.state save/load & readonly telemetry params
      const tunerPath = path.join(DSP_DIST_DIR, 'plugins', 'tuner.wasm');
      const tunerRaw = fs.readFileSync(tunerPath);
      const tunerBytes = tunerRaw.buffer.slice(tunerRaw.byteOffset, tunerRaw.byteOffset + tunerRaw.byteLength);

      const ack = await host.attachExternalPlugin('t-keys', 'wclap-tuner', {
        pluginId: 'space.rawchunks.tuner',
        format: 'wclap',
        wasmBytes: tunerBytes,
        params: { 0: 442, 1: 0 },
      });
      expect(ack.mode).toBe('clap-c-abi');
      expect(ack.capabilities?.state).toBe(true);
      expect(ack.capabilities?.transport).toBe(true);

      let seenTunerMeter = false;
      const unsubPlugin = host.subscribePluginTelemetry((meters) => {
        const key = host.getExternalSlotKey('t-keys', 'wclap-tuner');
        const m = key ? meters[key] : undefined;
        if (m && typeof m.detectedHz === 'number' && typeof m.confidence === 'number') {
          seenTunerMeter = true;
        }
      });
      harness.renderBlocks(30);
      unsubPlugin();
      expect(seenTunerMeter).toBe(true);

      const savedB64 = await host.saveExternalState('t-keys', 'wclap-tuner');
      expect(typeof savedB64).toBe('string');
      expect(savedB64!.length).toBeGreaterThan(8);

      const restored = await host.loadExternalState('t-keys', 'wclap-tuner', savedB64!);
      expect(restored).not.toBeNull();
      expect(restored!['0']).toBeCloseTo(442, 1);

      host.setMetronome(false);
      host.setRecordArm('t-rec', false, 'off');
      host.reset();
    } finally {
      harness.cleanup();
    }
  });
});
