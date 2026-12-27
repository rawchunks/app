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

    vi.spyOn(dawEngine, 'setVcaGain').mockImplementation(() => {});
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
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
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
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => {});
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
});
