// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEVICE_KIND_MAP, PLUGIN_SLUGS } from '@rawchunks/dsp';
import { setCachedDecodedAudioBuffer, clearMemoryAudioCaches } from '@/lib/audio/fetch';
import { Engine } from '@/lib/daw/engine';
import { DspHost } from '@/lib/daw/host';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  ORBIT_PLUGIN_ID,
  createSynthDevice,
  type DAWTrack,
} from '@/lib/daw/types';
import {
  clearHrirCache,
  fetchHrirBytes,
  fetchPluginShelf,
  verifyWclapBlake3,
  wclapHost,
} from '@/lib/daw/wclap';
import { handleBounceRequest } from '@/lib/daw/worker/bounce';

const nodeRequire = createRequire(import.meta.url);
const DSP_DIST_DIR = path.dirname(nodeRequire.resolve('@rawchunks/dsp/engine.wasm'));

const EXPECTED_PLUGINS = [
  'space.rawchunks.align',
  'space.rawchunks.amp',
  'space.rawchunks.conv',
  'space.rawchunks.deess',
  'space.rawchunks.denoise',
  'space.rawchunks.formant',
  'space.rawchunks.gate',
  'space.rawchunks.glitch',
  'space.rawchunks.granule',
  'space.rawchunks.midifx',
  'space.rawchunks.modal',
  'space.rawchunks.mtrans',
  'space.rawchunks.phase',
  'space.rawchunks.plate',
  'space.rawchunks.repair',
  'space.rawchunks.sculptor',
  'space.rawchunks.shift',
  'space.rawchunks.space',
  'space.rawchunks.split',
  'space.rawchunks.swarm',
  'space.rawchunks.synth',
  'space.rawchunks.tuner',
  'space.rawchunks.vocoder',
] as const;

const RETIRED_PLUGINS = [
  'space.rawchunks.tape',
  'space.rawchunks.hall',
  'space.rawchunks.fold',
  'space.rawchunks.glue',
  'space.rawchunks.transient',
] as const;

function makeAudioBuffer(left: Float32Array, right?: Float32Array, sr = 48000): AudioBuffer {
  const r = right ?? left;
  return {
    sampleRate: sr,
    length: left.length,
    duration: left.length / sr,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : r),
  } as unknown as AudioBuffer;
}

function rms(buf: Float32Array, start = 0, end = buf.length): number {
  let acc = 0;
  const lo = Math.max(0, start);
  const hi = Math.min(buf.length, end);
  for (let i = lo; i < hi; i++) acc += buf[i] * buf[i];
  return Math.sqrt(acc / Math.max(1, hi - lo));
}

function peak(buf: Float32Array, start = 0, end = buf.length): number {
  let m = 0;
  const lo = Math.max(0, start);
  const hi = Math.min(buf.length, end);
  for (let i = lo; i < hi; i++) {
    const a = Math.abs(buf[i]);
    if (a > m) m = a;
  }
  return m;
}

function hfEnergyRatio(buf: Float32Array, start = 0, end = buf.length): number {
  const lo = Math.max(1, start);
  const hi = Math.min(buf.length, end);
  let sigSq = 0;
  let diffSq = 0;
  for (let i = lo; i < hi; i++) {
    const v = buf[i];
    const d = v - buf[i - 1];
    sigSq += v * v;
    diffSq += d * d;
  }
  return sigSq > 1e-12 ? Math.sqrt(diffSq / sigSq) : 0;
}

function installDiskDspFetch(opts?: { corruptHrir?: boolean }): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let diskPath: string | null = null;
    if (rawUrl.includes('engine.wasm')) {
      diskPath = path.join(DSP_DIST_DIR, 'engine.wasm');
    } else if (rawUrl.includes('shelf.json')) {
      diskPath = path.join(DSP_DIST_DIR, 'shelf.json');
    } else if (rawUrl.includes('hrir.bin')) {
      diskPath = path.join(DSP_DIST_DIR, 'assets', 'hrir.bin');
    } else {
      const lower = rawUrl.toLowerCase();
      for (const slug of PLUGIN_SLUGS) {
        if (lower.includes(`/${slug}.wasm`) || lower.includes(`/${slug}-`) || lower.endsWith(`${slug}.wasm`)) {
          diskPath = path.join(DSP_DIST_DIR, 'plugins', `${slug}.wasm`);
          break;
        }
      }
    }
    if (diskPath && fs.existsSync(diskPath)) {
      const raw = new Uint8Array(fs.readFileSync(diskPath));
      if (opts?.corruptHrir && diskPath.endsWith('hrir.bin')) {
        raw[raw.byteLength - 1] ^= 0xff;
      }
      const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => ab,
        json: async () => JSON.parse(Buffer.from(raw).toString('utf8')),
      } as unknown as Response;
    }
    return origFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

