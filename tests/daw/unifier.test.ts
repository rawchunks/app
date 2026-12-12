// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import React, { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { EXCITER_DEFAULTS, encodeDeviceParams } from '@rawchunks/dsp';

const nodeRequire = createRequire(import.meta.url);
const DSP_DIST_DIR = path.dirname(nodeRequire.resolve('@rawchunks/dsp/engine.wasm'));

const DSP_PLUGIN_SLUGS = [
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

function installDspWasmFetch(): () => void {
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
      for (const slug of DSP_PLUGIN_SLUGS) {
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
      } as unknown as Response;
    }
    return origFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}
import { dawEngine, Engine } from '../../src/lib/daw/engine';
import { DIM_SOLO_GAIN, resolveAudibleTracks, resolveGroupSoloState } from '../../src/lib/daw/engine/graph';
import { buildPianoNotes, buildSequencerHits, resolveDrumChokeGroups } from '../../src/lib/daw/engine/synths';
import { DspHost, getDeviceParamRange } from '../../src/lib/daw/host';
import { WorkletTransport } from '../../src/lib/daw/port';
import { createStereoAudioBuffer } from '../../src/lib/daw/logger';
import { parseWav } from '../../src/lib/audio/decode';
import { dawDoc, useDawStore } from '../../src/lib/daw/store';
import { useAutosave, useCommands } from '../../src/components/daw/editor/lifecycle';
import type { ManualToolTab } from '../../src/components/daw/toolbox/toolbox';
import type { Song, Task } from '../../src/lib/schema';
import {
  DEFAULT_BUS,
  DEFAULT_DEVICE_PARAMS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultAuxReturns,
  createDefaultDevice,
  createSynthDevice,
  type DAWTrack,
  type TrackType,
} from '../../src/lib/daw/types';

function makeSineBuffer(freqHz: number, durationSec: number, amp = 0.4, sr = 48000): AudioBuffer {
  const frames = Math.round(sr * durationSec);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const v = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
    left[i] = v;
    right[i] = v;
  }
  return createStereoAudioBuffer(left, right, sr);
}

function measureBufferStats(buf: AudioBuffer): { rms: number; peak: number; zeroCrossings: number; hfRatio: number } {
  const ch = buf.getChannelData(0);
  let sumSq = 0;
  let peak = 0;
  let zc = 0;
  let diffSq = 0;
  for (let i = 0; i < ch.length; i++) {
    const v = ch[i];
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (i > 0) {
      const d = v - ch[i - 1];
      diffSq += d * d;
      if (ch[i - 1] <= 0 && v > 0) zc++;
    }
  }
  const rms = ch.length > 0 ? Math.sqrt(sumSq / ch.length) : 0;
  const hfRatio = sumSq > 1e-12 ? Math.sqrt(diffSq / sumSq) : 0;
  return { rms, peak, zeroCrossings: zc, hfRatio };
}

function makeTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name: id,
    type: 'stem',
    color: '#00ff41',
    volume: 1.0,
    pan: 0,
    muted: false,
    solo: false,
    mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: { ...DEFAULT_BUS },
    spatial: { ...DEFAULT_SPATIAL },
    clips: [],
    ...overrides,
  };
}

