// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThirdwebProvider } from 'thirdweb/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IdentityContext, type IdentityContextValue } from '@/contexts/identity';
import { SessionContext, type SessionContextValue } from '@/contexts/session';
import { GateContext, type GateContextValue } from '@/lib/gate';
import { Network, type NetworkValue } from '@/hooks/use-network';
import { setCachedDecodedAudioBuffer } from '@/lib/audio/fetch';
import { computeAcousticBranchDiff, defaultBounceBranchRenderer } from '@/lib/daw/doc/diff';
import { dawEngine, Engine } from '@/lib/daw/engine';
import { resolveAudibleTracks } from '@/lib/daw/engine/graph';
import { dspHost } from '@/lib/daw/host';
import {
  buildIamfExportScene,
  renderAdmBwfOffThread,
} from '@/lib/daw/interchange';
import { marketCreator, parseRoute } from '@/lib/routes';
import { audioLogger } from '@/lib/daw/logger';
import * as neuralModule from '@/lib/daw/neural';
import { useDawStore } from '@/lib/daw/store';
import {
  AMP_PLUGIN_ID,
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultSpatial,
  createSynthDevice,
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  DENOISE_PLUGIN_ID,
  isInstrumentPlugin,
  MTRANS_PLUGIN_ID,
  ORBIT_PLUGIN_ID,
  SCULPTOR_PLUGIN_ID,
  SYNTH_PLUGIN_ID,
  VOCODER_PLUGIN_ID,
  type DAWTrack,
  type DeviceNode,
} from '@/lib/daw/types';
import {
  clearAssetCache,
  fetchPluginShelf,
  fetchShelfAssetBytes,
  migrateRetiredDevice,
  migrateRetiredTrackDevices,
  probeWclapModule,
  resolvePluginWeightAssetKey,
  wclapHost,
} from '@/lib/daw/wclap';
import { handleBounceRequest } from '@/lib/daw/worker/bounce';
import { encodeWavOffThread } from '@/lib/daw/encode';
import {
  ALTERNATE_PASS_OPTIONS,
  Export,
  renderIamfSpatialStems,
  resolveDeliveryPassTargetIds,
} from '@/components/daw/editor/export';
import { Header } from '@/components/daw/editor/header';
import { Browser } from '@/components/daw/toolbox/browser';
import { ControlRoom } from '@/components/daw/toolbox/control';
import { DeviceEditor } from '@/components/daw/toolbox/devices';
import { ModulateBar } from '@/components/daw/toolbox/modulate';

const APP_ROOT = path.resolve(__dirname, '../..');
const DSP_DIST = path.join(APP_ROOT, 'node_modules/@rawchunks/dsp/dist');