function installWorkletHarness() {
  const workletSrc = fs.readFileSync(path.join(DSP_DIST_DIR, 'worklet.js'), 'utf8');
  let ProcessorCtor: (new () => any) | null = null;
  class BaseAudioWorkletProcessor {
    public port: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any) => void };
    constructor() {
      this.port = { onmessage: null, postMessage: () => {} };
    }
  }
  const boot = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', workletSrc);
  boot(BaseAudioWorkletProcessor, (_n: string, c: new () => any) => {
    ProcessorCtor = c;
  }, 48000);
  if (!ProcessorCtor) throw new Error('Could not load DspProcessor from worklet.js');

  let activeProc: any = null;
  class MockAudioContext {
    public sampleRate = 48000;
    public state: AudioContextState = 'running';
    public destination = {};
    public audioWorklet = { addModule: async () => {} };
    public async resume() {
      this.state = 'running';
    }
    public async suspend() {
      this.state = 'suspended';
    }
  }
  class MockAudioWorkletNode {
    public port: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any) => void };
    constructor() {
      const proc = new ProcessorCtor!();
      activeProc = proc;
      const nodePort: { onmessage: ((ev: { data: any }) => void) | null; postMessage: (msg: any) => void } = {
        onmessage: null,
        postMessage: (msg: any) => {
          proc.port.onmessage?.({ data: msg });
        },
      };
      proc.port.postMessage = (msg: any) => {
        nodePort.onmessage?.({ data: msg });
      };
      this.port = nodePort;
    }
    public connect() {}
  }

  const origCtx = (window as any).AudioContext;
  const origNode = (globalThis as any).AudioWorkletNode;
  (window as any).AudioContext = MockAudioContext;
  (globalThis as any).AudioWorkletNode = MockAudioWorkletNode;

  const renderFrames = (blocks: number): { left: Float32Array; right: Float32Array } => {
    if (!activeProc) throw new Error('AudioWorklet processor not active');
    const left = new Float32Array(blocks * 128);
    const right = new Float32Array(blocks * 128);
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    for (let b = 0; b < blocks; b++) {
      outL.fill(0);
      outR.fill(0);
      activeProc.process([], [[outL, outR]]);
      left.set(outL, b * 128);
      right.set(outR, b * 128);
    }
    return { left, right };
  };

  return {
    renderFrames,
    cleanup: () => {
      (window as any).AudioContext = origCtx;
      (globalThis as any).AudioWorkletNode = origNode;
    },
  };
}

