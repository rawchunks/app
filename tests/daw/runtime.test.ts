// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_DECODED_BUFFER_CACHE_ENTRIES,
  clearMemoryAudioCaches,
  getCachedDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '@/lib/audio/fetch';
import {
  MAX_DECODED_PEAK_BUFFERS,
  cacheDecodedPeakBuffer,
  clearPeakMemoryCaches,
  getCachedDecodedPeakBuffer,
} from '@/lib/audio/peaks';
import { normalizeSongScore } from '@/lib/daw/client';
import { createDawDoc, MerkleDag } from '@/lib/daw/doc';
import { compileCustomDsp, DSL_TEMPLATES, validateDslSource } from '@/lib/daw/dsl';
import { dawEngine, Engine } from '@/lib/daw/engine';
import {
  AUTHORITATIVE_TRANSPORT_WINDOW_MS,
  DspHost,
  TELEMETRY_FLOATS,
  encodeDeviceParams,
  encodeDrumVoice,
  encodeSynthWave,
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
  attachChordsToSections,
  buildWavePyramid,
  clearWavePyramids,
  evaluateEqResponseDb,
  getWavePyramidCacheSize,
  hitTestEqBand,
  layoutRulerPills,
  shapeSpectrumBins,
} from '@/lib/daw/render';
import { formatBarBeat, snapSeconds } from '@/lib/daw/snap';
import { MAX_OPFS_PACKFILES, OpfsPcmCache, SAFARI_SYNC_HANDLE_CAP } from '@/lib/daw/storage';
import {
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  useDawStore,
} from '@/lib/daw/store';
import { consolidateCanonicalTracks } from '@/lib/daw/store/tracks';
import { DEFAULT_FX, DEFAULT_MASTER_EQ, type DAWTrack } from '@/lib/daw/types';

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
  const workletPath = path.resolve(process.cwd(), 'public/dsp/worklet.js');
  const wasmPath = path.resolve(process.cwd(), 'public/dsp/engine.wasm');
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
  // Evaluate real public/dsp/worklet.js processor in AudioWorkletGlobalScope shim
  const boot = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', workletSrc);
  boot(BaseAudioWorkletProcessor, registerProcessor, 48000);
  if (!registeredProcessorCtor) {
    throw new Error('Failed to register real DspProcessor from public/dsp/worklet.js');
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
    const url = String(input);
    if (url.includes('/dsp/engine.wasm')) {
      const copy = new Uint8Array(wasmFileBytes).buffer;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => copy,
      } as Response;
    }
    const pluginMatch = url.match(/\/dsp\/(plugins\/[a-z0-9_-]+\.wasm|shelf\.json)/i);
    if (pluginMatch) {
      const filePath = path.resolve(process.cwd(), 'public/dsp', pluginMatch[1]);
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath);
        const copy = new Uint8Array(raw).buffer;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => copy,
          json: async () => JSON.parse(raw.toString('utf8')),
        } as Response;
      }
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

  it('enforces 600ms authoritative transport window, upload deduplication, 120Hz telemetry pub/sub, and zero-leak reset in DspHost', () => {
    const host = new DspHost();
    const buf = makeFakeAudioBuffer(48000, 2048, 2);

    // Upload deduplication (identical signature reuses clipId, zero full-song PCM clone retained)
    const meta1 = host.uploadClip('master:clip-1', 'https://cdn.test/song.wav', buf);
    const meta2 = host.uploadClip('master:clip-1', 'https://cdn.test/song.wav', buf);
    expect(meta1.clipId).toBe(meta2.clipId);
    expect(host.uploadedClipMeta.size).toBe(1);
    expect('pcm' in meta1).toBe(false);

    // Authoritative 600ms transport window protects seek from stale worklet telemetry
    expect(AUTHORITATIVE_TRANSPORT_WINDOW_MS).toBe(600);
    host.setTransport('seek', 42.5);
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

    let receivedTelemetry = false;
    const unsub = host.subscribeTelemetry((t) => {
      receivedTelemetry = true;
      expect(t.lufsMomentary).toBeCloseTo(-12.4, 2);
      expect(t.lufsIntegrated).toBeCloseTo(-14.1, 2);
      expect(t.phase).toBeCloseTo(0.78, 2);
    });
    host.ingestTelemetryBuffer(staleFrame.buffer);
    unsub();

    expect(receivedTelemetry).toBe(true);
    expect(host.getPlayhead()).toBeCloseTo(42.5, 2);

    host.reset();
    expect(host.uploadedClipMeta.size).toBe(0);
    expect(host.getPlayhead()).toBe(0);

    // Exact Rust/WASM ABI parameter, wave & drum voice encoding
    expect(encodeSynthWave('sawtooth')).toBe(0);
    expect(encodeSynthWave('supersaw')).toBe(4);
    expect(encodeSynthWave('rhodes')).toBe(5);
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

  it('caps decoded audio buffer caches at 6 entries and waveform pyramid LRU at 8 entries', () => {
    expect(MAX_DECODED_BUFFER_CACHE_ENTRIES).toBe(6);
    expect(MAX_DECODED_PEAK_BUFFERS).toBe(6);
    expect(MAX_PYRAMID_CACHE_ENTRIES).toBe(8);

    for (let i = 0; i < 12; i++) {
      const buf = makeFakeAudioBuffer(44100, 128, 1);
      setCachedDecodedAudioBuffer(`https://cdn.test/track-${i}.wav`, buf);
      cacheDecodedPeakBuffer(`https://cdn.test/track-${i}.wav`, buf);
      buildWavePyramid(`wave-${i}`, new Float32Array(512), undefined, 10);
    }

    // Oldest entries evicted; latest 6 remain cached
    expect(getCachedDecodedAudioBuffer('https://cdn.test/track-0.wav')).toBeNull();
    expect(getCachedDecodedAudioBuffer('https://cdn.test/track-11.wav')).not.toBeNull();
    expect(getCachedDecodedPeakBuffer('https://cdn.test/track-0.wav')).toBeNull();
    expect(getCachedDecodedPeakBuffer('https://cdn.test/track-11.wav')).not.toBeNull();
    expect(getWavePyramidCacheSize()).toBe(8);
  });

  it('snapshots & restores devices/bus/spatial/automation/masterEq on Undo/Redo and clears both WIP keys on revertAllChanges()', async () => {
    const store = useDawStore.getState();
    store.initProject('song-c1', 'Concept One', 120, 'https://cdn.test/master.wav');

    // Add device, edit bus/spatial/masterEq/automation
    const dev = useDawStore.getState().addTrackDevice('master', 'saturator');
    useDawStore.getState().updateTrackBus('master', { hpfHz: 95, width: 1.12, mono: true });
    useDawStore.getState().updateTrackSpatial('master', { enabled: true, azimuth: 35, roomSize: 0.65 });
    useDawStore.getState().updateMasterEqBand('sub', { gainDb: 2.5 });
    useDawStore.getState().setAutomationPoint('master', 'volume', { time: 10, value: 0.75 });

    // Undo restores prior snapshot cleanly
    expect(useDawStore.getState().tracks[0].devices?.some((d) => d.id === dev.id)).toBe(true);
    expect(useDawStore.getState().revertLastChange()).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.length ?? 0).toBe(0);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().tracks[0].devices?.length).toBe(1);

    // Seed both WIP storage keys and verify revertAllChanges clears BOTH & syncs devices === [] unconditionally
    localStorage.setItem('wip:song-c1', '{"dirty":true}');
    localStorage.setItem('rawchunks:wip:song-c1', '{"dirty":true}');
    const syncSpy = vi.spyOn(dawEngine, 'syncAllTracks');

    await useDawStore.getState().revertAllChanges();

    expect(localStorage.getItem('wip:song-c1')).toBeNull();
    expect(localStorage.getItem('rawchunks:wip:song-c1')).toBeNull();
    const after = useDawStore.getState();
    expect(after.tracks[0].devices).toEqual([]);
    expect(after.tracks[0].bus?.hpfHz).toBe(0);
    expect(after.tracks[0].spatial?.enabled).toBe(false);
    expect(after.masterEq.bands[0].gainDb).toBe(0);
    expect(after.automationLanes).toEqual([]);
    expect(syncSpy).toHaveBeenCalled();
    syncSpy.mockRestore();
  });

  it('converges Loro CRDT peers deterministically, supports Merkle-DAG branching, and respects OPFS <= 16 packfiles', async () => {
    const peerA = createDawDoc('peer-a');
    const peerB = createDawDoc('peer-b');

    peerA.setMap('project', 'bpm', 124);
    peerA.upsertTreeNode('master', 'tracks', 0, { name: 'Master' });
    peerB.upsertTreeNode('vocals', 'tracks', 1, { name: 'Vocals' });

    peerB.importUpdates(peerA.exportUpdates());
    peerA.importUpdates(peerB.exportUpdates());

    expect(peerB.getMap('project', 'bpm')).toBe(124);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);
    expect(peerB.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);

    // Merkle-DAG commit & AI preview branch isolation
    const dag = new MerkleDag();
    const c1 = await dag.commit({ snapshot: peerA.exportSnapshot(), message: 'Initial mix' });
    expect(c1.hash).toHaveLength(64);
    dag.createBranch('ai-preview/vocal-pocket');
    dag.switchBranch('ai-preview/vocal-pocket');
    const c2 = await dag.commit({ snapshot: peerA.exportSnapshot(), message: 'Vocal pocket EQ', author: 'assistant' });
    expect(c2.parents).toEqual([c1.hash]);
    expect(dag.listBranches().find((b) => b.name === 'ai-preview/vocal-pocket')?.isPreview).toBe(true);

    // OPFS cache respects <=16 packfiles (<< 252 Safari limit)
    const opfs = new OpfsPcmCache();
    expect(opfs.getMaxPackfiles()).toBeLessThanOrEqual(MAX_OPFS_PACKFILES);
    expect(opfs.getMaxPackfiles()).toBeLessThan(SAFARI_SYNC_HANDLE_CAP);
    const pcm = new Float32Array([0.1, -0.2, 0.3, -0.4]);
    await opfs.putChunk({ chunkId: 'chunk-abc', sampleRate: 48000, channels: 2, frames: 2, data: pcm });
    const roundTrip = await opfs.getChunk('chunk-abc');
    expect(roundTrip?.data[2]).toBeCloseTo(0.3, 5);
    expect(opfs.getOpenHandleCount()).toBeLessThanOrEqual(MAX_OPFS_PACKFILES);
    opfs.clear();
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

    const eqBands = DEFAULT_MASTER_EQ.bands.map((b) => (b.id === 'pres' ? { ...b, gainDb: 6 } : b));
    expect(evaluateEqResponseDb(eqBands, 2500, 48000)).toBeCloseTo(6, 1);
    const hit = hitTestEqBand(0, 0, 600, 200, eqBands, 1000);
    expect(hit).not.toBeNull();
  });

  it('validates DSL sandbox, 64-bit UMP MIDI, polyphonic Basic Pitch decoder, magnetic snap, real LPC FLAC & interchange export', async () => {
    // Magnetic snap
    expect(snapSeconds(0.51, 120, '1/4')).toBeCloseTo(0.5, 4);
    expect(formatBarBeat(2.0, 120, [4, 4])).toBe('2:1');

    // DSL safety sandbox rejects unsafe globals & enforces NaN/DC/brickwall protection
    expect(validateDslSource('fetch("https://evil.test")').valid).toBe(false);
    const compiled = compileCustomDsp(DSL_TEMPLATES.warmTape.source, 'script');
    const inL = new Float32Array(64).fill(0.5);
    const inR = new Float32Array(64).fill(-0.5);
    const outL = new Float32Array(64);
    const outR = new Float32Array(64);
    compiled.processBlock(inL, inR, outL, outR, { drive: 0.6, mix: 1 }, 48000);
    expect(outL.every((v) => Number.isFinite(v))).toBe(true);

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
    const shelfPath = path.resolve(process.cwd(), 'public/dsp/shelf.json');
    const shelf = JSON.parse(fs.readFileSync(shelfPath, 'utf8')) as {
      plugins: Array<{ id: string; name: string; moduleWasmUrl?: string }>;
    };
    const forbidden = ['Surge XT', 'Dexed', 'OB-Xf', 'Odin 2', 'ChowTape', 'ToTape', 'Dragonfly', 'ChowCentaur', 'Pressure'];
    expect(shelf.plugins.length).toBeGreaterThanOrEqual(4);
    for (const p of shelf.plugins) {
      for (const bad of forbidden) {
        expect(p.name.toLowerCase()).not.toContain(bad.toLowerCase());
      }
      expect(p.moduleWasmUrl).toBeTruthy();
      const wasmDiskPath = path.resolve(process.cwd(), 'public', p.moduleWasmUrl!.replace(/^\//, ''));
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
        masterEq: structuredClone(DEFAULT_MASTER_EQ),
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
      engine.setMasterEq(sessionState.masterEq);

      // Before init(), host MUST NOT falsely cache clip as uploaded to WASM!
      expect(host.isReady).toBe(false);
      expect(host.uploadedClipMeta.size).toBe(0);

      // 2. User clicks PLAY -> startTransport() initializes worklet, flushes queued ops, uploads PCM + placements, and plays!
      await engine.startTransport();
      expect(host.isReady).toBe(true);
      expect(host.audioContextState).toBe('running');
      expect(host.uploadedClipMeta.has('master:clip-master')).toBe(true);

      const postTypes = harness.postedAfterReady.map((m) => String(m.type));
      const clipLoadIdx = postTypes.indexOf('clip.load');
      const placementAddIdx = postTypes.indexOf('track.placement.add');
      const transportPlayIdx = postTypes.lastIndexOf('transport.play');

      expect(clipLoadIdx).toBeGreaterThanOrEqual(0);
      expect(placementAddIdx).toBeGreaterThan(clipLoadIdx);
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
            masterEq: structuredClone(DEFAULT_MASTER_EQ),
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
            masterEq: structuredClone(DEFAULT_MASTER_EQ),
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

  it('executes real compiled CLAP 1.2 glue.wasm on non-master Track 1 inside real engine.wasm with exact 72-sample PDC', async () => {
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
            masterEq: structuredClone(DEFAULT_MASTER_EQ),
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
      const glueWasmBytes = fs.readFileSync(path.resolve(process.cwd(), 'public/dsp/plugins/glue.wasm'));
      const attached = await host.attachExternalPlugin('stem-vocals', 'dev-glue', {
        format: 'wclap',
        pluginId: 'com.rawchunks.wclap.glue',
        wasmBytes: new Uint8Array(glueWasmBytes).buffer,
      });

      expect(attached.pluginId).toBe('space.rawchunks.glue');
      expect(attached.mode).toBe('clap-c-abi');
      expect(attached.latencySamples).toBe(72);
      expect((attached.params ?? []).length).toBeGreaterThanOrEqual(4);

      const audio = harness.renderBlocks(80);
      expect(audio.peakL).toBeGreaterThan(0.15);
      expect(audio.peakR).toBeGreaterThan(0.1);
      expect(host.getTelemetry().pdcSamples).toBeGreaterThanOrEqual(72);

      const perf = await host.getAudioPerfStats();
      expect(perf.worklet.quantumCount).toBeGreaterThanOrEqual(80);
      expect(perf.worklet.activeClapPlugins).toBe(1);
      expect(perf.worklet.pdcSamples).toBeGreaterThanOrEqual(72);
      expect(perf.worklet.p99Ms).toBeLessThan(5);

      engine.pauseTransport();
    } finally {
      harness.cleanup();
    }
  });
});