function makeFakeAudioBuffer(left: Float32Array, right: Float32Array, sampleRate = 48000): AudioBuffer {
  return {
    sampleRate,
    length: left.length,
    duration: left.length / sampleRate,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
    copyFromChannel: (dst: Float32Array, ch: number, start = 0) => {
      dst.set((ch === 0 ? left : right).subarray(start, start + dst.length));
    },
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeSine(freq: number, sr: number, frames: number, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  const w = (2 * Math.PI * freq) / sr;
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin(w * i);
  return out;
}

function rms(buf: Float32Array, start = 0, end = buf.length): number {
  const s = Math.max(0, start);
  const e = Math.min(buf.length, end);
  if (e <= s) return 0;
  let acc = 0;
  for (let i = s; i < e; i++) acc += buf[i] * buf[i];
  return Math.sqrt(acc / (e - s));
}

function makeTrack(id: string, name: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  const volume = overrides.volume ?? 1;
  const pan = overrides.pan ?? 0;
  return {
    id,
    name,
    type: 'stem',
    color: '#22c55e',
    volume,
    pan,
    muted: false,
    solo: false,
    mixer: { volume, pan, muted: false, solo: false },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: createDefaultBus(),
    spatial: createDefaultSpatial(),
    mounted: true,
    clips: [],
    ...overrides,
  };
}

function installDiskDspFetch(opts?: { corruptAsset?: string }): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let diskPath: string | null = null;
    if (urlStr.includes('shelf.json')) {
      diskPath = path.join(DSP_DIST, 'shelf.json');
    } else if (urlStr.includes('engine.wasm')) {
      diskPath = path.join(DSP_DIST, 'engine.wasm');
    } else if (urlStr.includes('/plugins/') && urlStr.endsWith('.wasm')) {
      const idx = urlStr.indexOf('/plugins/');
      diskPath = path.join(DSP_DIST, 'plugins', urlStr.slice(idx + '/plugins/'.length));
    } else if (urlStr.includes('/assets/') && urlStr.endsWith('.bin')) {
      const idx = urlStr.indexOf('/assets/');
      diskPath = path.join(DSP_DIST, 'assets', urlStr.slice(idx + '/assets/'.length));
    }
    if (diskPath && fs.existsSync(diskPath)) {
      const raw = new Uint8Array(fs.readFileSync(diskPath));
      if (opts?.corruptAsset && diskPath.endsWith(`${opts.corruptAsset}.bin`)) {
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

function parseWavHeader(bytes: Uint8Array): {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  bextOriginationDate: string | null;
} {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let bextOriginationDate: string | null = null;
  while (pos + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      dv.getUint8(pos),
      dv.getUint8(pos + 1),
      dv.getUint8(pos + 2),
      dv.getUint8(pos + 3),
    );
    const size = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      channels = dv.getUint16(pos + 10, true);
      sampleRate = dv.getUint32(pos + 12, true);
      bitsPerSample = dv.getUint16(pos + 22, true);
    } else if (id === 'bext' && pos + 8 + 330 <= bytes.byteLength) {
      // BWF bext layout: Description[256] + Originator[32] + OriginatorReference[32] + OriginationDate[10]
      const dateOffset = pos + 8 + 256 + 32 + 32;
      bextOriginationDate = new TextDecoder().decode(bytes.subarray(dateOffset, dateOffset + 10));
    }
    pos += 8 + size + (size & 1);
  }
  return { channels, sampleRate, bitsPerSample, bextOriginationDate };
}

beforeAll(() => {
  installDiskDspFetch();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  installDiskDspFetch();
});

describe('Wave 2 App Audit Remediation Regression Proofs (R1–R4, L5, F4–F5, H4, H7)', () => {
  it('R1 & H7: classifies vocoder.wasm as MIDI-controlled FX (not instrument) and renders non-silent Keys & Strudel audio with space.wasm AND vocoder.wasm', async () => {
    expect(isInstrumentPlugin(SYNTH_PLUGIN_ID, 'instrument')).toBe(true);
    expect(isInstrumentPlugin(SYNTH_PLUGIN_ID)).toBe(true);
    expect(isInstrumentPlugin(VOCODER_PLUGIN_ID, 'modulation')).toBe(false);
    expect(isInstrumentPlugin(VOCODER_PLUGIN_ID)).toBe(false);
    expect(isInstrumentPlugin(ORBIT_PLUGIN_ID, 'spatial')).toBe(false);
    expect(isInstrumentPlugin(AMP_PLUGIN_ID, 'amp')).toBe(false);

    // Real WASM descriptor probe on vocoder.wasm vs synth.wasm
    const vocoderBytes = fs.readFileSync(path.join(DSP_DIST, 'plugins/vocoder.wasm'));
    const synthBytes = fs.readFileSync(path.join(DSP_DIST, 'plugins/synth.wasm'));
    const vocProbe = await probeWclapModule(
      vocoderBytes.buffer.slice(vocoderBytes.byteOffset, vocoderBytes.byteOffset + vocoderBytes.byteLength),
    );
    const synthProbe = await probeWclapModule(
      synthBytes.buffer.slice(synthBytes.byteOffset, synthBytes.byteOffset + synthBytes.byteLength),
    );
    expect(vocProbe.capabilities.isInstrument).toBe(false);
    expect(vocProbe.capabilities.notePorts).toBe(true);
    expect(synthProbe.capabilities.isInstrument).toBe(true);
    expect(synthProbe.capabilities.notePorts).toBe(true);

    const sr = 48000;
    const keysWithSpace: DAWTrack = makeTrack('keys-space', 'Keys Orbit', {
      type: 'pianoroll',
      instrumentKind: 'keys',
      devices: [
        {
          id: 'dev-orbit-1',
          kind: 'wclap',
          pluginId: ORBIT_PLUGIN_ID,
          name: 'Orbit',
          enabled: true,
          params: { '0': 25, '1': 10, '2': 1.5, '6': 1.0 },
        },
      ],
      midiNotes: [
        { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.9 },
        { id: 'n2', pitch: 'G4', midi: 67, startTime: 0, duration: 4, velocity: 0.85 },
      ],
    });

    const strudelWithVocoder: DAWTrack = makeTrack('strudel-voc', 'Strudel Vocoder', {
      type: 'strudel',
      instrumentKind: 'pattern',
      patternCode: 'note("c4 e4 g4 c5").s("sawtooth")',
      devices: [
        {
          id: 'dev-voc-1',
          kind: 'wclap',
          pluginId: VOCODER_PLUGIN_ID,
          name: 'Vocoder',
          enabled: true,
          params: { '0': 0, '9': 1.0 },
        },
      ],
    });

    // 1. Offline Engine render (also validates auto-mount of __inst_synth__ alongside space.wasm & vocoder.wasm)
    const eng = new Engine(true, false, {
      getState: () => ({
        tracks: [keysWithSpace, strudelWithVocoder],
        takes: [],
        duration: 0.6,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'keys-space',
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });

    const keysPcm = await eng.renderPcm(['keys-space'], 0.5, 0, { sampleRate: sr });
    expect(rms(keysPcm.channels[0], 512, Math.round(sr * 0.4))).toBeGreaterThan(0.015);

    const strudelPcm = await eng.renderPcm(['strudel-voc'], 0.5, 0, { sampleRate: sr });
    expect(rms(strudelPcm.channels[0], 512, Math.round(sr * 0.4))).toBeGreaterThan(0.0015);

    // 2. Direct worker/bounce.ts path (workerClaps containing BOTH synth.wasm + space.wasm AND synth.wasm + vocoder.wasm)
    const spaceBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST, 'plugins/space.wasm')));
    const hrirBytes = new Uint8Array(fs.readFileSync(path.join(DSP_DIST, 'assets/hrir.bin')));
    const wRes = await handleBounceRequest({
      id: 9101,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.45,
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
        { fn: 'device_add', args: [1, 3, 16, 1] },
        { fn: 'device_set_bypass', args: [1, 3, 0] },
        { fn: 'device_set_param', args: [1, 3, 0, 1.0] },
        { fn: 'device_set_param', args: [1, 3, 1, 0.0] },
        { fn: 'device_set_param', args: [1, 3, 3, 1.0] },
      ],
      wclapSlots: [
        {
          trackNumId: 1,
          slotId: 2,
          pluginId: SYNTH_PLUGIN_ID,
          category: 'instrument',
          wasmBytes: new Uint8Array(synthBytes),
          params: [],
          notes: [{ startSec: 0, durationSec: 0.3, midi: 60, velocity: 0.9 }],
        },
        {
          trackNumId: 1,
          slotId: 3,
          pluginId: ORBIT_PLUGIN_ID,
          category: 'spatial',
          wasmBytes: spaceBytes,
          hrirBytes,
          params: [{ id: 0, value: 30 }, { id: 6, value: 1 }],
          notes: [],
        },
      ],
    });
    expect(wRes.response.ok).toBe(true);
    if (wRes.response.ok && wRes.response.kind === 'renderOffline') {
      const stereoMaxRms = Math.max(
        rms(wRes.response.left!, 512, Math.round(sr * 0.3)),
        rms(wRes.response.right!, 512, Math.round(sr * 0.3)),
      );
      expect(stereoMaxRms).toBeGreaterThan(0.015);
    }

    const wVocRes = await handleBounceRequest({
      id: 9102,
      kind: 'renderOffline',
      sampleRate: sr,
      startSec: 0,
      durationSec: 0.45,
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
        { fn: 'device_add', args: [1, 3, 16, 1] },
        { fn: 'device_set_bypass', args: [1, 3, 0] },
        { fn: 'device_set_param', args: [1, 3, 0, 1.0] },
        { fn: 'device_set_param', args: [1, 3, 1, 0.0] },
        { fn: 'device_set_param', args: [1, 3, 3, 1.0] },
      ],
      wclapSlots: [
        {
          trackNumId: 1,
          slotId: 2,
          pluginId: SYNTH_PLUGIN_ID,
          category: 'instrument',
          wasmBytes: new Uint8Array(synthBytes),
          params: [],
          notes: [{ startSec: 0, durationSec: 0.3, midi: 64, velocity: 0.9 }],
        },
        {
          trackNumId: 1,
          slotId: 3,
          pluginId: VOCODER_PLUGIN_ID,
          category: 'modulation',
          wasmBytes: new Uint8Array(vocoderBytes),
          params: [{ id: 0, value: 0 }, { id: 9, value: 1.0 }],
          notes: [{ startSec: 0, durationSec: 0.3, midi: 64, velocity: 0.9 }],
        },
      ],
    });
    expect(wVocRes.response.ok).toBe(true);
    if (wVocRes.response.ok && wVocRes.response.kind === 'renderOffline') {
      expect(rms(wVocRes.response.left!, 512, Math.round(sr * 0.3))).toBeGreaterThan(0.0015);
    }
  });

  it('R2: honors soloSafe on Dynamic Aux 3 and solo-safe tracks across graph.ts, render.ts, and diff.ts (while explicit mute still mutes)', async () => {
    const sr = 48000;
    const toneA = makeSine(220, sr, sr * 0.4, 0.4);
    const toneAux = makeSine(880, sr, sr * 0.4, 0.45);
    const toneMutedSafe = makeSine(440, sr, sr * 0.4, 0.45);
    const urlA = 'blob:audit-r2-solo';
    const urlAux = 'blob:audit-r2-aux3';
    const urlMutedSafe = 'blob:audit-r2-muted-safe';
    setCachedDecodedAudioBuffer(urlA, makeFakeAudioBuffer(toneA, toneA, sr));
    setCachedDecodedAudioBuffer(urlAux, makeFakeAudioBuffer(toneAux, toneAux, sr));
    setCachedDecodedAudioBuffer(urlMutedSafe, makeFakeAudioBuffer(toneMutedSafe, toneMutedSafe, sr));

    const soloedTrack = makeTrack('drums', 'Drums', {
      solo: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: true },
      clips: [{ id: 'c1', name: 'Drums', url: urlA, startTime: 0, offset: 0, duration: 0.4 }],
    });
    const aux3SoloSafe = makeTrack('aux-3', 'Aux 3', {
      type: 'bus',
      bus: { ...DEFAULT_BUS, soloSafe: true },
      clips: [{ id: 'c2', name: 'Aux 3 Return', url: urlAux, startTime: 0, offset: 0, duration: 0.4 }],
    });
    const mutedSoloSafe = makeTrack('aux-4', 'Aux 4 Muted', {
      type: 'bus',
      muted: true,
      mixer: { volume: 1, pan: 0, muted: true, solo: false },
      bus: { ...DEFAULT_BUS, soloSafe: true },
      clips: [{ id: 'c3', name: 'Aux 4', url: urlMutedSafe, startTime: 0, offset: 0, duration: 0.4 }],
    });
    const nonSoloTrack = makeTrack('bass', 'Bass', {
      clips: [{ id: 'c4', name: 'Bass', url: urlMutedSafe, startTime: 0, offset: 0, duration: 0.4 }],
    });
    const tracks = [soloedTrack, aux3SoloSafe, mutedSoloSafe, nonSoloTrack];

    // 1. graph.ts resolveAudibleTracks
    const graphRes = resolveAudibleTracks(
      { tracks, duration: 0.4, auxBuses: { 3: 'aux-3', 4: 'aux-4' } },
      { auditionTrackId: null, auditionLayerIds: null },
    );
    expect(graphRes.mutedByTrack.get('drums')).toBe(false);
    expect(graphRes.mutedByTrack.get('aux-3')).toBe(false);
    expect(graphRes.mutedByTrack.get('aux-4')).toBe(true);
    expect(graphRes.mutedByTrack.get('bass')).toBe(true);

    // 2. render.ts Engine.renderPcm: Aux 3 (soloSafe) stays audible when drums is soloed; muted Aux 4 stays silent!
    const eng = new Engine(true, false, {
      getState: () => ({
        tracks: [
          makeTrack('drums', 'Drums', {
            solo: true,
            mixer: { volume: 0, pan: 0, muted: false, solo: true },
            clips: [{ id: 'c1', name: 'Drums', url: urlA, startTime: 0, offset: 0, duration: 0.4 }],
          }),
          aux3SoloSafe,
          mutedSoloSafe,
          nonSoloTrack,
        ],
        takes: [],
        duration: 0.4,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'drums',
        auxBuses: { 3: 'aux-3', 4: 'aux-4' },
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const pcm = await eng.renderPcm(['drums', 'aux-3', 'aux-4', 'bass'], 0.35, 0, { sampleRate: sr });
    expect(rms(pcm.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.15);

    // 3. diff.ts defaultBounceBranchRenderer: renders Aux 3 audio when drums is soloed (muted drums gain=0 so only Aux 3 contributes)
    const diffOut = await defaultBounceBranchRenderer(
      {
        bpm: 120,
        duration: 0.35,
        auxBuses: { 3: 'aux-3', 4: 'aux-4' },
        tracks: [
          makeTrack('drums', 'Drums', {
            solo: true,
            mixer: { volume: 0, pan: 0, muted: false, solo: true },
            clips: [{ id: 'c1', name: 'Drums', url: urlA, startTime: 0, offset: 0, duration: 0.35 }],
          }),
          aux3SoloSafe,
          mutedSoloSafe,
        ],
      },
      { sampleRate: sr, maxSec: 0.35 },
    );
    expect(rms(diffOut.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.15);
  });

  it('R3: Export offline WAV bounce never mutates live setBounceDither and passes ditherBits=0, ditherShape=none to renderPcm', async () => {
    const masterTrack = makeTrack('master', 'Master');
    useDawStore.setState({
      songId: 'song-r3',
      songTitle: 'Dither Check',
      bpm: 120,
      duration: 2,
      timeSignature: [4, 4],
      tracks: [masterTrack],
      selectedTrackId: 'master',
      auxReturns: createDefaultAuxReturns(),
      automationLanes: [],
      modRoutes: [],
      globalModRoutes: [],
    });

    const liveDitherSpy = vi.spyOn(dawEngine, 'setBounceDither');
    const renderPcmSpy = vi.spyOn(dawEngine, 'renderPcm').mockResolvedValue({
      channels: [makeSine(440, 48000, 4800, 0.3), makeSine(440, 48000, 4800, 0.3)],
      sampleRate: 48000,
    });

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:audit-r3-wav');
    URL.revokeObjectURL = vi.fn();

    try {
      const onClose = vi.fn();
      render(
        React.createElement(Export, {
          isOpen: true,
          onClose,
          songId: 'song-r3',
          songTitle: 'Dither Check',
          songKey: 'C major',
          activeBranch: 'main',
        }),
      );

      // Default format is WAV 24-bit TPDF; click Render & Export
      const exportBtn = screen.getAllByRole('button').find((b) =>
        (b.textContent ?? '').toUpperCase().includes('RENDER & EXPORT'),
      );
      expect(exportBtn).toBeDefined();
      fireEvent.click(exportBtn!);

      await waitFor(() => expect(renderPcmSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      expect(liveDitherSpy).not.toHaveBeenCalled();
      const renderOpts = renderPcmSpy.mock.calls[0][3];
      expect(renderOpts?.ditherBits).toBe(0);
      expect(renderOpts?.ditherShape).toBe('none');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('R4 & L5: preserves dynamic Aux 3-16, paste-*, sample tracks, clip.anchors, originals, Sampler scheduling on WIP reload; cold-boots engine state; migrates retired plugins; loads amp/denoise weights fail-closed; renders Strudel per-note overrides & synth LFO/Glide/Mono', async () => {
    // A. Retired plugin one-time migration with exact param translation
    const retiredList: DeviceNode[] = [
      { id: 'r-tape', kind: 'wclap', pluginId: 'space.rawchunks.tape', name: 'Tape', enabled: true, params: { '0': 0.65, '1': 0.25, '4': 0.7 } },
      { id: 'r-fold', kind: 'wclap', pluginId: 'space.rawchunks.fold', name: 'Fold', enabled: true, params: { '0': 4.0, '4': 0.5 } },
      { id: 'r-hall', kind: 'wclap', pluginId: 'space.rawchunks.hall', name: 'Hall', enabled: true, params: { '0': 3.6, '1': 1.2, '3': 28, '5': 0.42 } },
      { id: 'r-glue', kind: 'wclap', pluginId: 'space.rawchunks.glue', name: 'Glue', enabled: true, params: { '0': -18, '1': 6, '5': 0.8 } },
      { id: 'r-trans', kind: 'wclap', pluginId: 'space.rawchunks.transient', name: 'Transient', enabled: true, params: { '0': 0.65, '1': -0.4, '2': -1.5, '5': 0.75 } },
    ];
    const migrated = retiredList.map((d) => migrateRetiredDevice(d));
    expect(migrated[0].kind).toBe('saturator');
    expect(migrated[0].pluginId).toBeUndefined();
    expect(migrated[0].params.mode).toBe('tape');
    expect(migrated[0].params.wet).toBeCloseTo(0.7, 4);

    expect(migrated[1].kind).toBe('saturator');
    expect(migrated[1].params.mode).toBe('fold');
    expect(migrated[1].params.wet).toBeCloseTo(0.5, 4);

    expect(migrated[2].kind).toBe('reverb');
    expect(migrated[2].params.decay).toBeCloseTo(3.6, 4);
    expect(migrated[2].params.wet).toBeCloseTo(0.42, 4);

    expect(migrated[3].kind).toBe('comp');
    expect(migrated[3].params.threshold).toBeCloseTo(-18, 4);
    expect(migrated[3].params.ratio).toBeCloseTo(6, 4);

    expect(migrated[4].kind).toBe('wclap');
    expect(migrated[4].pluginId).toBe(MTRANS_PLUGIN_ID);
    expect(migrated[4].params['0']).toBe(220);
    expect(migrated[4].params['1']).toBe(3200);
    expect(migrated[4].params['2']).toBeCloseTo(0.65, 4);
    expect(migrated[4].params['4']).toBeCloseTo(0.65, 4);
    expect(migrated[4].params['6']).toBeCloseTo(0.65, 4);
    expect(migrated[4].params['3']).toBeCloseTo(-0.4, 4);
    expect(migrated[4].params['9']).toBeCloseTo(0.75, 4);
    expect(migrated[4].params['11']).toBeCloseTo(-1.5, 4);

    // Track-level migration helper
    const migratedRes = migrateRetiredTrackDevices([makeTrack('t-mig', 'Guitar', { devices: [retiredList[0]] })]);
    expect(migratedRes.changed).toBe(true);
    expect(migratedRes.tracks[0].devices[0].kind).toBe('saturator');

    // B. WIP snapshot save + reload preserves Aux 3, paste-*, custom sample tracks, clip.anchors, originals, AND schedules Sampler tracks
    const scheduleSpy = vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    const syncOriginalsSpy = vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setTimeSignature').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setLoop').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setDimSolo').mockImplementation(() => {});

    const masterT = makeTrack('master', 'Master', {
      clips: [
        {
          id: 'c-anchor',
          name: 'Master Clip',
          url: 'https://cdn.example/master.wav',
          startTime: 0,
          offset: 0,
          duration: 8,
          anchors: [{ position: 0.25, radius: 0.04 }],
        },
      ],
    });
    const aux3T = makeTrack('aux-3', 'Aux 3 Verb', {
      type: 'bus',
      bus: { ...DEFAULT_BUS, soloSafe: true },
    });
    const pasteT = makeTrack('paste-01', 'Pasted Clip', {
      type: 'audio',
      clips: [{ id: 'cp1', name: 'Pasted', url: 'https://cdn.example/pasted.wav', startTime: 2, offset: 0, duration: 4 }],
    });
    const customSampleT = makeTrack('sample-loop-1', 'Custom Sample Loop', {
      type: 'sample',
      clips: [{ id: 'cs1', name: 'Loop', url: 'https://cdn.example/loop.wav', startTime: 0, offset: 0, duration: 4 }],
    });
    const samplerT = makeTrack('sampler-inst-1', 'Custom Sampler', {
      type: 'audio',
      instrumentKind: 'sampler',
      samplerZones: [
        {
          id: 'z1',
          clipId: 1,
          startSample: 0,
          endSample: 24000,
          rootNote: 60,
          lowKey: 36,
          highKey: 84,
          gainDb: 0,
          pan: 0,
          loopMode: 'forward',
        },
      ],
    });
    const originals = [{ start: 0, end: 8 }];

    useDawStore.setState({
      songId: 'song-wip-r4',
      bpm: 126,
      duration: 16,
      tracks: [masterT, aux3T, pasteT, customSampleT, samplerT],
      auxBuses: { 3: 'aux-3' },
      originals,
    });

    const wipSnap = useDawStore.getState().buildWipSnapshot();
    expect(wipSnap.originals).toHaveLength(1);
    expect(wipSnap.customTracks?.some((t) => t.id === 'aux-3')).toBe(true);
    expect(wipSnap.customTracks?.some((t) => t.id === 'paste-01')).toBe(true);
    expect(wipSnap.customTracks?.some((t) => t.id === 'sample-loop-1')).toBe(true);
    expect(wipSnap.synthTracks?.some((t) => t.id === 'sampler-inst-1')).toBe(true);

    // Simulate fresh cold reload with only master present before WIP hydration
    useDawStore.setState({
      songId: 'song-wip-r4',
      bpm: 120,
      duration: 16,
      tracks: [makeTrack('master', 'Master')],
      auxBuses: {},
      originals: [],
    });
    useDawStore.getState().hydrateWipSnapshot(wipSnap);

    const afterTracks = useDawStore.getState().tracks;
    expect(afterTracks.some((t) => t.id === 'aux-3')).toBe(true);
    expect(afterTracks.some((t) => t.id === 'paste-01')).toBe(true);
    expect(afterTracks.some((t) => t.id === 'sample-loop-1')).toBe(true);
    expect(afterTracks.some((t) => t.id === 'sampler-inst-1')).toBe(true);
    const reloadedMaster = afterTracks.find((t) => t.id === 'master');
    expect(reloadedMaster?.clips[0]?.anchors).toEqual([{ position: 0.25, radius: 0.04 }]);
    expect(useDawStore.getState().originals).toEqual(originals);
    expect(syncOriginalsSpy).toHaveBeenCalled();
    expect(scheduleSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'sampler-inst-1' }));

    // C. Cold-boot Engine.init() syncs tempoMap, meterMap, vcaGroups, auxBuses, modSources, modMacros, dimSolo, controlRoom to its DspHost
    const coldEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [makeTrack('master', 'Master'), aux3T],
        takes: [],
        duration: 16,
        bpm: 128,
        timeSignature: [4, 4],
        tempoMap: [{ beat: 0, bpm: 128, curve: 0 }, { beat: 16, bpm: 140, curve: 0 }],
        meterMap: [{ bar: 0, num: 4, den: 4 }],
        vcaGroups: [{ index: 0, name: 'Drums VCA', gain: 0.9, muted: false }],
        auxBuses: { 3: 'aux-3' },
        modMacros: [0.25, 0.5, 0.75, 1.0],
        modSources: [{ id: 4, kind: 'lfo', p0: 2.0, p1: 0, p2: 0, p3: 1 }],
        globalModRoutes: [],
        dimSolo: true,
        controlRoom: { ...createDefaultControlRoomState(), checkMode: 'mono', dim: true },
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const coldHost = (coldEngine as unknown as { host: typeof dspHost }).host;
    const spyHostInit = vi.spyOn(coldHost, 'init').mockResolvedValue(true);
    const spyTempoMap = vi.spyOn(coldHost, 'setTempoMap').mockImplementation(() => {});
    const spyMeterMap = vi.spyOn(coldHost, 'setMeterMap').mockImplementation(() => {});
    const spyDimSolo = vi.spyOn(coldHost, 'setDimSolo').mockImplementation(() => {});
    const spyMonState = vi.spyOn(coldHost, 'setMonitorState').mockImplementation(() => {});
    const spyVca = vi.spyOn(coldEngine, 'syncVcaGroups').mockImplementation(() => {});
    const spyAuxBus = vi.spyOn(coldEngine, 'syncAuxBuses').mockImplementation(() => {});
    const spyGlobalMods = vi.spyOn(coldEngine, 'syncGlobalMods').mockImplementation(() => {});
    await coldEngine.init();
    expect(spyHostInit).toHaveBeenCalled();
    expect(spyTempoMap).toHaveBeenCalledWith([{ beat: 0, bpm: 128, curve: 0 }, { beat: 16, bpm: 140, curve: 0 }]);
    expect(spyMeterMap).toHaveBeenCalledWith([{ bar: 0, num: 4, den: 4 }]);
    expect(spyVca).toHaveBeenCalledWith([{ index: 0, name: 'Drums VCA', gain: 0.9, muted: false }]);
    expect(spyAuxBus).toHaveBeenCalledWith({ 3: 'aux-3' });
    expect(spyGlobalMods).toHaveBeenCalledWith(
      [0.25, 0.5, 0.75, 1.0],
      [{ id: 4, kind: 'lfo', p0: 2.0, p1: 0, p2: 0, p3: 1 }],
      [],
      expect.any(Array),
    );
    expect(spyDimSolo).toHaveBeenCalledWith(true);
    expect(spyMonState).toHaveBeenCalledWith(expect.objectContaining({ checkMode: 'mono', dim: true }));

    // D. Fail-closed BLAKE3 OPFS/fetch loaders for amp.bin and denoise.bin
    expect(resolvePluginWeightAssetKey(AMP_PLUGIN_ID)).toBe('amp');
    expect(resolvePluginWeightAssetKey(DENOISE_PLUGIN_ID)).toBe('denoise');
    expect(resolvePluginWeightAssetKey(SCULPTOR_PLUGIN_ID)).toBeNull();

    // Tampered amp.bin MUST fail closed before valid bytes are cached!
    clearAssetCache();
    const restoreCorrupt = installDiskDspFetch({ corruptAsset: 'amp' });
    try {
      await expect(fetchShelfAssetBytes('amp', { bypassMemoryCache: true })).rejects.toThrow();
    } finally {
      restoreCorrupt();
      clearAssetCache('amp');
    }

    const ampWeights = await fetchShelfAssetBytes('amp');
    const denoiseWeights = await fetchShelfAssetBytes('denoise');
    expect(ampWeights.byteLength).toBeGreaterThan(1024);
    expect(denoiseWeights.byteLength).toBeGreaterThan(1024);

    // E. Offline bounce of amp.wasm + denoise.wasm with real BLAKE3-verified weights produces non-silent audio
    const sr = 48000;
    const toneUrl = 'blob:audit-r4-weights-tone';
    const sine = makeSine(330, sr, sr * 0.4, 0.35);
    setCachedDecodedAudioBuffer(toneUrl, makeFakeAudioBuffer(sine, sine, sr));
    const ampDenoiseTrack = makeTrack('amp-denoise', 'Amp + Denoise', {
      clips: [{ id: 'c-w', name: 'Tone', url: toneUrl, startTime: 0, offset: 0, duration: 0.4 }],
      devices: [
        { id: 'd-amp', kind: 'wclap', pluginId: AMP_PLUGIN_ID, name: 'Amp', enabled: true, params: { '0': 6.0, '2': 1.0 } },
        { id: 'd-den', kind: 'wclap', pluginId: DENOISE_PLUGIN_ID, name: 'Denoise', enabled: true, params: { '0': 0.5 } },
      ],
    });
    const weightEng = new Engine(true, false, {
      getState: () => ({
        tracks: [ampDenoiseTrack],
        takes: [],
        duration: 0.4,
        bpm: 120,
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'amp-denoise',
      }),
      setPlaying: () => {},
      setAuditionId: () => {},
      setSequencerStep: () => {},
    });
    const ampDenoisePcm = await weightEng.renderPcm(['amp-denoise'], 0.35, 0, { sampleRate: sr });
    expect(rms(ampDenoisePcm.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.05);

    // E2. Sculptor 32-band Float32Array erbDelta telemetry bridge flows cleanly through wclapHost
    const shelf = await fetchPluginShelf();
    const sculptorManifest = shelf.find((p) => p.id === SCULPTOR_PLUGIN_ID);
    expect(sculptorManifest).toBeDefined();
    const sculptorInst = await wclapHost.instantiate(sculptorManifest!, 'master', 'dev-sculptor-erb');
    let receivedErb: number[] | undefined;
    const unsubErb = wclapHost.subscribeInstanceTelemetry('dev-sculptor-erb', (snap) => {
      receivedErb = snap.erbDelta;
    });
    const fakeErb = new Float32Array(32);
    for (let b = 0; b < 32; b++) fakeErb[b] = -3.5 + b * 0.1;
    // Dispatch telemetry through dspHost's plugin telemetry listeners keyed by external slot key just as worklet.js does
    const slotKey = dspHost.getExternalSlotKey('master', 'dev-sculptor-erb');
    expect(slotKey).toBeTruthy();
    const hostAny = dspHost as unknown as {
      pluginTelemetryListeners: Set<(meters: Record<string, unknown>) => void>;
    };
    for (const fn of hostAny.pluginTelemetryListeners) {
      fn({
        [slotKey!]: {
          inPeak: 0.4,
          outPeak: 0.35,
          grDb: -2.1,
          bypassed: false,
          erbDelta: fakeErb,
        },
      });
    }
    expect(Array.isArray(receivedErb)).toBe(true);
    expect(receivedErb).toHaveLength(32);
    expect(receivedErb![0]).toBeCloseTo(-3.5, 4);
    expect(sculptorInst.telemetry.erbDelta).toHaveLength(32);
    unsubErb();
    wclapHost.destroy('dev-sculptor-erb');

    // F. Strudel per-note overrides (lpf + wave) and synth.wasm new params (22..27: LFO/Glide/Mono-Legato) produce real audio differences
    const renderStrudel = async (code: string, synthOverrides: Record<string, number> = {}) => {
      const synthDev = createSynthDevice('sawtooth');
      Object.assign(synthDev.params, synthOverrides);
      const t = makeTrack('strudel-ov', 'Strudel', {
        type: 'strudel',
        instrumentKind: 'pattern',
        patternCode: code,
        devices: [synthDev],
      });
      const e = new Engine(true, false, {
        getState: () => ({
          tracks: [t],
          takes: [],
          duration: 0.4,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'strudel-ov',
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      });
      return e.renderPcm(['strudel-ov'], 0.35, 0, { sampleRate: sr });
    };

    const strudelDark = await renderStrudel('note("c4").s("sawtooth").lpf(350)');
    const strudelBright = await renderStrudel('note("c4").s("sawtooth").lpf(9000)');
    const strudelLfoMono = await renderStrudel('note("c4 g4").s("sawtooth")', {
      '22': 8.0, // LFO Rate
      '23': 0.85, // LFO Depth
      '25': 0, // LFO Target = Pitch
      '26': 0.15, // Glide
      '27': 2, // Legato
    });
    expect(rms(strudelDark.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.01);
    expect(rms(strudelBright.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.01);
    expect(rms(strudelLfoMono.channels[0], 512, Math.round(sr * 0.3))).toBeGreaterThan(0.01);
    // Bright LPF must differ substantially from dark 350 Hz LPF
    let diffSum = 0;
    for (let i = 512; i < Math.round(sr * 0.3); i++) {
      diffSum += Math.abs(strudelBright.channels[0][i] - strudelDark.channels[0][i]);
    }
    expect(diffSum / (Math.round(sr * 0.3) - 512)).toBeGreaterThan(0.01);
  });

  it('F4: renders real WAV stems for buildIamfExportScene (never {}), eliminates ADM BWF +6 dB double-count when no explicit spatial tracks exist, and stamps today UTC YYYY-MM-DD', async () => {
    const sr = 48000;
    const toneUrl = 'blob:audit-f4-stereo';
    const sine = makeSine(440, sr, sr * 0.25, 0.3);
    setCachedDecodedAudioBuffer(toneUrl, makeFakeAudioBuffer(sine, sine, sr));

    const masterTrack = makeTrack('master', 'Master');
    const spatialVox = makeTrack('vocals', 'Lead Vocals', {
      spatial: {
        ...createDefaultSpatial(),
        enabled: true,
        mode: 'object',
        azimuth: 40,
        elevation: 10,
        distance: 1.4,
      },
      clips: [{ id: 'cv', name: 'Vox', url: toneUrl, startTime: 0, offset: 0, duration: 0.25 }],
    });

    // 1. IAMF real rendered stems
    const stems = await renderIamfSpatialStems(
      [masterTrack, spatialVox],
      0,
      0.25,
      async () => ({ channels: [sine, sine], sampleRate: sr }),
      (ch, rate) => encodeWavOffThread(ch, rate, 24, 'none'),
      sr,
    );
    const scene = buildIamfExportScene(
      { title: 'Spatial Proof', duration: 0.25, tracks: [masterTrack, spatialVox] },
      stems,
      { codec: 'flac', sampleRate: 48000, bitDepth: 24 },
    );
    expect(typeof scene.bed.audioBase64).toBe('string');
    expect((scene.bed.audioBase64 ?? '').length).toBeGreaterThan(100);
    expect(scene.objects).toHaveLength(1);
    expect(typeof scene.objects[0].audioBase64).toBe('string');
    expect((scene.objects[0].audioBase64 ?? '').length).toBeGreaterThan(100);

    // 2. ADM BWF with ZERO explicit spatial tracks -> strictly stereo bed (2 channels, zero duplicate object tracks -> zero +6 dB double-count) AND today's UTC date!
    const stereoOnlyTracks = [
      makeTrack('master', 'Master', {
        clips: [{ id: 'cm', name: 'Stereo Bed', url: toneUrl, startTime: 0, offset: 0, duration: 0.25 }],
      }),
      makeTrack('bass', 'Bass', {
        clips: [{ id: 'cb', name: 'Bass', url: toneUrl, startTime: 0, offset: 0, duration: 0.25 }],
      }),
    ];
    useDawStore.setState({
      tracks: stereoOnlyTracks,
      duration: 0.25,
      bpm: 120,
      selectedTrackId: 'master',
      originals: [],
      sectionEdits: [],
    });
    const admBytes = await renderAdmBwfOffThread({
      tracks: stereoOnlyTracks,
      targetIds: ['master', 'bass'],
      startSec: 0,
      endSec: 0.25,
      sampleRate: sr,
      title: 'Stereo Only ADM',
      bpm: 120,
      ditherShape: 'none',
    });
    const parsed = parseWavHeader(admBytes);
    expect(parsed.channels).toBe(2);
    const todayUtc = new Date().toISOString().slice(0, 10);
    expect(parsed.bextOriginationDate).toBe(todayUtc);
  });

  it('F5: truthful delivery passes (tv retains backing vocals, clean removed), ControlRoom store persistence, Header zero idle setInterval, ModulateBar independent S&H & track-scoped CLR, Browser async embeddings', async () => {
    // 1. Truthful delivery passes
    expect(ALTERNATE_PASS_OPTIONS.some((o) => String(o.id) === 'clean')).toBe(false);
    const passTracks = [
      makeTrack('master', 'Master'),
      makeTrack('lead-vox', 'Lead Vocals'),
      makeTrack('bgv', 'Backing Vocals'),
      makeTrack('drums', 'Drums'),
    ];
    const tvIds = resolveDeliveryPassTargetIds(passTracks, 'tv');
    expect(tvIds).toContain('bgv');
    expect(tvIds).toContain('drums');
    expect(tvIds).not.toContain('lead-vox');

    const instIds = resolveDeliveryPassTargetIds(passTracks, 'instrumental');
    expect(instIds).toContain('drums');
    expect(instIds).not.toContain('lead-vox');
    expect(instIds).not.toContain('bgv');

    const stemIds = resolveDeliveryPassTargetIds(passTracks, 'stems');
    expect(stemIds).toEqual(['lead-vox', 'bgv', 'drums']);

    // 2. ControlRoom persists state across unmount/remount in Zustand store
    useDawStore.setState({
      controlRoom: createDefaultControlRoomState(),
      tracks: [makeTrack('master', 'Master')],
    });
    vi.spyOn(dspHost, 'setMonitorState').mockImplementation(() => {});
    vi.spyOn(dspHost, 'setMonitorMute').mockImplementation(() => {});

    const firstCr = render(React.createElement(ControlRoom));
    const monoBtn = screen.getByRole('button', { name: 'MONO' });
    fireEvent.click(monoBtn);
    const dimBtn = screen.getByRole('button', { name: 'DIM' });
    fireEvent.click(dimBtn);
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(useDawStore.getState().controlRoom.dim).toBe(true);
    firstCr.unmount();

    // Remount fresh instance: must still show MONO & DIM active!
    render(React.createElement(ControlRoom));
    expect(screen.getByRole('button', { name: 'MONO' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'DIM' }).getAttribute('aria-pressed')).toBe('true');
    cleanup();

    // 3. Header creates ZERO setInterval timers while idle and updates via audioLogger subscription
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const subSpy = vi.spyOn(audioLogger, 'subscribe');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mockSessionCtx = {
      session: { active: false, budgetRemaining: '0', budgetMicro: 0, spentMicro: 0, expiresAt: 0 },
      credit: { active: false, budgetRemaining: '0', budgetMicro: 0, spentMicro: 0, expiresAt: 0 },
      activeSource: null,
      credits: { promo: null, balanceAtomics: '0', availableAtomics: '0', owner: null },
      creditsEnabled: false,
      loading: false,
      active: false,
      walletReady: false,
      fundingSource: null,
      preferredSource: null,
      setPreferredSource: () => {},
      creditsBalanceMicro: 0,
      refresh: async () => {},
      openModal: () => {},
      closeModal: () => {},
      modalOpen: false,
      requireSession: async () => false,
      isModalOpen: false,
    } as unknown as SessionContextValue;
    const mockIdentityCtx = {
      address: null,
      displayAddress: null,
      shortAddress: '',
      isConnected: false,
      chain: null,
      connect: async () => {},
      disconnect: async () => {},
    } as unknown as IdentityContextValue;
    const mockGateCtx: GateContextValue = {
      request: null,
      step: null,
      cancel: () => {},
      complete: () => {},
    };
    const mockNetworkCtx: NetworkValue = {
      selectedNetwork: null,
      setSelectedNetwork: () => {},
      paymentNetwork: null,
      chains: [],
      evmChains: [],
      solanaChains: [],
      isLoading: false,
      error: null,
      retry: () => {},
      getChainById: () => undefined,
      getChainByNetworkId: () => undefined,
    };
    render(
      React.createElement(
        ThirdwebProvider,
        null,
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            Network.Provider,
            { value: mockNetworkCtx },
            React.createElement(
              GateContext.Provider,
              { value: mockGateCtx },
              React.createElement(
                IdentityContext.Provider,
                { value: mockIdentityCtx },
                React.createElement(
                  SessionContext.Provider,
                  { value: mockSessionCtx },
                  React.createElement(Header, {
                    title: 'Idle Proof',
                    bpm: 120,
                    bpmMin: 40,
                    bpmMax: 240,
                    activeOpCount: 0,
                    progress: 0,
                    canUndo: false,
                    canRedo: false,
                    onBack: () => {},
                    onBpmChange: () => {},
                    onTogglePlay: () => {},
                    onStop: () => {},
                    onReturnToZero: () => {},
                    onToggleLoop: () => {},
                    onUndo: () => {},
                    onRedo: () => {},
                    onRevertAll: () => {},
                    onOpenBranches: () => {},
                    onOpenLive: () => {},
                    onOpenExport: () => {},
                    onOpenShortcuts: () => {},
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(subSpy).toHaveBeenCalled();
    cleanup();

    // 4. ModulateBar: S&H (src 6) has independent snhRateHz without mutating LFO 1 (src 4), and CLR only clears track.id routes
    const trackA = makeTrack('track-a', 'Synth A', {
      devices: [{ id: 'eq-a', kind: 'eq', name: 'EQ', enabled: true, params: { lowGain: 0 } }],
    });
    const trackB = makeTrack('track-b', 'Bass B', {
      devices: [{ id: 'eq-b', kind: 'eq', name: 'EQ', enabled: true, params: { lowGain: 0 } }],
    });
    useDawStore.setState({
      tracks: [trackA, trackB],
      modSources: [
        { id: 4, kind: 'lfo', p0: 1.5, p1: 0, p2: 0, p3: 1 },
        { id: 6, kind: 'snh', p0: 6.0, p1: 0, p2: 0, p3: 0 },
      ],
      globalModRoutes: [
        {
          id: 'r-a',
          srcId: 4,
          targetTrackId: 'track-a',
          targetDeviceId: 'eq-a',
          targetParam: 'lowGain',
          depth: 0.4,
          bipolar: true,
          deviceName: 'EQ',
          deviceKind: 'eq',
        },
        {
          id: 'r-b',
          srcId: 4,
          targetTrackId: 'track-b',
          targetDeviceId: 'eq-b',
          targetParam: 'lowGain',
          depth: 0.5,
          bipolar: true,
          deviceName: 'EQ',
          deviceKind: 'eq',
        },
      ],
    });

    render(React.createElement(ModulateBar, { track: trackA, expanded: true }));
    // Select S&H source (id 6) and adjust its rate slider -> LFO 1 (id 4) MUST remain 1.5 Hz!
    const snhBtn = screen.getByRole('button', { name: 'S&H' });
    fireEvent.click(snhBtn);
    const snhSlider = screen.getByLabelText('Sample and Hold rate Hz') as HTMLInputElement;
    fireEvent.change(snhSlider, { target: { value: '11.5' } });
    const sources = useDawStore.getState().modSources;
    expect(sources.find((s) => s.id === 6)?.p0).toBeCloseTo(11.5, 2);
    expect(sources.find((s) => s.id === 4)?.p0).toBeCloseTo(1.5, 2);

    // Click CLR on trackA -> MUST remove ONLY track-a's route and keep track-b's route intact!
    const clrBtn = screen.getByRole('button', { name: 'Clear modulation routes' });
    fireEvent.click(clrBtn);
    const remainingRoutes = useDawStore.getState().globalModRoutes;
    expect(remainingRoutes.some((r) => r.targetTrackId === 'track-a')).toBe(false);
    expect(remainingRoutes.some((r) => r.targetTrackId === 'track-b')).toBe(true);
    cleanup();

    // 5. Browser: never calls extractAcousticEmbeddingSync during render; computes embeddings asynchronously
    const syncEmbedSpy = vi.spyOn(neuralModule, 'extractAcousticEmbeddingSync');
    const asyncEmbedSpy = vi.spyOn(neuralModule, 'extractAcousticEmbedding').mockResolvedValue(new Float32Array(24));
    const buf = makeFakeAudioBuffer(makeSine(220, 48000, 4096, 0.4), makeSine(220, 48000, 4096, 0.4), 48000);
    const clipTrack = makeTrack('t-clip', 'Loop', {
      clips: [{ id: 'cl-1', name: 'Loop 1', url: 'blob:loop-1', startTime: 0, offset: 0, duration: 1, buffer: buf }],
    });
    useDawStore.setState({ tracks: [clipTrack] });

    render(React.createElement(Browser, { mode: 'samples', track: clipTrack }));
    expect(syncEmbedSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(asyncEmbedSpy).toHaveBeenCalled());
  });

  it('P1-A035-01: dispatches CLAP_EVENT_PARAM_MOD (type 6) across render.ts, worker/bounce.ts, and diff.ts so synth.wasm Cutoff 4000 Hz ± 800 Hz LFO never collapses spectral centroid', async () => {
    const sr = 48000;
    const duration = 0.5;
    const synthDevBase = {
      ...createSynthDevice('saw'),
      id: 'dev-synth-r5',
      enabled: true,
      params: {
        '0': 0, // VA engine
        '1': 0.65, // sawtooth shape
        '6': 0, // LP filter
        '7': 4000, // Cutoff 4000 Hz
        '8': 0.2,
        '9': 0, // Env Depth 0 so cutoff stays anchored at 4000 Hz
        '10': 0, // Keytrack 0
        '11': 0.002,
      },
    };
    const synthTrack = makeTrack('synth-r5', 'Synth R5', {
      type: 'pianoroll',
      instrumentKind: 'keys',
      devices: [synthDevBase],
      midiNotes: [
        { id: 'n1', pitch: 'C3', midi: 48, startTime: 0, duration: 0.48, velocity: 0.9 },
      ],
    });
    const modSources = [{ id: 4, kind: 'lfo' as const, p0: 4.0, p1: 0, p2: 0, p3: 1 }];
    const modRoutes = [
      {
        id: 'r-cutoff',
        srcId: 4,
        targetTrackId: 'synth-r5',
        targetDeviceId: 'dev-synth-r5',
        targetParam: 7,
        depth: 800,
        bipolar: true,
        deviceName: 'Synth',
        deviceKind: 'wclap' as const,
      },
    ];

    const spectralCentroidHz = (mono: Float32Array): number => {
      const n = 2048;
      const start = Math.min(Math.max(0, Math.floor(sr * 0.12)), Math.max(0, mono.length - n));
      let num = 0;
      let den = 0;
      for (let k = 1; k < n / 2; k += 2) {
        let re = 0;
        let im = 0;
        const w = (-2 * Math.PI * k) / n;
        for (let i = 0; i < n; i++) {
          const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
          const s = mono[start + i] * hann;
          const ang = w * i;
          re += s * Math.cos(ang);
          im += s * Math.sin(ang);
        }
        const mag = Math.hypot(re, im);
        const hz = (k * sr) / n;
        num += hz * mag;
        den += mag;
      }
      return den > 0 ? num / den : 0;
    };

    // 1. Unmodulated 4000 Hz baseline via render.ts
    useDawStore.setState({
      tracks: [synthTrack],
      duration,
      bpm: 120,
      selectedTrackId: 'synth-r5',
      originals: [],
      sectionEdits: [],
      modSources: [],
      globalModRoutes: [],
    });
    const basePcm = await dawEngine.renderPcm(['synth-r5'], duration, 0, { sampleRate: sr, allowSilence: false });
    const baseCentroid = spectralCentroidHz(basePcm.channels[0]);
    expect(baseCentroid).toBeGreaterThan(1000);

    // 2. Modulated 4000 Hz ± 800 Hz LFO via render.ts (direct main-thread offline path)
    useDawStore.setState({
      tracks: [synthTrack],
      duration,
      bpm: 120,
      selectedTrackId: 'synth-r5',
      originals: [],
      sectionEdits: [],
      modSources,
      globalModRoutes: modRoutes,
    });
    const directModPcm = await dawEngine.renderPcm(['synth-r5'], duration, 0, { sampleRate: sr, allowSilence: false });
    const directModCentroid = spectralCentroidHz(directModPcm.channels[0]);
    // Must stay anchored near 4000 Hz (within 30% of unmodulated centroid, NEVER collapsing -85% to ~250 Hz!)
    expect(directModCentroid).toBeGreaterThan(baseCentroid * 0.7);
    expect(directModCentroid).toBeLessThan(baseCentroid * 1.35);
    const directDiff = new Float32Array(Math.min(basePcm.channels[0].length, directModPcm.channels[0].length));
    for (let i = 0; i < directDiff.length; i++) {
      directDiff[i] = directModPcm.channels[0][i] - basePcm.channels[0][i];
    }
    expect(rms(directDiff)).toBeGreaterThan(1e-4);

    // 3. Modulated via worker/bounce.ts + diff.ts (`computeAcousticBranchDiff` -> `defaultBounceBranchRenderer` -> `worker/bounce.ts`)
    const diffRes = await computeAcousticBranchDiff({
      stateA: {
        branchId: 'base',
        bpm: 120,
        duration,
        tracks: [synthTrack],
        modSources: [],
        globalModRoutes: [],
      },
      stateB: {
        branchId: 'mod',
        bpm: 120,
        duration,
        tracks: [synthTrack],
        modSources,
        globalModRoutes: modRoutes,
      },
      sampleRate: sr,
      maxSec: duration,
    });
    const workerBaseCentroid = spectralCentroidHz(diffRes.audioA[0]);
    const workerModCentroid = spectralCentroidHz(diffRes.audioB[0]);
    expect(workerBaseCentroid).toBeGreaterThan(1000);
    expect(workerModCentroid).toBeGreaterThan(workerBaseCentroid * 0.7);
    expect(workerModCentroid).toBeLessThan(workerBaseCentroid * 1.35);
    // Modulation actually changes the signal slightly without destroying it
    expect(rms(diffRes.deltaNull[0])).toBeGreaterThan(1e-4);
  });

  it('P1-A035-02: renders client multichannel ADM BWF with 0.00 dB bed/object unity, zero HRIR comb-cancellation, zero double-volume, and canonical BS.2076 AP_00010002 M+030/M-030 XML', async () => {
    const sr = 48000;
    const duration = 0.25;
    const frames = Math.round(sr * duration);
    const sine = makeSine(1000, sr, frames, 0.5); // -9.03 dBFS
    const bedUrl = 'blob:adm-bed-sine';
    const objUrl = 'blob:adm-obj-sine';
    setCachedDecodedAudioBuffer(bedUrl, makeFakeAudioBuffer(sine, sine, sr));
    setCachedDecodedAudioBuffer(objUrl, makeFakeAudioBuffer(sine, sine, sr));

    const parseMultichannelAdm = (bytes: Uint8Array) => {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let pos = 12;
      let numCh = 0;
      let dataStart = 0;
      let dataSize = 0;
      let axml = '';
      const chnaPacks: string[] = [];
      while (pos + 8 <= bytes.byteLength) {
        const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
        const size = dv.getUint32(pos + 4, true);
        const body = pos + 8;
        if (tag === 'fmt ') {
          numCh = dv.getUint16(body + 2, true);
        } else if (tag === 'data') {
          dataStart = body;
          dataSize = size;
        } else if (tag === 'axml') {
          axml = new TextDecoder().decode(bytes.subarray(body, body + size));
        } else if (tag === 'chna') {
          const nUids = dv.getUint16(body + 2, true);
          for (let i = 0; i < nUids; i++) {
            const off = body + 4 + i * 40;
            const pk = new TextDecoder()
              .decode(bytes.subarray(off + 28, off + 39))
              .replaceAll('\0', '')
              .trim();
            chnaPacks.push(pk);
          }
        }
        pos += 8 + size + (size & 1);
      }
      const totalFrames = Math.floor(dataSize / (numCh * 3));
      const chData = Array.from({ length: numCh }, () => new Float32Array(totalFrames));
      for (let f = 0; f < totalFrames; f++) {
        for (let c = 0; c < numCh; c++) {
          const idx = dataStart + (f * numCh + c) * 3;
          let v = bytes[idx] | (bytes[idx + 1] << 8) | (bytes[idx + 2] << 16);
          if (v & 0x800000) v |= ~0xffffff;
          chData[c][f] = v / 8388608;
        }
      }
      return { numCh, chData, axml, chnaPacks };
    };

    const toDb = (val: number) => (val > 1e-12 ? 20 * Math.log10(val) : -240);

    // Case 1: Unity volume=1.0 3D object at az=35°, el=10° -> exact 0.00 dB unity vs stereo bed!
    const unityTracks = [
      makeTrack('bed', 'Bed', {
        volume: 1.0,
        clips: [{ id: 'c-bed', name: 'Bed', url: bedUrl, startTime: 0, offset: 0, duration }],
      }),
      makeTrack('obj', 'Lead 3D', {
        volume: 1.0,
        spatial: {
          ...createDefaultSpatial(),
          enabled: true,
          binaural: true,
          mode: 'binaural',
          azimuth: 35,
          elevation: 10,
          distance: 1.0,
        },
        clips: [{ id: 'c-obj', name: 'Obj', url: objUrl, startTime: 0, offset: 0, duration }],
      }),
    ];
    useDawStore.setState({
      tracks: unityTracks,
      duration,
      bpm: 120,
      selectedTrackId: 'bed',
      originals: [],
      sectionEdits: [],
    });
    const unityBytes = await renderAdmBwfOffThread({
      tracks: unityTracks,
      targetIds: ['bed', 'obj'],
      startSec: 0,
      endSec: duration,
      sampleRate: sr,
      title: 'Unity ADM Parity',
      bpm: 120,
      ditherShape: 'none',
    });
    const unityParsed = parseMultichannelAdm(unityBytes);
    expect(unityParsed.numCh).toBe(3);
    const bedDb = toDb(rms(unityParsed.chData[0], 1024, frames - 1024));
    const objDb = toDb(rms(unityParsed.chData[2], 1024, frames - 1024));
    expect(bedDb).toBeCloseTo(-9.03, 1);
    expect(objDb).toBeCloseTo(-9.03, 1);
    expect(Math.abs(bedDb - objDb)).toBeLessThan(0.05);

    // Canonical ITU-R BS.2076 Stereo Bed AP_00010002 with M+030 / M-030 speakerLabels (zero AP_00010001!)
    expect(unityParsed.axml).toContain('audioPackFormatID="AP_00010002"');
    expect(unityParsed.axml).toContain('audioPackFormatName="RoomCentricStereo"');
    expect(unityParsed.axml).toContain('<speakerLabel>M+030</speakerLabel>');
    expect(unityParsed.axml).toContain('<speakerLabel>M-030</speakerLabel>');
    expect(unityParsed.axml).not.toContain('AP_00010001');
    expect(unityParsed.chnaPacks[0]).toBe('AP_00010002');
    expect(unityParsed.chnaPacks[1]).toBe('AP_00010002');

    // Case 2: Half volume=0.5 3D object -> PCM has -6.02 dB baked once AND XML omits double-applied <gain>
    const halfTracks = [
      unityTracks[0],
      makeTrack('obj-half', 'Half Gain 3D', {
        volume: 0.5,
        spatial: { ...unityTracks[1].spatial! },
        clips: [{ id: 'c-obj-h', name: 'Obj Half', url: objUrl, startTime: 0, offset: 0, duration }],
      }),
    ];
    useDawStore.setState({ tracks: halfTracks });
    const halfBytes = await renderAdmBwfOffThread({
      tracks: halfTracks,
      targetIds: ['bed', 'obj-half'],
      startSec: 0,
      endSec: duration,
      sampleRate: sr,
      title: 'Half Gain ADM',
      bpm: 120,
      ditherShape: 'none',
    });
    const halfParsed = parseMultichannelAdm(halfBytes);
    const halfObjDb = toDb(rms(halfParsed.chData[2], 1024, frames - 1024));
    expect(halfObjDb).toBeCloseTo(-15.05, 1);
    expect(halfParsed.axml).not.toContain('<gain gainUnit="linear">0.5');
  });

  it('P1-UX-01 & P2-UX-01: suppresses sculptor ERB 0..31 readout chips while preserving scalar plugin readouts, and resolves /workspace cleanly', async () => {
    // 1. P2-UX-01: /workspace resolves to workspace ('profile') view and is reserved from Market @creator slugs
    expect(parseRoute('/workspace')).toBe('profile');
    expect(parseRoute('/profile')).toBe('profile');
    expect(marketCreator('/workspace')).toBeNull();
    expect(marketCreator('/profile')).toBeNull();
    expect(marketCreator('/alice')).toBe('alice');

    // 2. P1-UX-01: Balance (space.rawchunks.sculptor) renders 0 ERB 0..31 readout chips; Tuner still renders its 4 scalar readouts
    const shelfJson = JSON.parse(fs.readFileSync(path.join(DSP_DIST, 'shelf.json'), 'utf8')) as {
      plugins: Array<{ id: string; name: string; uiKind?: string; params: Array<{ id: number; name: string; readonly?: boolean; min: number; max: number; default: number }> }>;
    };
    const sculptorManifest = shelfJson.plugins.find((p) => p.id === SCULPTOR_PLUGIN_ID);
    const tunerManifest = shelfJson.plugins.find((p) => p.id === 'space.rawchunks.tuner');
    expect(sculptorManifest).toBeDefined();
    expect(tunerManifest).toBeDefined();

    const masterTrack = makeTrack('master', 'Master');
    const sculptorDev = {
      id: 'dev-bal-1',
      kind: 'wclap' as const,
      name: 'Balance',
      pluginId: SCULPTOR_PLUGIN_ID,
      enabled: true,
      params: { '0': 0.45 },
    };
    const tunerDev = {
      id: 'dev-tun-1',
      kind: 'wclap' as const,
      name: 'Tuner',
      pluginId: 'space.rawchunks.tuner',
      enabled: true,
      params: {},
    };
    vi.spyOn(wclapHost, 'getInstance').mockImplementation((id: string) => {
      if (id === 'dev-bal-1') {
        return { manifest: sculptorManifest, params: new Map([['0', 0.45]]) } as unknown as ReturnType<typeof wclapHost.getInstance>;
      }
      if (id === 'dev-tun-1') {
        return { manifest: tunerManifest, params: new Map() } as unknown as ReturnType<typeof wclapHost.getInstance>;
      }
      return undefined;
    });
    vi.spyOn(wclapHost, 'mountUiCanvas').mockImplementation(() => () => {});

    const balView = render(
      React.createElement(DeviceEditor, {
        track: masterTrack,
        device: sculptorDev,
        onUpdateParams: () => {},
        onUpdateDevice: () => {},
      }),
    );
    await waitFor(() => expect(balView.container.textContent).toContain('DEPTH'));
    expect(balView.container.querySelectorAll('.wb-plugin-readout-row')).toHaveLength(0);
    expect(balView.container.textContent).not.toContain('ERB 0');
    cleanup();

    const tunView = render(
      React.createElement(DeviceEditor, {
        track: masterTrack,
        device: tunerDev,
        onUpdateParams: () => {},
        onUpdateDevice: () => {},
      }),
    );
    await waitFor(() =>
      expect(tunView.container.querySelectorAll('.wb-plugin-readout').length).toBeGreaterThanOrEqual(4),
    );
    expect(tunView.container.querySelectorAll('.wb-plugin-readout-row')).toHaveLength(1);
    cleanup();
  });
});