describe('Zero-Redundancy 15 Stock + 23 .wclap + BLAKE3 HRIR Roster Proofs', () => {
  afterEach(() => {
    clearMemoryAudioCaches();
    clearHrirCache();
    wclapHost.destroyAll();
  });

  it('1. verifies exact 15 stock core devices, exact 23 studio plugins, size budgets (<2.0 MiB engine, <150 KB space), and HRIR BLAKE3 integrity (fail-closed)', async () => {
    const stockKeys = Object.keys(DEVICE_KIND_MAP);
    const distinctRustIds = new Set(Object.values(DEVICE_KIND_MAP).filter((v) => v > 0));
    expect(distinctRustIds.size).toBe(15);
    expect(distinctRustIds.has(15)).toBe(true);
    expect(distinctRustIds.has(10)).toBe(false);
    expect(distinctRustIds.has(11)).toBe(false);
    expect(stockKeys).toContain('clipper');
    expect(stockKeys).not.toContain('spatial');
    expect(stockKeys).not.toContain('synth');

    const shelfRaw = JSON.parse(
      fs.readFileSync(path.join(DSP_DIST_DIR, 'shelf.json'), 'utf8'),
    ) as {
      version: string;
      assets: { hrir: { path: string; blake3: string } };
      plugins: Array<{ id: string; license: string }>;
    };
    expect(shelfRaw.version).toBe('0.5.0');
    expect(shelfRaw.plugins).toHaveLength(23);
    const ids = shelfRaw.plugins.map((p) => p.id).sort();
    expect(ids).toEqual([...EXPECTED_PLUGINS].sort());
    for (const retired of RETIRED_PLUGINS) {
      expect(ids).not.toContain(retired);
    }
    const ALLOWED_PERMISSIVE_SPDX = new Set([
      'MIT',
      'MIT AND CC-BY-4.0',
      'MIT AND BSD-3-Clause',
      'MIT AND BSD-3-Clause-Clear AND AOM-Patent-1.0',
    ]);
    expect(shelfRaw.plugins.every((p) => ALLOWED_PERMISSIVE_SPDX.has(p.license))).toBe(true);

    const engineSize = fs.statSync(path.join(DSP_DIST_DIR, 'engine.wasm')).size;
    const spaceSize = fs.statSync(path.join(DSP_DIST_DIR, 'plugins', 'space.wasm')).size;
    const hrirBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'assets', 'hrir.bin')));
    expect(engineSize).toBeLessThan(2.0 * 1024 * 1024);
    expect(spaceSize).toBeLessThan(150 * 1024);
    expect(hrirBytes.byteLength).toBeGreaterThan(50 * 1024);

    // Valid HRIR fetch & BLAKE3 check succeeds & caches cleanly
    const restoreGood = installDiskDspFetch();
    try {
      const hrirCheck = await verifyWclapBlake3(hrirBytes, shelfRaw.assets.hrir.blake3);
      expect(hrirCheck.ok).toBe(true);

      const shelf = await fetchPluginShelf();
      expect(shelf).toHaveLength(23);
      const loaded = await fetchHrirBytes();
      expect(loaded.byteLength).toBe(hrirBytes.byteLength);
      expect(loaded[0]).toBe(0x52); // 'R'
      expect(loaded[1]).toBe(0x43); // 'C'
      expect(loaded[2]).toBe(0x48); // 'H'
      expect(loaded[3]).toBe(0x52); // 'R'
    } finally {
      restoreGood();
    }

    // Corrupted HRIR fails CLOSED (zero analytic fallback!)
    clearHrirCache();
    const restoreBad = installDiskDspFetch({ corruptHrir: true });
    try {
      let failed = false;
      try {
        await fetchHrirBytes();
      } catch (err) {
        failed = true;
        expect(err instanceof Error ? err.message : String(err)).toContain('integrity');
      }
      expect(failed).toBe(true);
    } finally {
      restoreBad();
    }
  });

  it('2. renders real binaural convolution with space.wasm + BLAKE3-verified hrir.bin BOTH live (worklet.js) AND offline (Engine + worker/bounce.ts)', async () => {
    const sr = 48000;
    const frames = Math.round(sr * 0.5);
    // Broadband deterministic impulse-modulated tone so HRTF directional cues are crisp
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      mono[i] =
        0.22 * Math.sin(2 * Math.PI * 650 * t) +
        0.18 * Math.sin(2 * Math.PI * 1950 * t) +
        0.14 * Math.sin(2 * Math.PI * 4200 * t);
    }
    const url = 'https://cdn.test/space-hrir-proof.wav';
    setCachedDecodedAudioBuffer(url, makeAudioBuffer(mono, mono, sr));

    const restoreFetch = installDiskDspFetch();
    const harness = installWorkletHarness();
    try {
      // A. LIVE AudioWorklet: mount space.wasm + hrir.bin on Track 1 via host.setTrackSpatial
      const host = new DspHost();
      await host.init();
      host.uploadClip('space-live', url, makeAudioBuffer(mono, mono, sr));
      host.setTrackMixer('t-space', { volume: 1, pan: 0, muted: false, solo: false });
      host.setTrackPlacements('t-space', [{ clipKey: 'space-live', startSec: 0, offsetSec: 0, durationSec: 0.5, gain: 1 }]);
      await host.ensureTrackSpatial('t-space', {
        ...DEFAULT_SPATIAL,
        enabled: true,
        azimuth: 90, // hard right -> R louder than L
        elevation: 0,
        distance: 1.0,
        spread: 0,
        roomSize: 0,
        mode: 'object',
      });
      host.setTransport('play', 0);
      const liveRight = harness.renderFrames(80);
      const liveRmsL = rms(liveRight.left, 2048);
      const liveRmsR = rms(liveRight.right, 2048);
      expect(liveRmsR).toBeGreaterThan(0.05);
      const liveIldDb = 20 * Math.log10(liveRmsR / Math.max(1e-9, liveRmsL));
      expect(liveIldDb).toBeGreaterThan(4.0);

      // B. OFFLINE Engine render (via track.spatial -> space.wasm + verified hrir.bin): +90 deg vs -90 deg
      const makeSpatialTrack = (azimuth: number): DAWTrack => ({
        id: 'master',
        name: 'Master',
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
        spatial: {
          ...DEFAULT_SPATIAL,
          enabled: true,
          azimuth,
          elevation: 0,
          distance: 1.0,
          spread: 0,
          roomSize: 0,
          mode: 'object',
        },
        clips: [{ id: 'c1', name: 'Mono', url, startTime: 0, offset: 0, duration: 0.5 }],
      });

      const renderAz = async (az: number) => {
        const eng = new Engine(true, false, {
          getState: () => ({
            tracks: [makeSpatialTrack(az)],
            takes: [],
            duration: 0.5,
            bpm: 120,
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'master',
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        });
        return eng.renderPcm(['master'], 0.5, 0, { sampleRate: sr });
      };

      const offRight = await renderAz(90);
      const offLeft = await renderAz(-90);
      const offRightIld = 20 * Math.log10(rms(offRight.channels[1], 2048) / Math.max(1e-9, rms(offRight.channels[0], 2048)));
      const offLeftIld = 20 * Math.log10(rms(offLeft.channels[0], 2048) / Math.max(1e-9, rms(offLeft.channels[1], 2048)));
      expect(offRightIld).toBeGreaterThan(4.0);
      expect(offLeftIld).toBeGreaterThan(4.0);

      // C. OFFLINE worker/bounce.ts direct path with hrirBytes
      const spaceBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins', 'space.wasm')));
      const hrirBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'assets', 'hrir.bin')));
      const workerRes = await handleBounceRequest({
        id: 701,
        kind: 'renderOffline',
        sampleRate: sr,
        startSec: 0,
        durationSec: 0.4,
        format: 0,
        returnPcm: true,
        clips: [{ clipId: 1, sampleRate: sr, left: mono.slice(0, Math.round(sr * 0.4)), right: mono.slice(0, Math.round(sr * 0.4)) }],
        commands: [
          { fn: 'track_create', args: [1] },
          { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
          { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.4, 0, 0, 1.0] },
          { fn: 'device_add', args: [1, 3, 16, -1] },
          { fn: 'device_set_bypass', args: [1, 3, 0] },
          { fn: 'device_set_param', args: [1, 3, 0, 1.0] },
          { fn: 'device_set_param', args: [1, 3, 1, 0.0] },
          { fn: 'device_set_param', args: [1, 3, 3, 1.0] },
        ],
        wclapSlots: [
          {
            trackNumId: 1,
            slotId: 3,
            wasmBytes: spaceBytes,
            hrirBytes,
            params: [
              { id: 0, value: 90 },
              { id: 1, value: 0 },
              { id: 2, value: 1.0 },
              { id: 3, value: 0.0 },
              { id: 4, value: 0.0 },
              { id: 5, value: 0.0 },
              { id: 6, value: 1 },
              { id: 7, value: 1.0 },
            ],
          },
        ],
      });
      expect(workerRes.response.ok).toBe(true);
      if (!workerRes.response.ok || workerRes.response.kind !== 'renderOffline') {
        throw new Error('worker space bounce failed');
      }
      const wIld = 20 * Math.log10(rms(workerRes.response.right!, 2048) / Math.max(1e-9, rms(workerRes.response.left!, 2048)));
      expect(wIld).toBeGreaterThan(4.0);
    } finally {
      harness.cleanup();
      restoreFetch();
    }
  });

  it('3. renders flagship synth.wasm polyphonic MPE + clean Note-Off BOTH live (worklet.js) AND offline (Engine + worker/bounce.ts)', async () => {
    const sr = 48000;
    const restoreFetch = installDiskDspFetch();
    const harness = installWorkletHarness();
    try {
      // A. LIVE AudioWorklet: polyphonic chord + clean Note-Off release decay
      const host = new DspHost();
      await host.init();
      await host.ensureSynthPlugin('keys-live', 'sawtooth');
      host.setTrackMixer('keys-live', { volume: 1, pan: 0, muted: false, solo: false });
      // Short amp release (param 14 = 0.03s) so Note-Off decays cleanly within 120ms
      const synthSlotId = host.getDeviceSlotId('keys-live', '__inst_synth_keys-live__');
      host.setExternalParam('keys-live', '__inst_synth_keys-live__', 14, 0.03);
      expect(synthSlotId).toBeGreaterThan(0);

      // Trigger 3-voice C-major triad with MPE expression
      host.pushNote('keys-live', { pitch: 60, velocity: 0.9, isOn: 1, channel: 1, pitchBend: 0, slide: 0.85, pressure: 0.6, kind: 'synth' });
      host.pushNote('keys-live', { pitch: 64, velocity: 0.9, isOn: 1, channel: 2, pitchBend: 0, slide: 0.85, pressure: 0.6, kind: 'synth' });
      host.pushNote('keys-live', { pitch: 67, velocity: 0.9, isOn: 1, channel: 3, pitchBend: 0, slide: 0.85, pressure: 0.6, kind: 'synth' });
      const activeLive = harness.renderFrames(40); // ~106ms
      expect(rms(activeLive.left)).toBeGreaterThan(0.03);
      expect(peak(activeLive.left)).toBeGreaterThan(0.1);

      // Send Note-Off for all 3 voices -> level must decay cleanly to near silence!
      host.pushNote('keys-live', { pitch: 60, velocity: 0, isOn: 0, channel: 1, kind: 'synth' });
      host.pushNote('keys-live', { pitch: 64, velocity: 0, isOn: 0, channel: 2, kind: 'synth' });
      host.pushNote('keys-live', { pitch: 67, velocity: 0, isOn: 0, channel: 3, kind: 'synth' });
      const tailLive = harness.renderFrames(120); // ~320ms
      const tailEndPeak = peak(tailLive.left, tailLive.left.length - 1024);
      expect(tailEndPeak).toBeLessThan(0.01);

      // B. OFFLINE Engine MPE bounce: compare slide=0.05 vs slide=0.95 & pitchBend=+7 + clean Note-Off
      const makeSynthTrack = (pitchBend: number, slide: number): DAWTrack => {
        const dev = createSynthDevice('sawtooth');
        dev.params['7'] = 2400; // mid cutoff so MPE brightness/slide clearly opens filter
        dev.params['14'] = 0.03; // 30ms release for crisp Note-Off proof
        return {
          id: 'keys-off',
          name: 'Keys',
          type: 'pianoroll',
          instrumentKind: 'keys',
          color: '#00ff41',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1, pan: 0, muted: false, solo: false },
          fx: structuredClone(DEFAULT_FX),
          devices: [dev],
          bus: { ...DEFAULT_BUS },
          spatial: { ...DEFAULT_SPATIAL },
          clips: [],
          midiNotes: [
            { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.9, pitchBend, slide, pressure: 0.7 },
            { id: 'n2', pitch: 'G4', midi: 67, startTime: 0, duration: 2, velocity: 0.85, pitchBend, slide, pressure: 0.7 },
          ],
        };
      };

      const renderMpe = async (bend: number, slide: number) => {
        const eng = new Engine(true, false, {
          getState: () => ({
            tracks: [makeSynthTrack(bend, slide)],
            takes: [],
            duration: 0.7,
            bpm: 120, // 2 steps = 0.25s note duration -> clean Note-Off at 0.25s, tail silent by 0.6s!
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'keys-off',
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        });
        return eng.renderPcm(['keys-off'], 0.7, 0, { sampleRate: sr });
      };

      const dark = await renderMpe(0, 0.05);
      const brightBent = await renderMpe(7, 0.95);
      expect(rms(dark.channels[0], 1024, Math.round(sr * 0.22))).toBeGreaterThan(0.03);
      expect(rms(brightBent.channels[0], 1024, Math.round(sr * 0.22))).toBeGreaterThan(0.03);
      expect(hfEnergyRatio(brightBent.channels[0], 1024, Math.round(sr * 0.22))).toBeGreaterThan(
        hfEnergyRatio(dark.channels[0], 1024, Math.round(sr * 0.22)),
      );
      // After Note-Off at 0.25s + 30ms release, [0.55s..0.7s] must be clean silence
      expect(peak(dark.channels[0], Math.round(sr * 0.55))).toBeLessThan(0.005);

      // C. OFFLINE worker/bounce.ts direct path with MPE notes
      const synthBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins', 'synth.wasm')));
      const wRes = await handleBounceRequest({
        id: 702,
        kind: 'renderOffline',
        sampleRate: sr,
        startSec: 0,
        durationSec: 0.5,
        format: 0,
        returnPcm: true,
        clips: [],
        commands: [
          { fn: 'track_create', args: [1] },
          { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
          { fn: 'device_add', args: [1, 2, 16, 0] },
          { fn: 'device_set_bypass', args: [1, 2, 0] },
          { fn: 'device_set_param', args: [1, 2, 0, 1.0] },
          { fn: 'device_set_param', args: [1, 2, 1, 0.0] },
          { fn: 'device_set_param', args: [1, 2, 3, 1.0] },
        ],
        wclapSlots: [
          {
            trackNumId: 1,
            slotId: 2,
            wasmBytes: synthBytes,
            params: [{ id: 14, value: 0.03 }],
            notes: [
              { startSec: 0, durationSec: 0.2, midi: 60, velocity: 0.9, channel: 1, pitchBend: 2.0, slide: 0.9, pressure: 0.8 },
              { startSec: 0, durationSec: 0.2, midi: 64, velocity: 0.85, channel: 2, pitchBend: 0, slide: 0.8, pressure: 0.6 },
            ],
          },
        ],
      });
      expect(wRes.response.ok).toBe(true);
      if (!wRes.response.ok || wRes.response.kind !== 'renderOffline') {
        throw new Error('worker synth bounce failed');
      }
      expect(rms(wRes.response.left!, 512, Math.round(sr * 0.18))).toBeGreaterThan(0.03);
      expect(peak(wRes.response.left!, 512, Math.round(sr * 0.18))).toBeGreaterThan(0.1);
      expect(peak(wRes.response.left!, Math.round(sr * 0.42))).toBeLessThan(0.005);
    } finally {
      harness.cleanup();
      restoreFetch();
    }
  });

  it('4. proves real 3-band transient shaping (mtrans.wasm) and 24-band vocoding (vocoder.wasm)', async () => {
    const restoreFetch = installDiskDspFetch();
    try {
    const sr = 48000;
    const frames = Math.round(sr * 0.6);

    // 4a. mtrans.wasm: percussive burst at 0.05s (low 120 Hz + high 6000 Hz)
    const drumSig = new Float32Array(frames);
    const hitStart = Math.round(sr * 0.05);
    for (let i = hitStart; i < frames; i++) {
      const dt = (i - hitStart) / sr;
      const env = Math.exp(-dt * 18);
      drumSig[i] = env * (0.45 * Math.sin(2 * Math.PI * 120 * dt) + 0.35 * Math.sin(2 * Math.PI * 6000 * dt));
    }
    const mtransBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins', 'mtrans.wasm')));

    const runMtrans = async (lowAtt: number, highAtt: number) => {
      const res = await handleBounceRequest({
        id: 703,
        kind: 'renderOffline',
        sampleRate: sr,
        startSec: 0,
        durationSec: 0.6,
        format: 0,
        returnPcm: true,
        clips: [{ clipId: 1, sampleRate: sr, left: drumSig.slice(), right: drumSig.slice() }],
        commands: [
          { fn: 'track_create', args: [1] },
          { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
          { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.6, 0, 0, 1.0] },
          { fn: 'device_add', args: [1, 4, 16, -1] },
          { fn: 'device_set_bypass', args: [1, 4, 0] },
          { fn: 'device_set_param', args: [1, 4, 0, 1.0] },
          { fn: 'device_set_param', args: [1, 4, 1, 0.0] },
          { fn: 'device_set_param', args: [1, 4, 3, 1.0] },
        ],
        wclapSlots: [
          {
            trackNumId: 1,
            slotId: 4,
            wasmBytes: mtransBytes.slice(),
            params: [
              { id: 0, value: 300 }, // Low XO
              { id: 1, value: 3000 }, // High XO
              { id: 2, value: lowAtt },
              { id: 3, value: 0 },
              { id: 4, value: 0 },
              { id: 5, value: 0 },
              { id: 6, value: highAtt },
              { id: 7, value: 0 },
              { id: 8, value: 0 },
              { id: 9, value: 1.0 },
            ],
          },
        ],
      });
      if (!res.response.ok || res.response.kind !== 'renderOffline') throw new Error('mtrans failed');
      return res.response.left!;
    };

    const boosted = await runMtrans(0.9, 0.9);
    const softened = await runMtrans(-0.9, -0.9);
    const attackWinEnd = hitStart + Math.round(sr * 0.025);
    expect(peak(boosted, hitStart, attackWinEnd)).toBeGreaterThan(peak(softened, hitStart, attackWinEnd) * 1.4);

    // 4b. vocoder.wasm: formant-modulated vocal-like input -> internal chord carrier + formant shift changes spectral centroid!
    const modSig = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const t = i / sr;
      modSig[i] =
        0.35 * Math.sin(2 * Math.PI * 500 * t) +
        0.25 * Math.sin(2 * Math.PI * 1400 * t) +
        0.15 * Math.sin(2 * Math.PI * 2600 * t);
    }
    const vocoderBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins', 'vocoder.wasm')));

    const runVocoder = async (formantSt: number) => {
      const res = await handleBounceRequest({
        id: 704,
        kind: 'renderOffline',
        sampleRate: sr,
        startSec: 0,
        durationSec: 0.6,
        format: 0,
        returnPcm: true,
        clips: [{ clipId: 1, sampleRate: sr, left: modSig.slice(), right: modSig.slice() }],
        commands: [
          { fn: 'track_create', args: [1] },
          { fn: 'track_set_mixer', args: [1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1] },
          { fn: 'track_add_placement', args: [1, 1, 0, 0, 0.6, 0, 0, 1.0] },
          { fn: 'device_add', args: [1, 5, 16, -1] },
          { fn: 'device_set_bypass', args: [1, 5, 0] },
          { fn: 'device_set_param', args: [1, 5, 0, 1.0] },
          { fn: 'device_set_param', args: [1, 5, 1, 0.0] },
          { fn: 'device_set_param', args: [1, 5, 3, 1.0] },
        ],
        wclapSlots: [
          {
            trackNumId: 1,
            slotId: 5,
            wasmBytes: vocoderBytes.slice(),
            params: [
              { id: 0, value: 0 }, // Internal carrier
              { id: 1, value: 130.81 }, // C3 carrier
              { id: 2, value: 3 }, // Major chord carrier
              { id: 3, value: 8 },
              { id: 4, value: 45 },
              { id: 5, value: formantSt },
              { id: 6, value: 0.2 },
              { id: 7, value: 0.6 },
              { id: 8, value: 0 },
              { id: 9, value: 1.0 },
            ],
          },
        ],
      });
      if (!res.response.ok || res.response.kind !== 'renderOffline') throw new Error('vocoder failed');
      return res.response.left!;
    };

    const vocLow = await runVocoder(-8);
    const vocHigh = await runVocoder(8);
    expect(rms(vocLow, 4096)).toBeGreaterThan(0.02);
    expect(rms(vocHigh, 4096)).toBeGreaterThan(0.02);
    expect(hfEnergyRatio(vocHigh, 4096)).toBeGreaterThan(hfEnergyRatio(vocLow, 4096));
    // Sanity check ORBIT_PLUGIN_ID export alignment
    expect(ORBIT_PLUGIN_ID).toBe('space.rawchunks.space');
    } finally {
      restoreFetch();
    }
  });
});
