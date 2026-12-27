// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { api } from '@/lib/api/client';
import { clearMemoryAudioCaches, fetchAudioArrayBuffer } from '@/lib/audio/fetch';
import { sculptWaveLod, type WaveLod } from '@/lib/audio/sculpt';
import { buildMidiFxBurnNotes, mutateMidiNotes, stretchMidiNotes } from '@/components/daw/toolbox/keys';
import { Mixer } from '@/components/daw/toolbox/mixer';
import { ClapInstance } from '@/lib/daw/clap';
import { ClapOfflineInstance } from '@/lib/daw/engine/render';
import { encodeWarpMode } from '@/lib/daw/stretch';
import { ClapWorkerInstance } from '@/lib/daw/worker/bounce';
import {
  applyWordTargetedAutomation,
  buildRetrospectiveAutomationLanes,
  buildWordTrapezoidPoints,
  clearRetrospectiveGestures,
  recordAutomationGesture,
} from '@/lib/daw/window';
import { hydrateOpfsAssetFromCas, syncOpfsAssetToCas } from '@/lib/daw/cas';
import { createDawDoc } from '@/lib/daw/doc';
import {
  applySelectedHunks,
  computeStateHunks,
  type BranchStateSnapshot,
} from '@/lib/daw/doc/diff';
import { dawEngine } from '@/lib/daw/engine';
import {
  DspHost,
  encodeDeviceParams,
  getDeviceParamRange,
  scaleDeviceAutomationPoint,
} from '@/lib/daw/host';
import { encodeWav } from '@/lib/daw/interchange';
import { decodeIrFile, encodeIr4mPayload } from '@/lib/daw/ir';
import { buildSpectralSurgeryWgsl } from '@/lib/daw/render/gpu';
import { useDawStore } from '@/lib/daw/store';
import { MAX_HISTORY } from '@/lib/daw/store/history';
import { parseStrudelPattern } from '@/lib/daw/strudel/parse';
import {
  CONV_PLUGIN_ID,
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  GATE_PLUGIN_ID,
  GLITCH_PLUGIN_ID,
  GRANULE_PLUGIN_ID,
  MIDIFX_PLUGIN_ID,
  MODAL_PLUGIN_ID,
  PLATE_PLUGIN_ID,
  REPAIR_PLUGIN_ID,
  SHIFT_PLUGIN_ID,
  SWARM_PLUGIN_ID,
  SYNTH_WAVE_PRESETS,
  createDefaultDevice,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  isInstrumentPlugin,
  type ClipCasManifest,
  type DAWTrack,
} from '@/lib/daw/types';
import { RCST_CHUNKS, fetchPluginShelf, probeWclapModule } from '@/lib/daw/wclap';
import {
  analyzeDiffugueCounterpoint,
  estimateKeyLimePcm,
  extractStyleParamPriorsPcm,
  handleMirRequest,
  trackBeatThisLivePcm,
} from '@/lib/daw/worker/mir';
import { computeStreamingBlake3Hex } from '@/lib/daw/worker/opfs';
import { opfsStore } from '@/lib/daw/worker/pool';
import { runSpectralSurgery } from '@/lib/daw/worker/spectral';

function makeTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  return {
    id,
    name: id.toUpperCase(),
    type: id === 'master' ? 'master' : 'stem',
    color: '#00f0ff',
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
    mounted: true,
    ...overrides,
  };
}

function makeTone(freqHz: number, durationSec: number, sr = 48000): Float32Array {
  const n = Math.round(sr * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.4 * Math.sin((2 * Math.PI * freqHz * i) / sr);
  }
  return out;
}