describe('P0/P1 Engine & Store Unification', () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    restoreFetch = installDspWasmFetch();
    dawEngine.resetProject();
    dawDoc.reset();
    useDawStore.getState().resetDaw();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    cleanup();
    vi.restoreAllMocks();
    dawEngine.resetProject();
    dawDoc.reset();
  });

  it('renders real Acoustic Git branch states & B - A phase-null delta through real 64-bit engine.wasm', async () => {
    // Use a 4 kHz signal above the exciter's high-band cutoff so harmonic excitation genuinely engages
    const toneA = makeSineBuffer(4000, 0.35, 0.35);
    const clip = {
      id: 'clip-vox',
      name: 'Lead',
      url: 'blob:test-vox',
      startTime: 0,
      offset: 0,
      duration: 0.35,
      buffer: toneA,
    };
    const masterTrack = makeTrack('master');
    const voxA = makeTrack('vox', {
      type: 'sample',
      volume: 0.8,
      mixer: { volume: 0.8, pan: 0, muted: false, solo: false },
      clips: [clip],
    });
    const exciterDev = createDefaultDevice('exciter');
    exciterDev.params.cutoffHz = 2500;
    exciterDev.params.drive = 0.85;
    exciterDev.params.airMix = 0.8;
    exciterDev.params.shelfDb = 4.5;
    const voxB = makeTrack('vox', {
      type: 'sample',
      volume: 0.8,
      mixer: { volume: 0.8, pan: 0, muted: false, solo: false },
      devices: [exciterDev],
      clips: [clip],
    });

    const stateA = {
      branchId: 'main',
      bpm: 120,
      duration: 0.35,
      tracks: [masterTrack, voxA],
      automationLanes: [],
      auxReturns: createDefaultAuxReturns(),
    };
    const stateB = {
      ...stateA,
      branchId: 'excited',
      tracks: [masterTrack, voxB],
    };

    const engine = new Engine(true);
    // 1. Identical branches -> exact 0.0 phase null (-120 dBFS residual floor)
    const identical = await engine.renderPhaseNullDelta(stateA, stateA, { start: 0, end: 0.3 });
    expect(identical.nullCorrelation).toBeCloseTo(1, 5);
    expect(identical.rmsDeltaDb).toBe(-120);
    expect(identical.audibleDiffSegments).toEqual([]);
    expect(measureBufferStats(identical.deltaNull).peak).toBe(0);

    // 2. Exciter added on Branch B -> real audible B - A delta & higher HF harmonic content!
    const diff = await engine.renderPhaseNullDelta(stateA, stateB, { start: 0, end: 0.3 });
    const statsA = measureBufferStats(diff.audioA);
    const statsB = measureBufferStats(diff.audioB);
    const statsDelta = measureBufferStats(diff.deltaNull);
    expect(statsA.peak).toBeGreaterThan(0.1);
    expect(statsB.peak).toBeGreaterThan(0.1);
    expect(statsB.hfRatio).toBeGreaterThan(statsA.hfRatio);
    expect(statsDelta.peak).toBeGreaterThan(0.01);
    expect(diff.audibleDiffSegments.length).toBeGreaterThan(0);

    // Sample-accurate B - A check
    const chA = diff.audioA.getChannelData(0);
    const chB = diff.audioB.getChannelData(0);
    const chD = diff.deltaNull.getChannelData(0);
    expect(chD[500]).toBeCloseTo(chB[500] - chA[500], 6);
  });

  it('forwards all single-source Master Limiter params (0,1,2,5,6,7,8) live and offline', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const host = new DspHost();
    (host as unknown as { workletNode: unknown; ready: boolean }).workletNode = {
      port: { postMessage: (msg: Record<string, unknown>) => posted.push(msg), onmessage: null },
    };
    (host as unknown as { ready: boolean }).ready = true;

    const limDev: Device = {
      id: 'master-lim-canonical',
      kind: 'limiter',
      name: 'Master Limiter',
      enabled: true,
      params: {
        ceilDb: -0.3,
        driveDb: 4.5,
        releaseMs: 250,
        ditherBits: 16,
        clipKnee: 0.6,
        liftDb: 3.5,
        deltaListen: 1,
      },
    };

    host.syncTrackDevices('master', [limDev]);
    const batch = posted[posted.length - 1] as { type: string; ops: Array<Record<string, unknown>> };
    expect(batch.type).toBe('batch');
    const limParamOp = batch.ops.find(
      (op) => op.type === 'device.params' && (op.params as Record<number, number>)[0] === -0.3,
    );
    expect(limParamOp).toBeDefined();
    const params = limParamOp!.params as Record<number, number>;
    expect(params[0]).toBeCloseTo(-0.3, 4);
    expect(params[1]).toBeCloseTo(4.5, 4);
    expect(params[2]).toBeCloseTo(0.25, 4); // 250ms in seconds!
    expect(params[5]).toBe(16);
    expect(params[6]).toBeCloseTo(0.6, 4);
    expect(params[7]).toBeCloseTo(3.5, 4);
    expect(params[8]).toBe(1);

    // Offline parity: single-source master.devices limiter upward liftDb (+8 dB on quiet signal) and deltaListen
    const quietBuf = makeSineBuffer(220, 0.25, 0.03);
    const makeMasterLim = (p: Record<string, number | string | boolean>): Device => ({
      id: 'master-lim-1',
      kind: 'limiter',
      name: 'Limiter',
      enabled: true,
      params: p,
    });
    const masterQuietBase = makeTrack('master', {
      clips: [{ id: 'c1', name: 'M', url: 'blob:m', startTime: 0, offset: 0, duration: 0.25, buffer: quietBuf }],
      devices: [makeMasterLim({ ceilDb: -0.2, driveDb: 0, liftDb: 0 })],
    });
    const masterQuietLifted = makeTrack('master', {
      clips: [{ id: 'c1', name: 'M', url: 'blob:m', startTime: 0, offset: 0, duration: 0.25, buffer: quietBuf }],
      devices: [makeMasterLim({ ceilDb: -0.2, driveDb: 0, liftDb: 8 })],
    });

    const engine = new Engine(true);
    const bufBase = await engine.renderBranchState(
      { tracks: [masterQuietBase], duration: 0.25 },
      { start: 0, end: 0.25 },
    );
    const bufLifted = await engine.renderBranchState(
      { tracks: [masterQuietLifted], duration: 0.25 },
      { start: 0, end: 0.25 },
    );
    expect(measureBufferStats(bufLifted).rms).toBeGreaterThan(measureBufferStats(bufBase).rms * 1.15);

    // Offline deltaListen parity on driven single-source master limiter
    const hotBuf = makeSineBuffer(220, 0.25, 0.8);
    const masterHotDriven = makeTrack('master', {
      clips: [{ id: 'c2', name: 'H', url: 'blob:h', startTime: 0, offset: 0, duration: 0.25, buffer: hotBuf }],
      devices: [makeMasterLim({ driveDb: 6, ceilDb: -1, deltaListen: 0 })],
    });
    const masterHotDelta = makeTrack('master', {
      clips: [{ id: 'c2', name: 'H', url: 'blob:h', startTime: 0, offset: 0, duration: 0.25, buffer: hotBuf }],
      devices: [makeMasterLim({ driveDb: 6, ceilDb: -1, deltaListen: 1 })],
    });
    const bufDriven = await engine.renderBranchState(
      { tracks: [masterHotDriven], duration: 0.25 },
      { start: 0, end: 0.25 },
    );
    const bufDelta = await engine.renderBranchState(
      { tracks: [masterHotDelta], duration: 0.25 },
      { start: 0, end: 0.25 },
    );
    expect(measureBufferStats(bufDelta).rms).toBeGreaterThan(0.01);
    expect(measureBufferStats(bufDelta).rms).toBeLessThan(measureBufferStats(bufDriven).rms);
  });

  it('enforces DIM SOLO (-12 dB), bidirectional Group Bus Solo, and real Master Mute live & offline', async () => {
    // 1. store/ui setDimSolo & toggleDimSolo trigger dawEngine.syncGraph()
    const syncSpy = vi.spyOn(dawEngine, 'syncGraph');
    useDawStore.getState().setDimSolo(true);
    expect(useDawStore.getState().dimSolo).toBe(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    useDawStore.getState().toggleDimSolo();
    expect(useDawStore.getState().dimSolo).toBe(false);
    expect(syncSpy).toHaveBeenCalledTimes(2);
    syncSpy.mockRestore();

    // 2. Bidirectional Group Bus Solo graph resolution
    const master = makeTrack('master');
    const drumBus = makeTrack('bus-drums');
    const kick = makeTrack('kick', { bus: { ...DEFAULT_BUS, outBus: 'bus-drums' } });
    const snare = makeTrack('snare', { bus: { ...DEFAULT_BUS, outBus: 'bus-drums' } });
    const synth = makeTrack('synth');

    // Soloing group bus keeps ALL routed children audible & mutes unrelated synth
    const busSolo = resolveGroupSoloState([
      master,
      { ...drumBus, solo: true, mixer: { volume: 1, pan: 0, muted: false, solo: true } },
      kick,
      snare,
      synth,
    ]);
    expect(busSolo.effectiveSoloIds.has('bus-drums')).toBe(true);
    expect(busSolo.effectiveSoloIds.has('kick')).toBe(true);
    expect(busSolo.effectiveSoloIds.has('snare')).toBe(true);
    expect(busSolo.effectiveSoloIds.has('synth')).toBe(false);

    // Soloing child track keeps destination group bus open WITHOUT soloing sibling snare!
    const childSolo = resolveGroupSoloState([
      master,
      drumBus,
      { ...kick, solo: true, mixer: { volume: 1, pan: 0, muted: false, solo: true } },
      snare,
      synth,
    ]);
    expect(childSolo.effectiveSoloIds.has('kick')).toBe(true);
    expect(childSolo.effectiveSoloIds.has('bus-drums')).toBe(true);
    expect(childSolo.effectiveSoloIds.has('snare')).toBe(false);
    expect(childSolo.effectiveSoloIds.has('synth')).toBe(false);

    // 3. DIM SOLO (-12 dB) in real engine.wasm offline render!
    const toneSolo = makeSineBuffer(880, 0.2, 0.2);
    const toneOther = makeSineBuffer(220, 0.2, 0.4);
    const tSolo = makeTrack('t-solo', {
      type: 'sample',
      solo: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: true },
      clips: [{ id: 'cs', name: 'S', url: 'blob:s', startTime: 0, offset: 0, duration: 0.2, buffer: toneSolo }],
    });
    const tOther = makeTrack('t-other', {
      type: 'sample',
      clips: [{ id: 'co', name: 'O', url: 'blob:o', startTime: 0, offset: 0, duration: 0.2, buffer: toneOther }],
    });

    const engine = new Engine(true);
    const dimRes = resolveAudibleTracks(
      { tracks: [master, tSolo, tOther], duration: 0.2, dimSolo: true },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(dimRes.mutedByTrack.get('t-other')).toBe(false);
    expect(dimRes.gainScaleByTrack.get('t-other')).toBeCloseTo(DIM_SOLO_GAIN, 6);

    // Compare non-solo track level with solo=false vs dimSolo=true (must attenuate by -12 dB -> ~0.251x RMS!)
    const fullOther = await engine.renderBranchState(
      {
        tracks: [master, { ...tSolo, solo: false, mixer: { volume: 1, pan: 0, muted: false, solo: false }, clips: [] }, tOther],
        dimSolo: false,
        duration: 0.2,
      },
      { start: 0, end: 0.2 },
    );
    const dimmedOther = await engine.renderBranchState(
      {
        tracks: [master, { ...tSolo, clips: [] }, tOther],
        dimSolo: true,
        duration: 0.2,
      },
      { start: 0, end: 0.2 },
    );
    const ratio = measureBufferStats(dimmedOther).rms / measureBufferStats(fullOther).rms;
    expect(ratio).toBeCloseTo(DIM_SOLO_GAIN, 2);

    // 3b. Group Bus Solo offline render parity: soloing bus-drums keeps routed kick child audible in engine.wasm!
    const kickAudio = makeTrack('kick-a', {
      type: 'sample',
      bus: { ...DEFAULT_BUS, outBus: 'bus-drums' },
      clips: [{ id: 'ck', name: 'K', url: 'blob:k', startTime: 0, offset: 0, duration: 0.2, buffer: toneOther }],
    });
    const busSoloRender = await engine.renderBranchState(
      {
        tracks: [
          master,
          makeTrack('bus-drums', { type: 'sample', solo: true, mixer: { volume: 1, pan: 0, muted: false, solo: true } }),
          kickAudio,
          makeTrack('unrelated', {
            type: 'sample',
            clips: [{ id: 'cu', name: 'U', url: 'blob:u', startTime: 0, offset: 0, duration: 0.2, buffer: toneSolo }],
          }),
        ],
        dimSolo: false,
        duration: 0.2,
      },
      { start: 0, end: 0.2 },
    );
    expect(measureBufferStats(busSoloRender).rms).toBeGreaterThan(0.15);

    // 4. Real Master Mute silences the ENTIRE summed Master bus (including unmuted child tracks!)
    const mutedMaster = makeTrack('master', {
      muted: true,
      mixer: { volume: 1, pan: 0, muted: true, solo: false },
    });
    const silenced = await engine.renderBranchState(
      { tracks: [mutedMaster, tOther], duration: 0.2 },
      { start: 0, end: 0.2 },
    );
    expect(measureBufferStats(silenced).peak).toBe(0);
  });

  it('unifies Drum Groove/Choke (swing, stepOffsetsMs, poly-rate, choke truncation) & Piano Roll MPE live & offline', async () => {
    const drumTrack = makeTrack('drums-1', {
      type: 'sequencer',
      instrumentKind: 'drums',
      devices: [{ ...createDefaultDevice('drums'), params: { kit: '909', swing: 0.5 } }],
      drumPattern: [
        {
          voiceId: 0,
          name: 'KICK',
          steps: [true, true, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
          velocity: new Array(16).fill(0.9),
          muted: false,
          chokeGroup: 0,
          rate: '2x',
          stepOffsetsMs: [10, -5],
        },
        {
          voiceId: 3,
          name: 'OPEN HAT',
          steps: [true, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
          velocity: new Array(16).fill(0.85),
          muted: false,
          chokeGroup: 1,
          rate: '1x',
        },
        {
          voiceId: 2,
          name: 'CLOSED HAT',
          steps: [false, true, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
          velocity: new Array(16).fill(0.8),
          muted: false,
          chokeGroup: 1,
          rate: '1x',
        },
      ],
    });

    const hits = buildSequencerHits(drumTrack, 120, 1.0);
    // At 120 BPM: 1x step = 0.125s, 2x step = 0.0625s
    const firstKicks = hits.filter((h) => h.voice === 'kick').slice(0, 2);
    // Step 0 with +10ms offset = 0.010s
    expect(firstKicks[0].startSec).toBeCloseTo(0.01, 4);
    // Step 1 (odd step) with 2x rate (0.0625s) + 50% swing (+0.03125s) - 5ms (-0.005s) = 0.08875s
    expect(firstKicks[1].startSec).toBeCloseTo(0.0625 + 0.03125 - 0.005, 4);

    // Real sample-accurate WASM drum choke groups (0..7) replace the old decayScale hack!
    const firstOpenHat = hits.find((h) => h.voice === 'open hat')!;
    expect(firstOpenHat.decayScale).toBeUndefined();
    const resolvedChokes = resolveDrumChokeGroups(drumTrack);
    expect(resolvedChokes[2]).toBe(1);
    expect(resolvedChokes[3]).toBe(1);
    expect(resolvedChokes[0]).toBe(0);

    // Piano Roll MPE: pitchBend (+7 semitones, fractional +2.5) and slide (0.05 vs 0.95) in real engine.wasm!
    const master = makeTrack('master');
    const makeKeysTrack = (pitchBend: number, slide: number) =>
      makeTrack('keys-mpe', {
        type: 'pianoroll',
        instrumentKind: 'keys',
        devices: [
          {
            ...createSynthDevice('sawtooth'),
            params: { ...createSynthDevice('sawtooth').params, '7': 4000 },
          },
        ],
        midiNotes: [
          { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.9, pitchBend, slide },
        ],
      });

    const notesBuilt = buildPianoNotes(makeKeysTrack(2.5, 0.95), 120, 1);
    expect(notesBuilt[0].pitchBend).toBe(2.5);
    expect(notesBuilt[0].slide).toBe(0.95);
    expect(notesBuilt[0].lpfHz).toBeGreaterThan(10000);

    const engine = new Engine(true);
    const bufNormal = await engine.renderBranchState(
      { tracks: [master, makeKeysTrack(0, 0.05)], duration: 0.25 },
      { start: 0, end: 0.2 },
    );
    const bufBentBright = await engine.renderBranchState(
      { tracks: [master, makeKeysTrack(7, 0.95)], duration: 0.25 },
      { start: 0, end: 0.2 },
    );
    const stNorm = measureBufferStats(bufNormal);
    const stBent = measureBufferStats(bufBentBright);
    expect(stBent.zeroCrossings).toBeGreaterThan(stNorm.zeroCrossings * 1.3);
    expect(stBent.hfRatio).toBeGreaterThan(stNorm.hfRatio);
  });

  it('wires #17 exciter cleanly across DeviceKind, DEFAULT_DEVICE_PARAMS, host ranges, and encodeDeviceParams', () => {
    const dev = createDefaultDevice('exciter');
    expect(dev.kind).toBe('exciter');
    expect(dev.params).toEqual(DEFAULT_DEVICE_PARAMS.exciter);
    expect(dev.params.cutoffHz).toBe(EXCITER_DEFAULTS.cutoffHz);
    expect(dev.params.drive).toBe(EXCITER_DEFAULTS.drive);
    expect(dev.params.airMix).toBe(EXCITER_DEFAULTS.airMix);
    expect(dev.params.sibilanceGuard).toBe(EXCITER_DEFAULTS.sibilanceGuard);
    expect(dev.params.shelfDb).toBe(EXCITER_DEFAULTS.shelfDb);
    expect(dev.params.bias).toBe(EXCITER_DEFAULTS.bias);
    expect(dev.params.wet).toBe(EXCITER_DEFAULTS.wet);

    const encoded = encodeDeviceParams('exciter', dev.params);
    expect(encoded).toEqual({
      0: 7500,
      1: 0.45,
      2: 0.35,
      3: 0.7,
      4: 1.5,
      5: 0.12,
      6: 1,
    });
    expect(getDeviceParamRange('exciter', 'cutoffHz')).toEqual({ min: 2500, max: 14000 });
    expect(getDeviceParamRange('exciter', 'bias')).toEqual({ min: 0, max: 0.35 });
  });

  it('keeps SAB capture drain RAF alive when UI meter listeners unsubscribe, splits per-track recording inputChannel, preserves WIP fade curves & Loro undo consistency', async () => {
    // 1. SAB capture drain RAF stays alive when UI telemetry/time listeners unsubscribe
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 77);
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    const host = new DspHost();
    (host as unknown as { transport: WorkletTransport }).transport = new WorkletTransport({ forceMode: 'sab' });
    host.setCaptureActive(true);
    const unsubTel = host.subscribeTelemetry(() => {});
    const unsubTime = host.subscribeTime(() => {});
    unsubTel();
    unsubTime();
    // Must NOT cancel RAF while SAB recording capture is active!
    expect(cancelSpy).not.toHaveBeenCalled();
    host.setCaptureActive(false);
    expect(cancelSpy).toHaveBeenCalled();
    rafSpy.mockRestore();
    cancelSpy.mockRestore();

    // 2. Per-track inputChannel ('left' | 'right' | 'stereo') in multitrack recording
    const tLeft = makeTrack('rec-left', { armed: true, recordArmed: true, inputChannel: 'left' });
    const tRight = makeTrack('rec-right', { armed: true, recordArmed: true, inputChannel: 'right' });
    const tStereo = makeTrack('rec-stereo', { armed: true, recordArmed: true, inputChannel: 'stereo' });
    useDawStore.setState({ tracks: [makeTrack('master'), tLeft, tRight, tStereo], duration: 10, bpm: 120 });

    const recHost = new DspHost();
    const recEngine = new Engine(false, false, {
      getState: () => ({
        tracks: useDawStore.getState().tracks,
        takes: [],
        duration: 10,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'rec-left',
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    }, recHost);

    vi.spyOn(recHost, 'ensureMicInputConnected').mockResolvedValue(true);
    vi.spyOn(recEngine, 'applyAudioBufferToClip').mockImplementation(async (_tid, clipId, buffer) => ({
      url: `blob:${clipId}`,
      duration: buffer.duration,
      clipId,
      wavBlob: new Blob(),
    }));

    await recEngine.startRecording({ trackIds: ['rec-left', 'rec-right', 'rec-stereo'], countInBars: 0 });
    const lIn = new Float32Array(2048).fill(0.8);
    const rIn = new Float32Array(2048).fill(-0.3);
    (recHost as unknown as { dispatchCapturedChunk: (l: Float32Array, r: Float32Array) => void }).dispatchCapturedChunk(lIn, rIn);
    const takes = await recEngine.stopRecording();
    expect(takes).toHaveLength(3);
    const resLeft = takes.find((t) => t.trackId === 'rec-left')!;
    const resRight = takes.find((t) => t.trackId === 'rec-right')!;
    const resStereo = takes.find((t) => t.trackId === 'rec-stereo')!;
    expect(resLeft.buffer.getChannelData(0)[10]).toBeCloseTo(0.8, 4);
    expect(resLeft.buffer.getChannelData(1)[10]).toBeCloseTo(0.8, 4);
    expect(resRight.buffer.getChannelData(0)[10]).toBeCloseTo(-0.3, 4);
    expect(resRight.buffer.getChannelData(1)[10]).toBeCloseTo(-0.3, 4);
    expect(resStereo.buffer.getChannelData(0)[10]).toBeCloseTo(0.8, 4);
    expect(resStereo.buffer.getChannelData(1)[10]).toBeCloseTo(-0.3, 4);

    // 3. WIP hydration preserves fadeInShape, fadeInBend, fadeOutShape, fadeOutBend, and inputChannel
    useDawStore.getState().initProject('song-wip', 'WIP Song', 30, 'https://example.test/m.wav');
    useDawStore.getState().updateClipFades('master', 'clip-master', {
      fadeIn: 0.4,
      fadeOut: 0.6,
      fadeCurve: 'exp',
      fadeInShape: 0.65,
      fadeInBend: 0.35,
      fadeOutShape: -0.5,
      fadeOutBend: 0.75,
    });
    const snap = useDawStore.getState().buildWipSnapshot();
    useDawStore.getState().initProject('song-wip', 'WIP Song', 30, 'https://example.test/m.wav');
    useDawStore.getState().hydrateWipSnapshot(snap);
    const hydratedClip = useDawStore.getState().tracks.find((t) => t.id === 'master')!.clips[0];
    expect(hydratedClip.fadeInShape).toBeCloseTo(0.65, 4);
    expect(hydratedClip.fadeInBend).toBeCloseTo(0.35, 4);
    expect(hydratedClip.fadeOutShape).toBeCloseTo(-0.5, 4);
    expect(hydratedClip.fadeOutBend).toBeCloseTo(0.75, 4);

    // 4. Undo/Redo stays consistent with dawDoc + restores dimSolo/metronome/monoMaster/midiMappings
    const initialBpm = useDawStore.getState().bpm;
    useDawStore.getState().pushHistory();
    useDawStore.getState().setBpm(138, 'user');
    useDawStore.getState().setDimSolo(true);
    useDawStore.getState().setMetronomeEnabled(true);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().bpm).toBe(initialBpm);
    expect(useDawStore.getState().dimSolo).toBe(false);
    expect(useDawStore.getState().metronomeEnabled).toBe(false);
    expect(dawDoc.getMap('project', 'bpm')).toBe(initialBpm);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().bpm).toBe(138);
    expect(dawDoc.getMap('project', 'bpm')).toBe(138);

    // 5. Explicit createNew instrument instance creation vs zero ghost lanes on default click
    let latestAddTrack: ((type: TrackType, opts?: { createNew?: boolean; name?: string }) => void) | null = null;
    const song: Song = {
      id: 'song-wip',
      title: 'WIP Song',
      creator: '0x0000000000000000000000000000000000000001',
      url: 'https://example.test/m.wav',
      duration: 30,
      tags: [],
      licenses: 10,
      stream_price: 0.01,
      license_price: 5,
      public: false,
      created_at: '2026-12-01T00:00:00Z',
    };
    const Harness: React.FC = () => {
      const promptRef = useRef<HTMLTextAreaElement | null>(null);
      const wipHydratedRef = useRef(true);
      const lastWipRef = useRef<Record<string, unknown> | null>(null);
      useAutosave({ song, readAddress: song.creator, accountId: song.creator, wipHydratedRef, lastWipRef });
      const cmds = useCommands({
        songDuration: 30,
        setActiveTool: (() => {}) as React.Dispatch<React.SetStateAction<ManualToolTab>>,
        setMobileFocus: () => {},
        setTask: (() => {}) as React.Dispatch<React.SetStateAction<Task>>,
        promptInputRef: promptRef,
      });
      latestAddTrack = cmds.handleAddTrack;
      return null;
    };
    render(React.createElement(Harness));
    const countBefore = useDawStore.getState().tracks.length;
    act(() => {
      latestAddTrack?.('pianoroll');
    });
    expect(useDawStore.getState().tracks.length).toBe(countBefore); // No ghost lane!
    act(() => {
      latestAddTrack?.('pianoroll', { createNew: true, name: 'Lead Synth 2' });
      latestAddTrack?.('sequencer', { createNew: true, name: 'Drums 2' });
      latestAddTrack?.('strudel', { createNew: true, name: 'Code 2' });
      latestAddTrack?.('sample', { createNew: true, name: 'Sampler 2' });
    });
    expect(useDawStore.getState().tracks.length).toBe(countBefore + 4);
    expect(useDawStore.getState().tracks.some((t) => t.name === 'Lead Synth 2' && t.instrumentKind === 'keys')).toBe(true);
    expect(useDawStore.getState().tracks.some((t) => t.name === 'Drums 2' && t.instrumentKind === 'drums')).toBe(true);
    expect(useDawStore.getState().tracks.some((t) => t.name === 'Code 2' && t.instrumentKind === 'pattern')).toBe(true);
    expect(useDawStore.getState().tracks.some((t) => t.name === 'Sampler 2' && t.instrumentKind === 'sampler')).toBe(true);

    // 6. renderPcm returns raw stereo planar PCM matching WAV output
    const pcmRes = await dawEngine.renderPcm(['master'], 0.2, 0, {
      stateOverride: {
        tracks: [makeTrack('master', { clips: [{ id: 'p1', name: 'P', url: 'blob:p', startTime: 0, offset: 0, duration: 0.25, buffer: makeSineBuffer(440, 0.25, 0.3) }] })],
        takes: [],
        duration: 0.25,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
      },
    });
    expect(pcmRes.channels).toHaveLength(2);
    expect(pcmRes.sampleRate).toBe(48000);
    expect(pcmRes.channels[0].length).toBeGreaterThan(8000);
    const wavBlob = dawEngine.encodeWavBlob(pcmRes.channels, pcmRes.sampleRate, pcmRes.channels[0].length);
    const parsed = parseWav(await wavBlob.arrayBuffer(), { strict: false });
    expect(parsed?.totalFrames).toBe(pcmRes.channels[0].length);
  });
});