describe('Wave 2 @rawchunks/dsp@0.5.0 Core, Compute, MIR, CAS, Diff & Freeze Verification', () => {
  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    clearMemoryAudioCaches();
    vi.restoreAllMocks();
  });

  it('1. wires stock clipper (ID 15), 0.5.0 DEVICE_PARAM_RANGES (24-band EQ, drums duck/xmod, limiter/sampler/reverb), and 10 new .wclap IDs + RCST chunks', () => {
    const clipperDev = createDefaultDevice('clipper');
    expect(clipperDev.kind).toBe('clipper');
    expect(clipperDev.name).toBe('Clipper');
    const encoded = encodeDeviceParams('clipper', {
      ceiling: -0.5,
      drive: 6,
      mode: 'quintic',
      delta: true,
      osMode: '8x',
    });
    expect(encoded[0]).toBeCloseTo(-0.5, 4);
    expect(encoded[1]).toBeCloseTo(6, 4);
    expect(encoded[3]).toBe(1);
    expect(encoded[7]).toBe(1);
    expect(encoded[8]).toBe(3);

    expect(getDeviceParamRange('clipper', 'ceiling')).toEqual({ min: -18, max: 0 });
    expect(getDeviceParamRange('limiter', 'ceiling')).toEqual({ min: -18, max: 0 });
    expect(getDeviceParamRange('eq', 'b24Freq')).toEqual({ min: 20, max: 20000 });
    expect(getDeviceParamRange('eq', 'b24Slope')).toEqual({ min: 0, max: 8 });
    expect(getDeviceParamRange('eq', 'hpfHz')).toEqual({ min: 0, max: 2000 });
    expect(getDeviceParamRange('drums', 'duck')).toEqual({ min: 0, max: 65535 });
    expect(getDeviceParamRange('drums', 'xmod')).toEqual({ min: -1, max: 15 });
    expect(getDeviceParamRange('drums', 'swing')).toEqual({ min: 0, max: 0.75 });
    expect(getDeviceParamRange('sampler', 'playbackMode')).toEqual({ min: 0, max: 6 });
    expect(getDeviceParamRange('reverb', 'preDelayMs')).toEqual({ min: 0, max: 150 });

    const newIds = [
      REPAIR_PLUGIN_ID,
      PLATE_PLUGIN_ID,
      CONV_PLUGIN_ID,
      GATE_PLUGIN_ID,
      GRANULE_PLUGIN_ID,
      MIDIFX_PLUGIN_ID,
      SHIFT_PLUGIN_ID,
      GLITCH_PLUGIN_ID,
      MODAL_PLUGIN_ID,
      SWARM_PLUGIN_ID,
    ];
    expect(new Set(newIds).size).toBe(10);
    expect(isInstrumentPlugin(SWARM_PLUGIN_ID)).toBe(true);
    expect(isInstrumentPlugin(GATE_PLUGIN_ID)).toBe(false);
    expect(SYNTH_WAVE_PRESETS.acid['0']).toBe(5);
    expect(SYNTH_WAVE_PRESETS.delta['0']).toBe(6);
    expect(SYNTH_WAVE_PRESETS.foldfm['0']).toBe(7);
    expect(RCST_CHUNKS).toMatchObject({
      PLS1: 'PLS1',
      GLC1: 'GLC1',
      IR4M: 'IR4M',
      SCN1: 'SCN1',
      MOD1: 'MOD1',
      WTB1: 'WTB1',
    });
  });

  it('2. encodes exact planar IR4M payloads ([channels, sr, frames, ch0..., ch1...]) and decodes WAV impulse responses in ir.ts', async () => {
    const irL = new Float32Array([1.0, 0.5, -0.25, 0.125]);
    const irR = new Float32Array([0.8, -0.4, 0.2, -0.1]);
    const interleaved = new Float32Array([1.0, 0.8, 0.5, -0.4, -0.25, 0.2, 0.125, -0.1]);
    const payload = encodeIr4mPayload(interleaved, 48000, 2);
    const dv = new DataView(payload.buffer);
    // Exact conv.wasm parse_ir4m_bytes header: [channels: u32 LE][sampleRate: u32 LE][frames: u32 LE]
    expect(dv.getUint32(0, true)).toBe(2);
    expect(dv.getUint32(4, true)).toBe(48000);
    expect(dv.getUint32(8, true)).toBe(4);
    // Exact planar channel layout: ch0[0..4] followed by ch1[0..4]
    expect(dv.getFloat32(12, true)).toBeCloseTo(1.0, 5);
    expect(dv.getFloat32(16, true)).toBeCloseTo(0.5, 5);
    expect(dv.getFloat32(20, true)).toBeCloseTo(-0.25, 5);
    expect(dv.getFloat32(24, true)).toBeCloseTo(0.125, 5);
    expect(dv.getFloat32(28, true)).toBeCloseTo(0.8, 5);
    expect(dv.getFloat32(32, true)).toBeCloseTo(-0.4, 5);
    expect(dv.getFloat32(36, true)).toBeCloseTo(0.2, 5);
    expect(dv.getFloat32(40, true)).toBeCloseTo(-0.1, 5);

    const wavBytes = encodeWav([irL, irR], 48000, 16);
    const file = {
      name: 'hall.wav',
      arrayBuffer: async () =>
        wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength),
    } as unknown as File;
    const decoded = await decodeIrFile(file);
    expect(decoded.name).toBe('hall.wav');
    expect(decoded.sampleRate).toBe(48000);
    expect(decoded.channels).toBe(2);
    expect(decoded.frames).toBe(4);
    expect(decoded.base64.length).toBeGreaterThan(8);
    expect(decoded.ir4mPayload.byteLength).toBe(12 + 4 * 2 * 4);
    const dDv = new DataView(decoded.ir4mPayload.buffer);
    expect(dDv.getUint32(0, true)).toBe(2);
    expect(dDv.getUint32(4, true)).toBe(48000);
    expect(dDv.getUint32(8, true)).toBe(4);
    expect(dDv.getFloat32(12, true)).toBeCloseTo(1.0, 3);
    expect(dDv.getFloat32(28, true)).toBeCloseTo(0.8, 3);
  });

  it('3. parses 0.5.0 electronic/rave Strudel modifiers (.acid/.slide/.accent/.euclidMute/.amalgam/.timeBend/.vintage/.hyper)', () => {
    const acidParsed = parseStrudelPattern(
      'note("c2 eb2 g2 bb2").acid().slide(0.8).accent(0.9).vintage(0.6).hyper(0.5)',
    );
    expect(acidParsed.events.length).toBe(4);
    expect(acidParsed.events[0].acid).toBe(true);
    expect(acidParsed.events[0].synthSound).toBe('acid');
    expect(acidParsed.events[0].vintage).toBeCloseTo(0.6, 3);
    expect(acidParsed.events[0].hyper).toBeCloseTo(0.5, 3);

    const euclidParsed = parseStrudelPattern('s("bd sd hh cp").euclidMute(1, 4)');
    expect(euclidParsed.events.length).toBeLessThan(4);

    const warpedParsed = parseStrudelPattern('note("c3 d3 e3 g3").timeBend(0.25).amalgam(0.7)');
    expect(warpedParsed.events.length).toBe(4);
    expect(warpedParsed.events.some((ev, i) => Math.abs(ev.time - i * 0.25) > 1e-4)).toBe(true);
  });

  it('4. enforces MAX_HISTORY = 200, VCA 2.5 ceiling, and setAbCompare bus.sends bypass/restore', () => {
    expect(MAX_HISTORY).toBe(200);

    vi.spyOn(dawEngine, 'setVcaGain').mockImplementation(() => { });
    useDawStore.getState().setVcaGain(0, 2.5);
    expect(useDawStore.getState().vcaGroups[0].gain).toBeCloseTo(2.5, 5);
    useDawStore.getState().setVcaGain(0, 4.0);
    expect(useDawStore.getState().vcaGroups[0].gain).toBeCloseTo(2.5, 5);

    const posted: Array<Record<string, unknown>> = [];
    const host = new DspHost();
    (host as unknown as { workletNode: unknown; ready: boolean }).workletNode = {
      port: { postMessage: (msg: Record<string, unknown>) => posted.push(msg), onmessage: null },
    };
    (host as unknown as { ready: boolean }).ready = true;

    host.setTrackSend('vox', { auxIdx: 3, gain: 0.72, pan: -0.2, tap: 'pre-fader', followPan: true, muted: false });
    posted.length = 0;

    host.setAbCompare(true);
    const batchBypass = posted.find((m) => m.type === 'batch') as { ops?: Array<Record<string, unknown>> } | undefined;
    expect(batchBypass?.ops).toContainEqual(
      expect.objectContaining({ type: 'track.send', auxIdx: 3, gain: 0 }),
    );

    posted.length = 0;
    host.setAbCompare(false);
    const batchRestore = posted.find((m) => m.type === 'batch') as { ops?: Array<Record<string, unknown>> } | undefined;
    expect(batchRestore?.ops).toContainEqual(
      expect.objectContaining({ type: 'track.send', auxIdx: 3, gain: 0.72 }),
    );
  });

  it('5. computes & cherry-picks all 10 Acoustic Git domains including sculpt and section hunks', () => {
    const baseSculpt = createDefaultWaveSculpt();
    const hotSculpt = { ...baseSculpt, drive: 0.65, gainDb: 3.0 };
    const snapA: BranchStateSnapshot = {
      branchId: 'main',
      bpm: 120,
      duration: 16,
      tracks: [makeTrack('lead', { sculpt: baseSculpt })],
      sectionEdits: [],
    };
    const snapB: BranchStateSnapshot = {
      branchId: 'rave',
      bpm: 120,
      duration: 16,
      tracks: [makeTrack('lead', { sculpt: hotSculpt })],
      sectionEdits: [
        {
          id: 'sec-drop',
          takeId: 'take-drop',
          region: { start: 8, end: 16 },
          task: 'edit',
          active: true,
        } as any,
      ],
    };

    const hunks = computeStateHunks(snapA, snapB);
    const sculptHunk = hunks.find((h) => h.kind === 'sculpt');
    const sectionHunk = hunks.find((h) => h.kind === 'section');
    expect(sculptHunk?.id).toBe('sculpt:lead');
    expect(sectionHunk?.id).toBe('section:sec-drop');

    const merged = applySelectedHunks(snapA, snapB, [sculptHunk!.id, sectionHunk!.id]);
    expect(merged.tracks?.[0].sculpt?.drive).toBeCloseTo(0.65, 4);
    expect(merged.sectionEdits?.some((s) => s.id === 'sec-drop')).toBe(true);
  });

  it('6. bypasses/restores track.sculpt on Freeze/Unfreeze and preserves Strudel midiNotes on freeze', async () => {
    const sr = 48000;
    const tone = makeTone(440, 0.2, sr);
    vi.spyOn(dawEngine, 'renderPcm').mockResolvedValue({
      channels: [tone, tone.slice()],
      sampleRate: sr,
    });
    vi.spyOn(dawEngine, 'applyAudioBufferToClip').mockResolvedValue({
      url: 'blob:frozen-strudel',
      duration: 0.2,
      peaks: [0.4],
      wavBlob: new Blob([encodeWav([tone, tone], sr, 16)], { type: 'audio/wav' }),
    });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => { });
    vi.spyOn(opfsStore, 'put').mockResolvedValue({
      key: 'freeze:pat-1:k',
      hash: 'a'.repeat(64),
      bytes: 1024,
      deduplicated: false,
    });

    const activeSculpt = { ...createDefaultWaveSculpt(), drive: 0.5, gainDb: 2.0 };
    useDawStore.getState().setTracks([
      makeTrack('master'),
      makeTrack('pat-1', {
        type: 'strudel',
        instrumentKind: 'pattern',
        patternCode: 'note("c4 e4 g4 b4").s("sawtooth")',
        sculpt: activeSculpt,
      }),
    ]);

    const ok = await useDawStore.getState().freezeTrack('pat-1');
    expect(ok).toBe(true);
    const frozenTrack = useDawStore.getState().tracks.find((t) => t.id === 'pat-1')!;
    expect(frozenTrack.frozen?.sculpt?.drive).toBeCloseTo(0.5, 4);
    expect(isIdentityWaveSculpt(frozenTrack.sculpt)).toBe(true);
    expect(frozenTrack.midiNotes && frozenTrack.midiNotes.length).toBeGreaterThan(0);
    // Notes must be stored in 16th-note steps (at 120 BPM, 1 beat = 4 steps = 0.5s; 4 notes across 1 cycle span >= 1 step each)
    expect(frozenTrack.midiNotes![0].duration).toBeGreaterThanOrEqual(0.5);
    if (frozenTrack.midiNotes!.length > 1) {
      expect(frozenTrack.midiNotes![1].startTime).toBeGreaterThanOrEqual(1);
    }

    const unfroze = await useDawStore.getState().unfreezeTrack('pat-1');
    expect(unfroze).toBe(true);
    const restoredTrack = useDawStore.getState().tracks.find((t) => t.id === 'pat-1')!;
    expect(restoredTrack.frozen).toBeUndefined();
    expect(isIdentityWaveSculpt(restoredTrack.sculpt)).toBe(false);
    expect(restoredTrack.sculpt?.drive).toBeCloseTo(0.5, 4);
  });

  it('7. reassembles multi-chunk >16 MiB CAS manifests and falls back from missing opfs:// to clip.cas', async () => {
    const partA = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const partB = new Uint8Array([90, 100, 110, 120, 130, 140]);
    const hashA = await computeStreamingBlake3Hex(partA);
    const hashB = await computeStreamingBlake3Hex(partB);
    const manifestHash = await computeStreamingBlake3Hex(new TextEncoder().encode(`${hashA}:${hashB}`));

    const manifest: ClipCasManifest = {
      hash: manifestHash,
      totalBytes: partA.byteLength + partB.byteLength,
      contentType: 'audio/wav',
      chunkSize: 8,
      chunkHashes: [hashA, hashB],
    };

    const memOpfs = new Map<string, ArrayBuffer>();
    vi.spyOn(opfsStore, 'get').mockImplementation(async (k) => ({
      key: k,
      bytes: memOpfs.get(k) ?? null,
      contentType: memOpfs.has(k) ? 'audio/wav' : null,
    }));
    vi.spyOn(opfsStore, 'readStreamed').mockResolvedValue(null);
    vi.spyOn(opfsStore, 'openVirtualSampleStream').mockReturnValue({
      offset: 0,
      totalBytes: 0,
      readNext: async () => null,
    } as any);
    vi.spyOn(opfsStore, 'put').mockImplementation(async (k, data) => {
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      memOpfs.set(k, u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
      return { key: k, hash: manifestHash, bytes: u8.byteLength, deduplicated: false };
    });

    vi.spyOn(api, 'fetch').mockImplementation(async (reqPath) => {
      const p = String(reqPath);
      const bytes = p.includes(hashA) ? partA : p.includes(hashB) ? partB : null;
      if (!bytes) throw new Error(`unexpected ${p}`);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'audio/wav' }),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      } as unknown as Response;
    });

    useDawStore.setState({
      songId: 'song-cas-mc',
      tracks: [
        makeTrack('master', {
          clips: [
            {
              id: 'clip-mc',
              name: 'Large Clip',
              url: `cas://${manifestHash}`,
              opfsKey: 'freeze:master:large',
              cas: manifest,
              startTime: 0,
              offset: 0,
              duration: 1,
            },
          ],
        }),
      ],
    });

    // Multi-chunk cas:// reassembly
    const reassembled = await fetchAudioArrayBuffer(`cas://${manifestHash}`, { songId: 'song-cas-mc' });
    expect(Array.from(new Uint8Array(reassembled))).toEqual([...partA, ...partB]);

    // Missing opfs:// cross-peer hydration via clip.cas
    memOpfs.clear();
    clearMemoryAudioCaches();
    const hydrated = await fetchAudioArrayBuffer('opfs://freeze:master:large', { songId: 'song-cas-mc' });
    expect(Array.from(new Uint8Array(hydrated))).toEqual([...partA, ...partB]);

    // Take-lane multi-chunk CAS manifest hydration (tr.takeLanes[].sourceClips)
    memOpfs.clear();
    clearMemoryAudioCaches();
    useDawStore.setState({
      songId: 'song-cas-mc',
      tracks: [
        makeTrack('vox', {
          clips: [],
          takeLanes: [
            {
              id: 'lane-rec-1',
              name: 'Take 1',
              clipIds: ['lane-clip-1'],
              compRanges: [],
              sourceClips: [
                {
                  id: 'lane-clip-1',
                  name: 'Recorded Take 1',
                  url: `cas://${manifestHash}`,
                  opfsKey: 'rec:vox:take1',
                  cas: manifest,
                  startTime: 0,
                  offset: 0,
                  duration: 1,
                },
              ],
            },
          ],
        }),
      ],
    });
    const laneCas = await fetchAudioArrayBuffer(`cas://${manifestHash}`, { songId: 'song-cas-mc' });
    expect(Array.from(new Uint8Array(laneCas))).toEqual([...partA, ...partB]);
    memOpfs.clear();
    clearMemoryAudioCaches();
    const laneOpfs = await fetchAudioArrayBuffer('opfs://rec:vox:take1', { songId: 'song-cas-mc' });
    expect(Array.from(new Uint8Array(laneOpfs))).toEqual([...partA, ...partB]);
    expect(typeof syncOpfsAssetToCas).toBe('function');
    expect(typeof hydrateOpfsAssetFromCas).toBe('function');
  });

  it('8. builds valid WebGPU STFT surgery WGSL and executes runSpectralSurgery cleanly with CPU fallback', async () => {
    const wgsl2048 = buildSpectralSurgeryWgsl(2048);
    const wgsl4096 = buildSpectralSurgeryWgsl(4096);
    expect(wgsl2048).toContain('@compute @workgroup_size(128, 1, 1)');
    expect(wgsl2048).toContain('var<storage, read_write> outSpec');
    expect(wgsl2048).toContain('b >= 1025u');
    expect(wgsl4096).toContain('b >= 2049u');

    const sr = 48000;
    const tone = makeTone(1000, 0.25, sr);
    const res = await runSpectralSurgery({
      channels: [tone.slice(), tone.slice()],
      sampleRate: sr,
      tool: 'box',
      box: { startSec: 0.02, endSec: 0.23, lowHz: 700, highHz: 1400 },
      gainDb: -24,
      fftSize: 2048,
      useWebGpu: true,
    });
    expect(res.backend).toBe('cpu');
    expect(res.edited[0].length).toBe(tone.length);
    const rmsBefore = Math.sqrt(tone.reduce((a, v) => a + v * v, 0) / tone.length);
    const rmsAfter = Math.sqrt(res.edited[0].reduce((a, v) => a + v * v, 0) / res.edited[0].length);
    expect(rmsAfter).toBeLessThan(rmsBefore * 0.5);
  });

  it('9. runs local MIR hooks (KeyLime, BeatThisLive, Diffugue counterpoint, StyleParamPriors) directly & via handleMirRequest', async () => {
    const sr = 48000;
    const mono = makeTone(440, 2.0, sr);

    const keyLime = estimateKeyLimePcm(mono, sr);
    expect(keyLime.chromaProfile).toHaveLength(12);
    expect(['major', 'minor', 'dorian', 'phrygian', 'mixolydian']).toContain(keyLime.scale);

    const beatLive = trackBeatThisLivePcm(mono, sr);
    expect(beatLive.bpm).toBeGreaterThan(30);
    expect(beatLive.phaseConfidence).toBeGreaterThanOrEqual(0);

    const subject = [
      { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 0.5, velocity: 0.8 },
      { id: 'n2', pitch: 'E4', midi: 64, startTime: 0.5, duration: 0.5, velocity: 0.8 },
      { id: 'n3', pitch: 'G4', midi: 67, startTime: 1.0, duration: 0.5, velocity: 0.8 },
    ];
    const fugue = analyzeDiffugueCounterpoint(subject, 'C major');
    expect(fugue.answer.map((n) => n.midi)).toEqual([67, 71, 74]);
    expect(fugue.inversion.map((n) => n.midi)).toEqual([60, 56, 53]);
    expect(fugue.retrograde).toHaveLength(3);

    const priors = extractStyleParamPriorsPcm(mono, sr);
    expect(priors.eqTiltDb).toBeGreaterThanOrEqual(-3.5);
    expect(priors.eqTiltDb).toBeLessThanOrEqual(3.5);
    expect(priors.compRatio).toBeGreaterThanOrEqual(1.5);

    const { response: rpcRes } = await handleMirRequest({
      id: 901,
      kind: 'extractStylePriors',
      mono,
      sampleRate: sr,
    });
    expect(rpcRes.ok).toBe(true);
    if (rpcRes.ok && rpcRes.kind === 'extractStylePriors') {
      expect(rpcRes.result.spectralCentroidHz).toBeGreaterThan(100);
    }
  });

  it('10. builds 4-point word-targeted trapezoidal FX, captures retrospective knob gestures, caches sculptWaveLod, and runs MidiFX Burn/Stretch/Mutate', () => {
    // 10a. Word-level 4-point trapezoidal automation envelope
    const pts = buildWordTrapezoidPoints({
      startSec: 2.0,
      endSec: 2.5,
      baseNorm: 0,
      peakNorm: 0.85,
      rampSec: 0.03,
      durationSec: 10,
    });
    expect(pts).toHaveLength(4);
    expect(pts[0]).toMatchObject({ time: 1.97, value: 0 });
    expect(pts[1]).toMatchObject({ time: 2.0, value: 0.85 });
    expect(pts[2]).toMatchObject({ time: 2.5, value: 0.85 });
    expect(pts[3]).toMatchObject({ time: 2.53, value: 0 });

    const revDev = { ...createDefaultDevice('reverb'), id: 'dev-rev-wfx', params: { wet: 0 } };
    const track = makeTrack('vox', { devices: [revDev] });
    const applied = applyWordTargetedAutomation({
      track,
      device: revDev,
      paramKey: 'wet',
      startSec: 2.0,
      endSec: 2.5,
      peakNorm: 0.8,
      rampSec: 0.03,
      durationSec: 10,
      existingLanes: [],
    });
    expect(applied.lane.param).toBe('device:dev-rev-wfx:wet');
    expect(applied.lane.points.length).toBeGreaterThanOrEqual(4);

    // 10b. Retrospective gesture ring buffer
    clearRetrospectiveGestures();
    const now = Date.now();
    recordAutomationGesture({ trackId: 'vox', param: 'volume', valueNorm: 0.4, timeSec: 1.0, wallMs: now - 500 });
    recordAutomationGesture({ trackId: 'vox', param: 'volume', valueNorm: 0.7, timeSec: 2.0, wallMs: now - 100 });
    const retroLanes = buildRetrospectiveAutomationLanes({ trackId: 'vox', existingLanes: [], totalDuration: 10, nowMs: now });
    expect(retroLanes.capturedPoints).toBe(2);
    expect(retroLanes.lanes.some((l) => l.param === 'volume')).toBe(true);
    clearRetrospectiveGestures();

    // 10c. sculptWaveLod cache returns identical reference on repeated steady-state calls
    const lod: WaveLod = {
      bins: 8,
      minsL: new Float32Array(8).fill(-0.5),
      maxsL: new Float32Array(8).fill(0.5),
      rmsL: new Float32Array(8).fill(0.35),
    };
    const sc = { ...createDefaultWaveSculpt(), drive: 0.4 };
    const first = sculptWaveLod(lod, sc);
    const second = sculptWaveLod(lod, sc);
    expect(first).not.toBe(lod);
    expect(second).toBe(first);

    // 10d. Keys MidiFX Burn + Stretch + Mutate helpers
    const seedNotes = [
      { id: 'k1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.85 },
      { id: 'k2', pitch: 'G4', midi: 67, startTime: 2, duration: 2, velocity: 0.8 },
    ];
    const burned = buildMidiFxBurnNotes(
      seedNotes,
      { 0: 1, 2: 2, 3: 1 },
      0,
      16,
      { rootSemi: 0, intervals: [0, 2, 3, 5, 7, 8, 10] },
      4,
    );
    expect(burned.length).toBeGreaterThan(0);
    const stretched = stretchMidiNotes(seedNotes, 2.0, 32);
    expect(stretched[1].startTime).toBeCloseTo(4, 3);
    expect(stretched[0].duration).toBeCloseTo(4, 3);
    const mutated = mutateMidiNotes(seedNotes, 0, [0, 2, 3, 5, 7, 8, 10], 42);
    expect(mutated).toHaveLength(seedNotes.length);

    // 10e. Local Control Room monitoring for Master DIM & MONO (zero master.bus mutation)
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => { });
    useDawStore.getState().setTracks([makeTrack('master')]);
    useDawStore.getState().setControlRoom({ dim: true });
    useDawStore.getState().setMonoMaster(true);
    const masterTrack = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(useDawStore.getState().controlRoom.dim).toBe(true);
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(useDawStore.getState().monoMaster).toBe(true);
    expect(masterTrack.bus?.dim).toBe(false);
    expect(masterTrack.bus?.mono).toBe(false);
  });

  it('11. maps automated reverb.damping & saturator.tone to real Hz and enforces exact host parameter ranges', () => {
    // reverb.damping: [0, 1] -> 600 + (1 - raw) * 17400 Hz (18000..600 Hz)
    expect(scaleDeviceAutomationPoint('reverb', 'damping', 0)).toBeCloseTo(18000, 4);
    expect(scaleDeviceAutomationPoint('reverb', 'damping', 0.5)).toBeCloseTo(9300, 4);
    expect(scaleDeviceAutomationPoint('reverb', 'damping', 1)).toBeCloseTo(600, 4);

    // saturator.tone: [0, 1] -> 800 + raw * 19200 Hz (800..20000 Hz)
    expect(scaleDeviceAutomationPoint('saturator', 'tone', 0)).toBeCloseTo(800, 4);
    expect(scaleDeviceAutomationPoint('saturator', 'tone', 0.5)).toBeCloseTo(10400, 4);
    expect(scaleDeviceAutomationPoint('saturator', 'tone', 1)).toBeCloseTo(20000, 4);

    // Dead keys removed; synced eq & sculpt ranges
    expect(getDeviceParamRange('eq', 'masterMode')).toBeNull();
    expect(getDeviceParamRange('reverb', 'modulation')).toBeNull();
    expect(getDeviceParamRange('eq', 'low')).toEqual({ min: -18, max: 18 });
    expect(getDeviceParamRange('eq', 'mid')).toEqual({ min: -18, max: 18 });
    expect(getDeviceParamRange('eq', 'high')).toEqual({ min: -18, max: 18 });
    expect(getDeviceParamRange('eq', 'b1Gain')).toEqual({ min: -18, max: 18 });
    expect(getDeviceParamRange('eq', 'b1DynRange')).toEqual({ min: -18, max: 18 });
    expect(getDeviceParamRange('eq', 'b1DynAttack')).toEqual({ min: 0.5, max: 250 });
    expect(getDeviceParamRange('eq', 'b1DynAttackMs')).toEqual({ min: 0.5, max: 250 });
    expect(getDeviceParamRange('sculpt', 'durationHint')).toEqual({ min: 0, max: 600 });
  });

  it('12. parses CLAP_PARAM_IS_HIDDEN (1<<2) from live synth.wasm and propagates hidden specs from shelf.json', async () => {
    const nodeRequire = createRequire(import.meta.url);
    const engineWasmPath = nodeRequire.resolve('@rawchunks/dsp/engine.wasm');
    const dspDistDir = path.dirname(engineWasmPath);
    const synthBytes = fs.readFileSync(path.join(dspDistDir, 'plugins/synth.wasm'));
    const probe = await probeWclapModule(synthBytes);

    for (const hiddenId of [28, 29, 30, 31]) {
      const p = probe.params.find((prm) => prm.id === hiddenId);
      expect(p, `synth param ${hiddenId} must exist`).toBeDefined();
      expect(p?.hidden, `synth param ${hiddenId} must be hidden`).toBe(true);
    }
    expect(probe.params.find((prm) => prm.id === 0)?.hidden).toBeUndefined();
    expect(probe.params.find((prm) => prm.id === 7)?.hidden).toBeUndefined();

    // fetchPluginShelf propagates explicit hidden: true from shelf.json
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        plugins: [
          {
            id: 'space.rawchunks.synth',
            name: 'Synth',
            vendor: 'Rawchunks',
            license: 'MIT',
            category: 'instrument',
            format: 'wclap',
            summary: 'Synth',
            moduleWasmUrl: 'plugins/synth.wasm',
            params: [
              { id: 0, key: '0', name: 'Engine', min: 0, max: 7, default: 0 },
              { id: 28, key: '28', name: 'Note Wave', min: -1, max: 5, default: -1, hidden: true },
            ],
          },
        ],
      }),
    } as unknown as Response);
    const shelf = await fetchPluginShelf('https://example.test/custom-shelf.json');
    fetchSpy.mockRestore();
    expect(shelf[0].params.find((p) => p.id === 0)?.hidden).toBeUndefined();
    expect(shelf[0].params.find((p) => p.id === 28)?.hidden).toBe(true);
  });

  it('13. round-trips frozen.{fx, spatial, sculpt} and clip.cas across LoroDoc and WIP snapshot/hydration', () => {
    const casManifest: ClipCasManifest = {
      hash: 'b'.repeat(64),
      totalBytes: 4096,
      contentType: 'audio/wav',
      chunkSize: 4096,
      chunkHashes: ['c'.repeat(64)],
    };
    const frozenFx = { ...structuredClone(DEFAULT_FX), reverb: 0.42, hpf: 120 };
    const frozenSpatial = { ...DEFAULT_SPATIAL, azimuth: 35, elevation: 18, distance: 2.5 };
    const frozenSculpt = { ...createDefaultWaveSculpt(), drive: 0.62, gainDb: 2.5, texture: -0.3 };

    const stemFrozenTrack = makeTrack('vox', {
      layerName: 'vocals',
      originalUrl: 'https://example.test/vox.wav',
      clips: [
        {
          id: 'clip-vox-frozen',
          name: 'Vox Frozen',
          url: `cas://${casManifest.hash}`,
          opfsKey: 'freeze:vox:k1',
          cas: casManifest,
          startTime: 0,
          offset: 0,
          duration: 12,
        },
      ],
      frozen: {
        opfsKey: 'freeze:vox:k1',
        clips: [
          {
            id: 'clip-vox-orig',
            name: 'Vox Original',
            url: 'https://example.test/vox.wav',
            cas: casManifest,
            startTime: 0,
            offset: 0,
            duration: 12,
          },
        ],
        devices: [createDefaultDevice('eq')],
        fx: frozenFx,
        spatial: frozenSpatial,
        sculpt: frozenSculpt,
      },
    });
    const synthFrozenTrack = makeTrack('inst-1', {
      type: 'pianoroll',
      instrumentKind: 'keys',
      clips: [
        {
          id: 'clip-inst-frozen',
          name: 'Keys Frozen',
          url: 'opfs://freeze:inst-1:k1',
          opfsKey: 'freeze:inst-1:k1',
          cas: casManifest,
          startTime: 0,
          offset: 0,
          duration: 8,
        },
      ],
      frozen: {
        opfsKey: 'freeze:inst-1:k1',
        clips: [],
        devices: [createDefaultDevice('reverb')],
        fx: frozenFx,
        spatial: frozenSpatial,
        sculpt: frozenSculpt,
      },
    });

    // 1. LoroDoc round-trip (syncFromProjectState -> exportLoroSnapshot -> importLoroBytes -> extractProjectState)
    const peerA = createDawDoc('freeze-a');
    const peerB = createDawDoc('freeze-b');
    peerA.syncFromProjectState({
      songId: 'song-freeze',
      bpm: 120,
      tracks: [makeTrack('master'), stemFrozenTrack, synthFrozenTrack],
    });
    peerB.importLoroBytes(peerA.exportLoroSnapshot());
    const extracted = peerB.extractProjectState()!;
    const loroVox = extracted.tracks.find((t) => t.id === 'vox')!;
    expect(loroVox.frozen?.fx?.reverb).toBeCloseTo(0.42, 4);
    expect(loroVox.frozen?.spatial?.azimuth).toBeCloseTo(35, 4);
    expect(loroVox.frozen?.sculpt?.drive).toBeCloseTo(0.62, 4);
    expect(loroVox.clips[0].cas).toEqual(casManifest);
    peerA.dispose();
    peerB.dispose();

    // 2. WIP snapshot -> hydrateWipSnapshot round-trip
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setTempoMap').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncVcaGroups').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncAuxBuses').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMetronome').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => { });

    useDawStore.setState({
      songId: 'song-freeze',
      duration: 12,
      tracks: [makeTrack('master'), stemFrozenTrack, synthFrozenTrack],
    });
    const wip = useDawStore.getState().buildWipSnapshot();
    expect(wip.trackEdits.vocals.frozen.sculpt.drive).toBeCloseTo(0.62, 4);
    expect(wip.synthTracks[0].frozen.sculpt.drive).toBeCloseTo(0.62, 4);

    // Reset tracks to clean pre-hydration base and hydrate from WIP snapshot
    useDawStore.setState({
      songId: 'song-freeze',
      duration: 12,
      tracks: [
        makeTrack('master'),
        makeTrack('vox', { layerName: 'vocals', originalUrl: 'https://example.test/vox.wav', clips: [] }),
      ],
    });
    useDawStore.getState().hydrateWipSnapshot(wip);

    const hydratedVox = useDawStore.getState().tracks.find((t) => t.id === 'vox')!;
    const hydratedInst = useDawStore.getState().tracks.find((t) => t.id === 'inst-1')!;
    expect(hydratedVox.frozen?.fx?.reverb).toBeCloseTo(0.42, 4);
    expect(hydratedVox.frozen?.spatial?.azimuth).toBeCloseTo(35, 4);
    expect(hydratedVox.frozen?.sculpt?.drive).toBeCloseTo(0.62, 4);
    expect(hydratedVox.clips[0].cas).toEqual(casManifest);
    expect(hydratedInst.frozen?.sculpt?.drive).toBeCloseTo(0.62, 4);
  });

  it('14. renders unclamped synth (0..7) & split HPSS (0..3) visualizers and enforces >= 44px coarse touch targets', () => {
    const pluginsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/daw/plugins.ts'), 'utf8');
    expect(pluginsSrc).toContain("Math.max(0, Math.min(7, Math.round(readParam(p, ['0', 'engine'], 0))))");
    expect(pluginsSrc).toContain("Math.max(0, Math.min(7, Math.round(readParam(p, ['6', 'filterMode'], 0))))");
    expect(pluginsSrc).toContain("['VA DUAL', 'TZFM', 'WAVETABLE', 'SUPERSAW', 'TINE FM', 'ACID', 'DELTA', 'FOLDFM']");
    expect(pluginsSrc).toContain("Math.max(0, Math.min(3, Math.round(readParam(p, ['0', 'mode'], 0))))");
    expect(pluginsSrc).toContain("['MULTIBAND', 'MID-SIDE', 'PARALLEL', 'HPSS']");
    expect(pluginsSrc).toContain("modeIdx === 3 ? 'HARM'");
    expect(pluginsSrc).toContain("modeIdx === 3 ? 'PERC'");
    expect(pluginsSrc).toContain("modeIdx === 3 ? 'RESID'");

    const songsCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/songs.css'), 'utf8');
    const toolboxCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/daw/toolbox.css'), 'utf8');
    const coarseIdx1 = songsCss.indexOf('@media (pointer: coarse) {');
    const coarseEnd1 = songsCss.indexOf('@media (max-width: 768px)', coarseIdx1);
    expect(songsCss.slice(coarseIdx1, coarseEnd1)).not.toMatch(/36px/);
    const coarseIdx2 = songsCss.indexOf('@media (max-height: 540px) and (pointer: coarse) {');
    const coarseEnd2 = songsCss.indexOf('.publish-match-hold', coarseIdx2);
    expect(songsCss.slice(coarseIdx2, coarseEnd2)).not.toMatch(/3[24]px/);
    expect(toolboxCss).not.toContain('calc(var(--touch-target) - 4px)');
    const eqCoarseIdx = toolboxCss.indexOf('.wb-mobile-eq-card .wb-color-slider {');
    expect(toolboxCss.slice(eqCoarseIdx, eqCoarseIdx + 240)).toContain('height: var(--touch-target)');
  });

  it('15. forwards RT clip.warp (with warpMode) and clip.warpMode messages to the AudioWorklet end-to-end', () => {
    expect(encodeWarpMode('off')).toBe(0);
    expect(encodeWarpMode('repitch')).toBe(0);
    expect(encodeWarpMode('transient')).toBe(1);
    expect(encodeWarpMode('sliced')).toBe(1);
    expect(encodeWarpMode('polyphonic')).toBe(2);
    expect(encodeWarpMode('elastic')).toBe(2);
    expect(encodeWarpMode('granular')).toBe(2);
    expect(encodeWarpMode('solo')).toBe(3);
    expect(encodeWarpMode('spectral')).toBe(3);

    const posted: Array<Record<string, unknown>> = [];
    const host = new DspHost();
    (host as unknown as { workletNode: unknown; ready: boolean }).workletNode = {
      port: { postMessage: (msg: Record<string, unknown>) => posted.push(msg), onmessage: null },
    };
    (host as unknown as { ready: boolean }).ready = true;

    const numId = host.getNumericTrackId('vox');
    host.uploadedClipMeta.set('vox:c1', { clipId: 1, durationSec: 4, signature: 'sig1' });
    const ops = host.buildTrackPlacementsOps('vox', [
      {
        clipKey: 'vox:c1',
        clipId: 'c1',
        startSec: 0,
        offsetSec: 0,
        durationSec: 4,
        warpMode: 'solo',
        warpMarkers: [{ timelineSec: 2, sourceSec: 1.8 }],
      },
    ]);
    expect(ops).toContainEqual(
      expect.objectContaining({ type: 'clip.warpMode', trackId: numId, placementIdx: 0, warpMode: 3 }),
    );

    posted.length = 0;
    host.setClipWarpMarkers('vox', 'c1', [{ timelineSec: 1.5, sourceSec: 1.25 }], 'transient');
    expect(posted).toContainEqual({
      type: 'clip.warp',
      trackId: numId,
      placementIdx: 0,
      markers: [{ timelineSec: 1.5, sourceSec: 1.25 }],
      warpMode: 1,
    });

    posted.length = 0;
    host.setClipWarpMode('vox', 'c1', 'solo');
    expect(posted).toContainEqual({
      type: 'clip.warpMode',
      trackId: numId,
      placementIdx: 0,
      warpMode: 3,
    });

    // Store action updates clip.warpMode, calls dawEngine.setClipWarpMode, and supports undo/redo
    const modeSpy = vi.spyOn(dawEngine, 'setClipWarpMode').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    useDawStore.setState({
      tracks: [
        makeTrack('master'),
        makeTrack('vox', {
          clips: [
            {
              id: 'c1',
              name: 'Vox',
              url: 'https://example.test/vox.wav',
              startTime: 0,
              offset: 0,
              duration: 4,
              warpMode: 'elastic',
              warpMarkers: [{ id: 'w1', timelineSec: 2, sourceSec: 1.8 }],
            },
          ],
        }),
      ],
    });
    useDawStore.getState().setClipWarpMode('vox', 'c1', 'solo');
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vox')?.clips[0].warpMode).toBe('solo');
    expect(modeSpy).toHaveBeenCalledWith('vox', 'c1', 'solo');
  });

  it('16. deduplicates ClapOfflineInstance & ClapWorkerInstance onto single canonical ClapInstance in clap.ts', () => {
    expect(ClapOfflineInstance).toBe(ClapInstance);
    expect(ClapWorkerInstance).toBe(ClapInstance);
    const renderSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/daw/engine/render.ts'), 'utf8');
    const bounceSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/daw/worker/bounce.ts'), 'utf8');
    expect(renderSrc).not.toContain('export class ClapOfflineInstance');
    expect(bounceSrc).not.toContain('export class ClapWorkerInstance');
  });

  it('17. persists Main/Alt track revisions canonically on DAWTrack across undo/redo, WIP hydration, Loro CRDT & diff hunks', () => {
    const laneSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/daw/board/lane.tsx'), 'utf8');
    expect(laneSrc).not.toContain('trackVersionStore');

    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setTempoMap').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncVcaGroups').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncAuxBuses').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMetronome').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => { });

    const mainDev = { ...createDefaultDevice('eq'), id: 'dev-eq-main' };
    const altDev = { ...createDefaultDevice('reverb'), id: 'dev-rev-alt' };
    useDawStore.setState({
      songId: 'song-rev',
      duration: 8,
      tracks: [
        makeTrack('master'),
        makeTrack('vox', {
          layerName: 'vocals',
          originalUrl: 'https://example.test/vox.wav',
          devices: [mainDev],
          clips: [
            {
              id: 'clip-vox',
              name: 'Vox Main',
              url: 'https://example.test/vox.wav',
              startTime: 0,
              offset: 0,
              duration: 8,
            },
          ],
        }),
      ],
    });

    // Switch Main -> Alt, modify devices on Alt, switch back & forth
    expect(useDawStore.getState().toggleTrackVersion('vox')).toBe('Alt');
    useDawStore.getState().setTrackDevices('vox', [altDev]);
    expect(useDawStore.getState().toggleTrackVersion('vox')).toBe('Main');
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vox')?.devices?.[0]?.id).toBe('dev-eq-main');
    expect(useDawStore.getState().toggleTrackVersion('vox')).toBe('Alt');
    const altTrack = useDawStore.getState().tracks.find((t) => t.id === 'vox')!;
    expect(altTrack.revisions?.active).toBe('Alt');
    expect(altTrack.revisions?.main.devices[0]?.id).toBe('dev-eq-main');
    expect(altTrack.revisions?.alt?.devices[0]?.id).toBe('dev-rev-alt');

    // Undo / Redo restores active revision cleanly
    useDawStore.getState().undo();
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vox')?.revisions?.active).toBe('Main');
    useDawStore.getState().redo();
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vox')?.revisions?.active).toBe('Alt');

    // LoroDoc CRDT round-trip
    const peerA = createDawDoc('rev-a');
    const peerB = createDawDoc('rev-b');
    peerA.syncFromProjectState({
      songId: 'song-rev',
      bpm: 120,
      tracks: useDawStore.getState().tracks,
    });
    peerB.importLoroBytes(peerA.exportLoroSnapshot());
    const extracted = peerB.extractProjectState()!;
    const loroVox = extracted.tracks.find((t) => t.id === 'vox')!;
    expect(loroVox.revisions?.active).toBe('Alt');
    expect(loroVox.revisions?.main.devices[0]?.id).toBe('dev-eq-main');
    expect(loroVox.revisions?.alt?.devices[0]?.id).toBe('dev-rev-alt');
    peerA.dispose();
    peerB.dispose();

    // WIP snapshot -> hydrateWipSnapshot round-trip
    const wip = useDawStore.getState().buildWipSnapshot();
    expect(wip.trackEdits.vocals.revisions.active).toBe('Alt');
    useDawStore.setState({
      songId: 'song-rev',
      duration: 8,
      tracks: [
        makeTrack('master'),
        makeTrack('vox', { layerName: 'vocals', originalUrl: 'https://example.test/vox.wav', clips: [] }),
      ],
    });
    useDawStore.getState().hydrateWipSnapshot(wip);
    const hydratedVox = useDawStore.getState().tracks.find((t) => t.id === 'vox')!;
    expect(hydratedVox.revisions?.active).toBe('Alt');
    expect(hydratedVox.revisions?.main.devices[0]?.id).toBe('dev-eq-main');
    expect(hydratedVox.revisions?.alt?.devices[0]?.id).toBe('dev-rev-alt');

    // Acoustic Git diff hunks cover track revisions
    const baseSnap: BranchStateSnapshot = { tracks: [makeTrack('vox')] };
    const nextSnap: BranchStateSnapshot = { tracks: [hydratedVox] };
    const hunks = computeStateHunks(baseSnap, nextSnap);
    const revHunk = hunks.find((h) => h.id === 'track:vox:revisions');
    expect(revHunk).toBeDefined();
    const merged = applySelectedHunks(baseSnap, nextSnap, [revHunk!.id]);
    expect(merged.tracks?.[0].revisions?.active).toBe('Alt');
  });

  it('18. renders dynamic Aux 3-16 return mini-strips with bounded pagination on Desktop GroupBusColumn & Mobile .wb-aux-dock', () => {
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => { });
    vi.spyOn(dawEngine, 'setAuxBus').mockImplementation(() => { });

    useDawStore.setState({
      songId: 'song-aux',
      mixerRoutingOpen: true,
      selectedTrackId: 'vox',
      tracks: [makeTrack('master'), makeTrack('vox')],
      auxBuses: {},
    });
    const aux3 = useDawStore.getState().ensureDynamicAuxTrack(2);
    const aux5 = useDawStore.getState().ensureDynamicAuxTrack(4);
    expect(aux3.id).toBe('aux-2');
    expect(aux5.id).toBe('aux-4');

    // Desktop routing pane (GroupBusColumn)
    const desk = render(React.createElement(Mixer, { mobile: false }));
    const busCol = desk.container.querySelector('.wb-bus-aux-col') as HTMLElement;
    expect(busCol).toBeTruthy();
    expect(within(busCol).getByText('AUX A')).toBeTruthy();
    expect(within(busCol).getByText('AUX B')).toBeTruthy();
    expect(within(busCol).getByText('1/2')).toBeTruthy();
    fireEvent.click(within(busCol).getByLabelText('Next aux returns page'));
    expect(within(busCol).getByText('AUX 3')).toBeTruthy();
    expect(within(busCol).getByText('AUX 5')).toBeTruthy();
    expect(within(busCol).getByLabelText('AUX 3 return gain')).toBeTruthy();
    fireEvent.click(within(busCol).getByLabelText('Mute AUX 3'));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'aux-2')?.muted).toBe(true);
    desk.unmount();

    // Mobile channel sheet (.wb-aux-dock.is-mobile)
    const mob = render(React.createElement(Mixer, { mobile: true }));
    const auxDock = document.body.querySelector('.wb-aux-dock.is-mobile') as HTMLElement;
    expect(auxDock).toBeTruthy();
    expect(within(auxDock).getByText('AUX A')).toBeTruthy();
    expect(within(auxDock).getByText('AUX B')).toBeTruthy();
    fireEvent.click(within(auxDock).getByLabelText('Next aux returns page'));
    expect(within(auxDock).getByText('AUX 3')).toBeTruthy();
    expect(within(auxDock).getByText('AUX 5')).toBeTruthy();
    fireEvent.click(within(auxDock).getByLabelText('Solo AUX 5'));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'aux-4')?.solo).toBe(true);
    mob.unmount();
  });
});
