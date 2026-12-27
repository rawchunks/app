/**
 * Atomic Slice 1.1 Regression Suite (`tests/daw/core.test.tsx`)
 * Covers all 9 confirmed P0/P1 live-playback, mixing & reload data-loss fixes:
 * APP-01, APP-02, APP-03, APP-04, APP-05, APP-11a, APP-06, APP-07, APP-09, APP-10a.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encodeDeviceParams } from '@rawchunks/dsp';
import { LaneStage } from '@/components/daw/board/lane';
import { StageWave, buildAutoWarpMarkers, renderWarpedClipCache } from '@/components/daw/clip/clip';
import {
  applyStagedOpsToStore,
  buildAuditStateOverride,
  renderAuditPreviewWavBase64,
  restorePreviewAudioSnapshot,
  type PreviewSnapshot,
  type StagedOp,
} from '@/components/daw/deck/assistant';
import {
  applyLinearGainToChannels,
  buildAdmBwfLoudnessConfig,
  buildIamfLoudnessConfig,
  getDeliveryPassAvailability,
  isDisclosureVerified,
  renderIamfSpatialStems,
  renderNormalizedBatchStems,
  resolveDeliveryPassTargetIds,
  resolveExportTargetIds,
} from '@/components/daw/editor/export';
import { applyVocalBlobsTake } from '@/components/daw/toolbox/blobs';
import { EQ_BAND_TYPES, buildEqTypePatch } from '@/components/daw/toolbox/devices';
import { FullMasterSheet, readBandsFromEqParams } from '@/components/daw/toolbox/master';
import { Mixer } from '@/components/daw/toolbox/mixer';
import { decodeAudioBuffer } from '@/lib/audio/decode';
import { setCachedDecodedAudioBuffer } from '@/lib/audio/fetch';
import { defaultBounceBranchRenderer } from '@/lib/daw/doc/diff';
import { createDawDoc } from '@/lib/daw/doc';
import {
  LORO_CHUNK_HEADER_BYTES,
  LoroChunkAssembler,
  MAX_LORO_FRAME_BYTES,
  MOQ_FLAG_CHUNKED,
  MOQ_FLAG_KEYFRAME,
  RoomSync,
  WS_FRAME_LORO_CHUNK,
  WS_LORO_CHUNK_SLICE_BYTES,
  WsLoroChunkAssembler,
  decodeMoqFrame,
  decodeWsLoroChunkFrame,
  encodeChunkedMoqLoroFrames,
  encodeMoqFrame,
} from '@/lib/daw/doc/sync';
import { dawEngine, Engine } from '@/lib/daw/engine';
import { CLAP_PARAM_IS_MODULATABLE, ClapOfflineInstance } from '@/lib/daw/engine/render';
import { ClapWorkerInstance } from '@/lib/daw/worker/bounce';
import type { SessionState } from '@/lib/daw/engine/context';
import { resolveAudibleTracks } from '@/lib/daw/engine/graph';
import { DspHost, dspHost } from '@/lib/daw/host';
import { buildIamfExportScene, renderAdmBwfOffThread } from '@/lib/daw/interchange';
import { MidiHost } from '@/lib/daw/midi';
import * as waveRender from '@/lib/daw/render/wave';
import {
  dawDoc,
  hydrateStoreFromLoro,
  roomSync,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import {
  DEFAULT_FX,
  SYNTH_PLUGIN_ID,
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultDevice,
  createDefaultSpatial,
  type DAWTrack,
  type PitchBlob,
} from '@/lib/daw/types';
import { WclapHost, wclapHost, type PluginInstance, type PluginManifest } from '@/lib/daw/wclap';
import { opfsStore } from '@/lib/daw/worker/pool';

function makeSine(freqHz: number, sr: number, frames: number, amp = 0.25): Float32Array {
  const out = new Float32Array(frames);
  const w = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < frames; i++) {
    out[i] = Math.sin(w * i) * amp;
  }
  return out;
}

function makeFakeAudioBuffer(left: Float32Array, right: Float32Array, sampleRate = 48000): AudioBuffer {
  return {
    sampleRate,
    length: left.length,
    duration: left.length / sampleRate,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
    copyFromChannel: (dest: Float32Array, ch: number, start = 0) => {
      dest.set((ch === 0 ? left : right).subarray(start, start + dest.length));
    },
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeTrack(id: string, name: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  const volume = overrides.volume ?? 1;
  const pan = overrides.pan ?? 0;
  const muted = overrides.muted ?? false;
  const solo = overrides.solo ?? false;
  return {
    id,
    name,
    type: overrides.type ?? 'sample',
    color: overrides.color ?? 'var(--primary)',
    volume,
    pan,
    muted,
    solo,
    mixer: overrides.mixer ?? { volume, pan, muted, solo },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: createDefaultBus(),
    spatial: createDefaultSpatial(),
    clips: [],
    mounted: true,
    ...overrides,
  };
}

function makeManifest(id: string, name = id): PluginManifest {
  return {
    id,
    name,
    vendor: 'Rawchunks',
    version: '1.0.0',
    format: 'wclap',
    category: 'fx',
    params: [{ id: 0, key: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5 }],
  };
}

function makeInstance(
  instanceId: string,
  trackId: string,
  pluginId: string,
): PluginInstance {
  return {
    instanceId,
    trackId,
    slotId: instanceId,
    manifest: makeManifest(pluginId),
    params: new Map<string, number>([['mix', 0.5]]),
    capabilities: {
      params: true,
      state: true,
      latency: false,
      tail: false,
      audioPorts: true,
      notePorts: pluginId === SYNTH_PLUGIN_ID,
      gui: false,
      isInstrument: pluginId === SYNTH_PLUGIN_ID,
    },
    notePorts: {
      inputs: pluginId === SYNTH_PLUGIN_ID ? [{ id: 0, name: 'In', supportedDialects: 1, preferredDialect: 1 }] : [],
      outputs: [],
    },
  };
}

function measureRms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / Math.max(1, buf.length));
}

function installDiskWasmFetch(): () => void {
  const origFetch = globalThis.fetch;
  const dspDist = path.resolve(process.cwd(), 'node_modules/@rawchunks/dsp/dist');
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.includes('engine.wasm')) {
      const wasmPath = path.join(dspDist, 'engine.wasm');
      const bytes = fs.readFileSync(wasmPath);
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return { ok: true, status: 200, arrayBuffer: async () => ab } as unknown as Response;
    }
    return origFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

beforeEach(() => {
  useDawStore.getState().resetDaw();
  useDawStore.setState({ controlRoom: createDefaultControlRoomState() });
  dawDoc.reset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('APP-01 — WCLAP Hydrate Preserves Host-Managed Builtins & Dynamic Aux Buses 0..15', () => {
  it('never destroys __inst_synth_*__ or __spatial*__ builtins and hydrates/preserves dynamic auxBuses 0..15', async () => {
    const host = new WclapHost();
    const internal = host as unknown as {
      instances: Map<string, PluginInstance>;
      pendingInstantiations: Map<string, Promise<PluginInstance | null>>;
    };

    // Mount host-managed builtin synth + spatial + stale user device + dynamic Aux 3 & Aux 16 WCLAP devices
    internal.instances.set('__inst_synth_keys1__', makeInstance('__inst_synth_keys1__', 'keys1', SYNTH_PLUGIN_ID));
    internal.instances.set('__spatial_vox__', makeInstance('__spatial_vox__', 'vox', 'space.rawchunks.space'));
    internal.instances.set('__spatial__', makeInstance('__spatial__', 'master', 'space.rawchunks.space'));
    internal.instances.set('dev-stale', makeInstance('dev-stale', 'vox', 'space.rawchunks.amp'));
    internal.instances.set('dev-aux-a', makeInstance('dev-aux-a', '__aux_a__', 'space.rawchunks.amp'));
    internal.instances.set('dev-aux-2', makeInstance('dev-aux-2', 'aux-2', 'space.rawchunks.denoise'));
    internal.instances.set('dev-aux-15', makeInstance('dev-aux-15', 'aux-15', 'space.rawchunks.tuner'));

    const pendingBuiltin = new Promise<PluginInstance | null>(() => {});
    internal.pendingInstantiations.set('__inst_synth_pending__', pendingBuiltin);

    const destroySpy = vi.spyOn(host, 'destroy');
    const setParamSpy = vi.spyOn(host, 'setParam').mockImplementation(() => {});

    const auxReturns = createDefaultAuxReturns();
    auxReturns.a.devices = [
      {
        id: 'dev-aux-a',
        kind: 'wclap',
        name: 'Amp',
        enabled: true,
        pluginId: 'space.rawchunks.amp',
        params: { mix: 0.7 },
      },
    ];
    const aux2Track = makeTrack('aux-2', 'Aux 3', {
      type: 'aux',
      devices: [
        {
          id: 'dev-aux-2',
          kind: 'wclap',
          name: 'Denoise',
          enabled: true,
          pluginId: 'space.rawchunks.denoise',
          params: { mix: 0.4 },
        },
      ],
    });
    const auxBuses: Record<number, string> = { 2: 'aux-2', 15: 'aux-15' };

    // Pass tracks containing aux-2 (authoritative) while aux-15 is only registered in auxBuses
    await host.hydrateTracks([makeTrack('master', 'Master'), aux2Track], auxReturns, auxBuses);

    // Host-managed builtins + pending builtin MUST survive
    expect(host.getInstance('__inst_synth_keys1__')).toBeDefined();
    expect(host.getInstance('__spatial_vox__')).toBeDefined();
    expect(host.getInstance('__spatial__')).toBeDefined();
    expect(internal.pendingInstantiations.has('__inst_synth_pending__')).toBe(true);

    // Aux return A and dynamic Aux 3 & Aux 16 instances MUST survive and sync params
    expect(host.getInstance('dev-aux-a')).toBeDefined();
    expect(host.getInstance('dev-aux-2')).toBeDefined();
    expect(host.getInstance('dev-aux-15')).toBeDefined();
    expect(setParamSpy).toHaveBeenCalledWith('dev-aux-a', 'mix', 0.7);
    expect(setParamSpy).toHaveBeenCalledWith('dev-aux-2', 'mix', 0.4);

    // Truly removed user device IS cleaned up
    expect(destroySpy).toHaveBeenCalledWith('dev-stale');
    expect(host.getInstance('dev-stale')).toBeUndefined();
  });

  it('store/takes.ts restoreSession forwards auxReturns AND auxBuses to wclapHost.hydrateTracks', () => {
    const hydrateSpy = vi.spyOn(wclapHost, 'hydrateTracks').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'clearAutomation').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => {});

    const auxReturns = createDefaultAuxReturns();
    const auxBuses = { 2: 'aux-2' };
    useDawStore.setState({
      tracks: [makeTrack('master', 'Master')],
      auxReturns,
      auxBuses,
    });

    useDawStore.getState().restoreSession([
      {
        id: 'c1',
        song_id: 's1',
        user_address: '0x1',
        message: 'snap',
        created_at: new Date().toISOString(),
        timeline_snapshot: {
          bpm: 120,
          tracks: [makeTrack('master', 'Master')],
        },
      },
    ]);

    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    expect(hydrateSpy.mock.calls[0][1]).toEqual(auxReturns);
    expect(hydrateSpy.mock.calls[0][2]).toEqual(auxBuses);
  });
});

describe('APP-02 — Single-Path Live MIDI/MPE Routing (Zero WCLAP Double-Trigger)', () => {
  it('routes note_on, note_off, MPE expressions, sustain release, and flushActiveNotes exclusively via dspHost.pushNote', () => {
    const midi = new MidiHost();
    const pushSpy = vi.spyOn(dspHost, 'pushNote').mockImplementation(() => {});
    const onSpy = vi.spyOn(wclapHost, 'sendTrackNoteOn').mockReturnValue(1);
    const offSpy = vi.spyOn(wclapHost, 'sendTrackNoteOff').mockReturnValue(1);
    const exprSpy = vi.spyOn(wclapHost, 'sendTrackNoteExpression').mockReturnValue(1);

    midi.connectStore({
      getSelectedTrackId: () => 'wclap-keys',
      getTrackInstrumentKind: () => 'wclap',
    });
    midi.setMpeEnabled(true, 48);

    // Note On -> exactly 1 dspHost.pushNote (isOn=1), zero wclapHost duplicate
    midi.ingestMidi1Bytes(new Uint8Array([0x91, 60, 100]));
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenLastCalledWith(
      'wclap-keys',
      expect.objectContaining({ pitch: 60, isOn: 1, channel: 1 }),
    );

    // Pitch bend + CC74 slide + channel pressure + poly pressure
    midi.ingestMidi1Bytes(new Uint8Array([0xe1, 0x00, 0x60]));
    midi.ingestMidi1Bytes(new Uint8Array([0xb1, 74, 120]));
    midi.ingestMidi1Bytes(new Uint8Array([0xd1, 90]));
    midi.ingestMidi1Bytes(new Uint8Array([0xa1, 60, 80]));

    // Note Off -> clean release via dspHost.pushNote (isOn=0)
    midi.ingestMidi1Bytes(new Uint8Array([0x81, 60, 0]));
    expect(pushSpy).toHaveBeenLastCalledWith(
      'wclap-keys',
      expect.objectContaining({ pitch: 60, velocity: 0, isOn: 0, channel: 1 }),
    );

    // Flush active notes on track switch -> zero stuck notes, zero wclapHost duplicate
    midi.ingestMidi1Bytes(new Uint8Array([0x91, 64, 96]));
    midi.flushActiveNotes('wclap-keys');
    expect(pushSpy).toHaveBeenLastCalledWith(
      'wclap-keys',
      expect.objectContaining({ pitch: 64, velocity: 0, isOn: 0, channel: 1 }),
    );

    expect(onSpy).not.toHaveBeenCalled();
    expect(offSpy).not.toHaveBeenCalled();
    expect(exprSpy).not.toHaveBeenCalled();
    midi.dispose();
  });
});

describe('APP-03 — No Phantom space.rawchunks.synth on Sampler / Drums / Explicit WCLAP Instrument Tracks', () => {
  it('never mounts space.rawchunks.synth on tracks hosting sampler, drums, or explicit WCLAP instruments', async () => {
    const host = new DspHost();
    const mountedCalls: Array<{ pluginId: string; trackId: string; slotId: string }> = [];
    host.registerBuiltinPluginLoader(async (pluginId, trackId, slotId) => {
      mountedCalls.push({ pluginId, trackId, slotId });
    });

    // 1. Sampler track
    host.ensureInstrumentDevice('t-sampler', 'sampler');
    host.scheduleSynthNotes('t-sampler', [{ midi: 60, velocity: 0.9, durationSec: 0.5, wave: 'sawtooth' }]);
    await host.ensureSynthPlugin('t-sampler', 'sawtooth');
    expect(mountedCalls.filter((c) => c.trackId === 't-sampler')).toHaveLength(0);

    // 2. Drums track
    host.ensureInstrumentDevice('t-drums', 'drums');
    host.scheduleSynthNotes('t-drums', [{ midi: 36, velocity: 0.9, durationSec: 0.25 }]);
    await host.ensureSynthPlugin('t-drums', 'square');
    expect(mountedCalls.filter((c) => c.trackId === 't-drums')).toHaveLength(0);

    // 3. Explicit third-party WCLAP instrument track
    void host.attachExternalPlugin('t-ext-inst', 'dev-poly', {
      pluginId: 'com.thirdparty.polysynth',
      capabilities: {
        params: true,
        state: false,
        latency: false,
        tail: false,
        audioPorts: true,
        notePorts: true,
        gui: false,
        isInstrument: true,
      },
      notePorts: {
        inputs: [{ id: 0, name: 'MIDI In', supportedDialects: 1, preferredDialect: 1 }],
        outputs: [],
      },
    });
    host.scheduleSynthNotes('t-ext-inst', [{ midi: 64, velocity: 0.85, durationSec: 0.5 }]);
    await host.ensureSynthPlugin('t-ext-inst', 'triangle');
    expect(mountedCalls.filter((c) => c.trackId === 't-ext-inst')).toHaveLength(0);

    // 4. Plain track without instrument DOES mount flagship space.rawchunks.synth
    await host.ensureSynthPlugin('t-bare-keys', 'sawtooth');
    expect(mountedCalls.filter((c) => c.trackId === 't-bare-keys' && c.pluginId === SYNTH_PLUGIN_ID)).toHaveLength(1);
  });
});

describe('APP-04 — Stage-2 Mix Copilot Audit Renders Staged "B" stateOverride & Includes Active Instruments/Aux', () => {
  it('builds immutable B stateOverride with proposed edits, includes synth/drum/pattern/aux tracks, and excludes master when separated stems exist', async () => {
    const masterTrack = makeTrack('master', 'Master', {
      type: 'stem',
      clips: [{ id: 'c-mst', name: 'Master', url: 'blob:m', startTime: 0, offset: 0, duration: 8 }],
    });
    const vocalStem = makeTrack('stem-vox', 'Lead Vocals', {
      type: 'stem',
      stemType: 'vocals',
      volume: 1.0,
      clips: [{ id: 'c-vox', name: 'Vocals', url: 'blob:v', startTime: 0, offset: 0, duration: 8 }],
    });
    const synthTrack = makeTrack('keys-1', 'Keys', {
      type: 'pianoroll',
      clips: [],
      pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.85 }],
    });
    const drumTrack = makeTrack('drums-1', 'Drums', { type: 'sequencer', clips: [] });
    const patternTrack = makeTrack('code-1', 'Pattern', {
      type: 'strudel',
      clips: [],
      strudelCode: 'note("c4 e4")',
    });
    const auxTrack = makeTrack('aux-2', 'Aux 3', { type: 'aux', clips: [] });

    useDawStore.setState({
      tracks: [masterTrack, vocalStem, synthTrack, drumTrack, patternTrack, auxTrack],
      duration: 8,
      bpm: 120,
      auxReturns: createDefaultAuxReturns(),
      auxBuses: { 2: 'aux-2' },
    });

    const ops: StagedOp[] = [
      { op: 'set_mixer', trackId: 'stem-vox', label: 'Vox +2dB', volumeDb: 2 },
      { op: 'set_tempo_map', label: 'Tempo 128', points: [{ timeSec: 0, bpm: 128, curve: 'step' }] },
      { op: 'set_vca', label: 'VCA 1', vcaId: 'vca1', gainDb: -1.4, memberTrackIds: ['stem-vox'] },
      { op: 'set_aux_bus', trackId: 'stem-vox', label: 'Send A', auxId: 'a', sendLevel: 0.4, returnGainDb: -3 },
      { op: 'set_control_room', label: 'Mono Check', monoCheck: true, dimEnabled: true },
    ];

    const stateOverride = buildAuditStateOverride(useDawStore.getState(), ops);
    expect(stateOverride.bpm).toBe(128);
    expect(stateOverride.monoMaster).toBe(false);
    expect(stateOverride.dimSolo).toBe(false);
    expect(stateOverride.controlRoom?.checkMode).toBe('mono');
    expect(stateOverride.controlRoom?.dim).toBe(true);
    expect(stateOverride.auxReturns?.a.gainDb).toBe(-3);
    expect(stateOverride.vcaGroups?.find((v) => v.index === 0)?.gain).toBeCloseTo(Math.pow(10, -1.4 / 20), 2);
    const stagedVox = stateOverride.tracks.find((t) => t.id === 'stem-vox');
    expect(stagedVox?.volume).toBeGreaterThan(1.2);
    expect(stagedVox?.bus?.vcaIndex).toBe(0);
    expect(stagedVox?.bus?.sendA).toBeCloseTo(0.4, 3);

    // Live store ("A") MUST remain untouched
    expect(useDawStore.getState().bpm).toBe(120);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-vox')?.volume).toBe(1.0);

    // Verify renderAuditPreviewWavBase64 passes { stateOverride }, includes instruments/aux, and excludes master
    const fakeWav = new Uint8Array(64);
    const renderSpy = vi.spyOn(dawEngine, 'render').mockResolvedValue(new Blob([fakeWav], { type: 'audio/wav' }));
    const b64 = await renderAuditPreviewWavBase64({ startSec: 0, endSec: 2 }, ops);
    expect(typeof b64).toBe('string');
    expect(renderSpy).toHaveBeenCalledTimes(1);

    const [renderedIds, , , , opts] = renderSpy.mock.calls[0];
    expect(renderedIds).not.toContain('master');
    expect(renderedIds).toContain('stem-vox');
    expect(renderedIds).toContain('keys-1');
    expect(renderedIds).toContain('drums-1');
    expect(renderedIds).toContain('code-1');
    expect(renderedIds).toContain('aux-2');
    expect(opts?.stateOverride?.bpm).toBe(128);
    expect(opts?.stateOverride?.tracks.find((t) => t.id === 'stem-vox')?.volume).toBeGreaterThan(1.2);
  });
});

describe('APP-05 & APP-11a — Spatial Bed Partitioning, ADM BWF Preset Loudness & Fail-Closed Disclosure', () => {
  it('excludes master from spatial bedTrackIds when separated stems/objects exist (zero +6 dB double-count)', async () => {
    const sr = 48000;
    const tone = makeSine(440, sr, sr * 0.1, 0.25);
    const master = makeTrack('master', 'Master', {
      type: 'stem',
      clips: [{ id: 'cm', name: 'Master', url: 'blob:m', startTime: 0, offset: 0, duration: 0.1 }],
    });
    const voxObj = makeTrack('vox', 'Vocals', {
      type: 'stem',
      stemType: 'vocals',
      spatial: { ...createDefaultSpatial(), enabled: true, mode: 'object', azimuth: 30 },
      clips: [{ id: 'cv', name: 'Vocals', url: 'blob:v', startTime: 0, offset: 0, duration: 0.1 }],
    });
    const drumsBed = makeTrack('drums', 'Drums', {
      type: 'stem',
      stemType: 'drums',
      clips: [{ id: 'cd', name: 'Drums', url: 'blob:d', startTime: 0, offset: 0, duration: 0.1 }],
    });

    expect(resolveExportTargetIds([master, voxObj, drumsBed], 'mix')).toEqual(['vox', 'drums']);

    const renderedBatches: string[][] = [];
    await renderIamfSpatialStems(
      [master, voxObj, drumsBed],
      0,
      0.1,
      async (ids) => {
        renderedBatches.push(ids);
        return { channels: [tone, tone], sampleRate: sr };
      },
      async () => new Uint8Array(64),
      sr,
    );
    expect(renderedBatches[0]).toEqual(['drums']);
    expect(renderedBatches[0]).not.toContain('master');
    expect(renderedBatches[1]).toEqual(['vox']);

    // When ALL separated stems are spatial objects, bed must be silent stereo (NEVER fall back to ['master'])
    const allObjBatches: string[][] = [];
    const stems = await renderIamfSpatialStems(
      [master, voxObj],
      0,
      0.1,
      async (ids) => {
        allObjBatches.push(ids);
        return { channels: [tone, tone], sampleRate: sr };
      },
      async (ch) => new Uint8Array(ch[0].length > 0 ? 64 : 0),
      sr,
    );
    expect(allObjBatches).toEqual([['vox']]);
    expect(stems.bed.wavBytes.byteLength).toBe(64);
  });

  it('binds ADM BWF target loudness & ceiling to selected user preset instead of hardcoded -14 LUFS', async () => {
    expect(buildAdmBwfLoudnessConfig('none', null, -1.0)).toEqual({ normMode: 'none' });
    expect(buildAdmBwfLoudnessConfig('lufs9', -9, -0.3)).toEqual({
      normMode: 'lufs14',
      targetLufs: -9,
      ceilingDbTp: -0.3,
    });

    const sr = 48000;
    const frames = sr * 0.5;
    const tone = makeSine(440, sr, frames, 0.12);
    const bedTrack = makeTrack('bed', 'Bed', {
      clips: [{ id: 'cb', name: 'Bed', url: 'blob:adm-preset', startTime: 0, offset: 0, duration: 0.5 }],
    });

    const restoreFetch = installDiskWasmFetch();
    try {
      const bytesLufs14 = await renderAdmBwfOffThread({
        tracks: [bedTrack],
        targetIds: ['bed'],
        startSec: 0,
        endSec: 0.5,
        sampleRate: sr,
        ditherShape: 'none',
        normMode: 'lufs14',
        targetLufs: -14,
        ceilingDbTp: -1.0,
        renderTrackPcm: async () => ({ channels: [new Float32Array(tone), new Float32Array(tone)], sampleRate: sr }),
      });
      const bytesLufs9 = await renderAdmBwfOffThread({
        tracks: [bedTrack],
        targetIds: ['bed'],
        startSec: 0,
        endSec: 0.5,
        sampleRate: sr,
        ditherShape: 'none',
        normMode: 'lufs14',
        targetLufs: -9,
        ceilingDbTp: -0.3,
        renderTrackPcm: async () => ({ channels: [new Float32Array(tone), new Float32Array(tone)], sampleRate: sr }),
      });

      // PCM payloads must differ because -9 LUFS preset applies ~5 dB hotter gain than -14 LUFS
      let diffBytes = 0;
      for (let i = 0; i < Math.min(bytesLufs14.length, bytesLufs9.length); i++) {
        if (bytesLufs14[i] !== bytesLufs9[i]) diffBytes += 1;
      }
      expect(diffBytes).toBeGreaterThan(1000);
    } finally {
      restoreFetch();
    }
  });

  it('APP-11a: isDisclosureVerified fails closed on unsigned merkleRoot and requires verified === true && c2paManifestId', () => {
    const baseDisclosure = {
      schema: 'release-disclosure',
      ernVersion: '4.3',
      c2paSpecVersion: '2.1',
      generatedAt: new Date().toISOString(),
      songId: 's1',
      title: 'Test',
      creator: '0x1',
      branch: { id: 'main', name: 'main' },
      snapshot: { id: 'snap-1', merkleRoot: 'a'.repeat(64), provenance: 'human', createdAt: new Date().toISOString() },
      classification: 'human' as const,
      c2paDigitalSourceType: 'human',
      aiDisclosure: {
        containsAi: false,
        vocals: 'human',
        instrumentation: 'human',
        composition: 'human',
        postProduction: 'human',
      },
      ingredients: [{ id: 'i1', title: 'Vox', role: 'vocals', kind: 'stem', origin: 'human' as const, digitalSourceType: 'human' }],
    };

    expect(isDisclosureVerified(null)).toBe(false);
    expect(isDisclosureVerified(baseDisclosure)).toBe(false);
    expect(isDisclosureVerified({ ...baseDisclosure, verified: true, signed: true })).toBe(false);
    expect(isDisclosureVerified({ ...baseDisclosure, verified: false, c2paManifestId: 'urn:uuid:123' })).toBe(false);
    expect(isDisclosureVerified({ ...baseDisclosure, verified: true, c2paManifestId: '' })).toBe(false);
    expect(isDisclosureVerified({ ...baseDisclosure, verified: true, c2paManifestId: 'urn:uuid:signed-1' })).toBe(true);
  });
});

describe('APP-06 — Live-Room Loro Undo/Redo Never Falls Through to Zustand Snapshots or Clobbers Remote Peers', () => {
  it('returns false when connected and !canLoroStep, and never overwrites remote peer edits on undo/redo', () => {
    vi.spyOn(roomSync, 'getStatus').mockReturnValue('connected');
    vi.spyOn(roomSync, 'getRole').mockReturnValue('editor');

    const masterA = makeTrack('master', 'Master', { volume: 1.0 });
    const remoteTrack = makeTrack('remote-vox', 'Remote Vox', { volume: 0.75 });

    // Seed baseline state into dawDoc without recording local undo
    useDawStore.setState({ songId: 'room-1', bpm: 120, tracks: [masterA], past: [], future: [] });
    syncStoreToLoro('sync:init', false);
    dawDoc.clearUndoHistory();

    // Put a stale Zustand snapshot in `past` (before remote peer arrived), while dawDoc.canUndo() is FALSE
    useDawStore.setState({
      tracks: [masterA, remoteTrack],
      past: [
        {
          tracks: [masterA],
          localTakes: [],
          bpm: 120,
          originals: [],
          selection: null,
          duration: 60,
          sectionEdits: [],
        },
      ],
    });
    expect(dawDoc.canUndo()).toBe(false);

    // Must return false and NOT fall through to Zustand snapshot (remoteTrack MUST remain intact!)
    const steppedEmpty = useDawStore.getState().undo();
    expect(steppedEmpty).toBe(false);
    expect(useDawStore.getState().tracks.some((t) => t.id === 'remote-vox')).toBe(true);

    // Now simulate real Loro collaboration: peer B adds remoteTrack, local peer edits master volume
    const peerB = createDawDoc('peer-b');
    peerB.importLoroBytes(dawDoc.exportLoroSnapshot());

    // Local peer changes master volume to 0.5 with recordUndo=true
    useDawStore.setState({
      tracks: [{ ...masterA, volume: 0.5, mixer: { volume: 0.5, pan: 0, muted: false, solo: false } }],
    });
    syncStoreToLoro('local:edit', true);

    // Remote peer B concurrently adds `remote-vox`
    peerB.syncFromProjectState(
      {
        songId: 'room-1',
        bpm: 120,
        tracks: [masterA, remoteTrack],
      },
      { recordUndo: false, origin: 'sync:remote' },
    );
    dawDoc.importLoroBytes(peerB.exportLoroUpdates());
    hydrateStoreFromLoro(dawDoc, { recordHistory: false });
    peerB.dispose();

    expect(dawDoc.canUndo()).toBe(true);
    const syncSpy = vi.spyOn(dawDoc, 'syncFromProjectState');

    // Local undo MUST step Loro exclusively, reverting local edit while preserving remote-vox, with ZERO syncStoreToLoro!
    expect(useDawStore.getState().undo()).toBe(true);
    expect(syncSpy).not.toHaveBeenCalled();
    expect(useDawStore.getState().tracks.some((t) => t.id === 'remote-vox')).toBe(true);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(1.0, 3);

    // Local redo MUST also step Loro exclusively with ZERO syncStoreToLoro!
    expect(useDawStore.getState().redo()).toBe(true);
    expect(syncSpy).not.toHaveBeenCalled();
    expect(useDawStore.getState().tracks.some((t) => t.id === 'remote-vox')).toBe(true);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.5, 3);
  });
});

describe('APP-07 — Master Dynamic EQ Canonical Keys & Tilt EQ Band Type Preservation', () => {
  it('reads/writes b{n}DynRange and b{n}DynThreshold on Master EQ and preserves tilt bands in Track EQ', () => {
    // 1. Master EQ read path uses canonical keys and ignores dead b{n}Dyn/b{n}DynThr
    const parsed = readBandsFromEqParams({
      b3DynRange: -6.5,
      b3DynThreshold: -24,
      b4Dyn: -9,
      b4DynThr: -30,
    });
    expect(parsed[2].dynamic).toBe(-6.5);
    expect(parsed[2].dynThreshold).toBe(-24);
    expect(parsed[3].dynamic).toBeUndefined();
    expect(parsed[3].dynThreshold).toBeUndefined();

    // 2. Master EQ UI write path writes canonical keys accepted by encodeDeviceParams('eq', ...)
    const masterEq = createDefaultDevice('eq');
    useDawStore.setState({
      tracks: [makeTrack('master', 'Master', { devices: [masterEq] })],
    });
    render(React.createElement(FullMasterSheet, { isOpen: true, onClose: () => {} }));
    const thrSlider = screen.getByLabelText('Band 5 dynamic threshold');
    const rngSlider = screen.getByLabelText('Band 5 dynamic range');
    fireEvent.change(thrSlider, { target: { value: '-26' } });
    fireEvent.change(rngSlider, { target: { value: '-5.5' } });

    const updatedEq = useDawStore
      .getState()
      .tracks.find((t) => t.id === 'master')
      ?.devices?.find((d) => d.kind === 'eq');
    expect(updatedEq?.params.b5DynThreshold).toBe(-26);
    expect(updatedEq?.params.b5DynRange).toBe(-5.5);
    expect(updatedEq?.params.b5Dyn).toBeUndefined();
    expect(updatedEq?.params.b5DynThr).toBeUndefined();

    // Confirm Rust @rawchunks/dsp encoder actually maps both params!
    const encoded = encodeDeviceParams('eq', updatedEq!.params);
    const band5Base = 10 + 4 * 10;
    expect(encoded[band5Base + 6]).toBe(-5.5);
    expect(encoded[band5Base + 7]).toBe(-26);

    // 3. Track EQ supports & preserves 'tilt' bands
    expect(EQ_BAND_TYPES.some((t) => t.id === 'tilt' && t.label === 'Tilt')).toBe(true);
    const typePatch = buildEqTypePatch({ b1Type: 'tilt', b8Type: 'tilt' });
    expect(typePatch.b1Type).toBe('tilt');
    expect(typePatch.b8Type).toBe('tilt');
  });
});

describe('APP-09 — Real Group Buses, Dynamic Aux 7–16 Pagination, Single-Pass Warp & Single-Shift Vocal Blobs', () => {
  it('materializes real persisted kind:bus tracks on GRP 1-4 assignment and accesses Aux 7-16 in Mixer without truncation', () => {
    const vox = makeTrack('vox', 'Vocals', {
      bus: {
        ...createDefaultBus(),
        sends: [
          { auxIdx: 2, gain: 0.2, tap: 'post-fader' },
          { auxIdx: 3, gain: 0.3, tap: 'post-fader' },
          { auxIdx: 4, gain: 0.4, tap: 'post-fader' },
          { auxIdx: 5, gain: 0.5, tap: 'post-fader' },
          { auxIdx: 6, gain: 0.6, tap: 'post-fader' },
          { auxIdx: 7, gain: 0.7, tap: 'post-fader' },
          { auxIdx: 15, gain: 0.9, tap: 'post-fader' },
        ],
      },
    });
    useDawStore.setState({
      songId: 'song-grp',
      tracks: [makeTrack('master', 'Master'), vox],
      selectedTrackId: 'vox',
      mixerRoutingOpen: true,
    });

    // Assign vox -> group2 -> MUST materialize real persisted bus track with numeric engine ID
    useDawStore.getState().updateTrackBus('vox', { outBus: 'group2' });
    const grp2 = useDawStore.getState().tracks.find((t) => t.id === 'group2');
    expect(grp2).toBeDefined();
    expect(grp2?.kind).toBe('bus');
    expect(grp2?.type).toBe('bus');
    expect(dspHost.getNumericTrackId('group2')).toBeGreaterThan(0);

    // Persists cleanly through WIP snapshot round-trip
    const wip = useDawStore.getState().buildWipSnapshot();
    useDawStore.getState().initProject('song-grp', 'Group Persist', 30, 'blob:m');
    useDawStore.getState().hydrateWipSnapshot(wip);
    const reloadedGrp2 = useDawStore.getState().tracks.find((t) => t.id === 'group2');
    expect(reloadedGrp2?.kind).toBe('bus');
    expect(reloadedGrp2?.type).toBe('bus');

    // Render Mixer with Routing open -> verify real GRP 2 bus fader/mute/solo/FX AND Aux 7 & Aux 16 pagination!
    useDawStore.setState({
      tracks: [makeTrack('master', 'Master'), vox, reloadedGrp2!],
      selectedTrackId: 'vox',
      mixerRoutingOpen: true,
    });
    const onOpenFx = vi.fn();
    render(React.createElement(Mixer, { onOpenTrackFx: onOpenFx }));

    expect(screen.getByLabelText('GRP 2 fader')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Mute GRP 2'));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'group2')?.muted).toBe(true);
    fireEvent.click(screen.getByLabelText('Open GRP 2 FX chain'));
    expect(onOpenFx).toHaveBeenCalledWith('group2');

    // Bank 1 shows Aux 3..6; clicking Next aux bank reveals Aux 7, Aux 8, and Aux 16!
    expect(screen.getByLabelText('Vocals Aux 3')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Next aux bank'));
    expect(screen.getByLabelText('Vocals Aux 7')).toBeTruthy();
    expect(screen.getByLabelText('Vocals Aux 8')).toBeTruthy();
    expect(screen.getByLabelText('Vocals Aux 16')).toBeTruthy();
  });

  it('applies single-pass non-destructive warping without calling setPlacementAnchors or mutating original clip audio', async () => {
    const sr = 48000;
    const dur = 0.5;
    const ramp = new Float32Array(Math.round(sr * dur));
    for (let i = 0; i < ramp.length; i++) ramp[i] = i / ramp.length;
    const origUrl = 'blob:immutable-original-clip';
    const origBuf = makeFakeAudioBuffer(ramp, ramp, sr);
    setCachedDecodedAudioBuffer(origUrl, origBuf);

    const clip = {
      id: 'c-warp',
      name: 'Guitar',
      url: origUrl,
      startTime: 0,
      offset: 0,
      duration: 4,
      buffer: origBuf,
      warpMarkers: [{ id: 'w1', sourceSec: 2, timelineSec: 2 }],
    };
    const track = makeTrack('t-warp', 'Guitar', { clips: [clip] });
    useDawStore.setState({ tracks: [makeTrack('master', 'Master'), track], duration: 8 });

    const warpSpy = vi.spyOn(dspHost, 'setClipWarpMarkers').mockImplementation(() => {});
    const anchorSpy = vi.spyOn(dawEngine, 'setPlacementAnchors').mockImplementation(() => {});

    const { container } = render(
      React.createElement(StageWave, {
        trackId: 't-warp',
        clips: [clip],
        totalDuration: 8,
        viewStart: 0,
        viewEnd: 8,
        color: 'var(--primary)',
        stageTool: 'warp',
        interactive: true,
      }),
    );

    const canvas = container.querySelector('canvas.c1-stage-wave-canvas')!;
    expect(canvas).toBeTruthy();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 100,
      width: 800,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Double-click to add a new warp pin at x=300 (t=3s) -> must call setClipWarpMarkers ONLY, NEVER setPlacementAnchors!
    fireEvent.doubleClick(canvas, { clientX: 300, clientY: 50 });
    expect(warpSpy).toHaveBeenCalled();
    expect(anchorSpy).not.toHaveBeenCalled();

    // Pointer down/move/up on warp pin at x=200 (t=2s) -> must NEVER overwrite original clip URL or call setPlacementAnchors!
    fireEvent.pointerDown(canvas, { button: 0, clientX: 200, clientY: 50, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 240, clientY: 50, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 240, clientY: 50, pointerId: 1 });

    expect(anchorSpy).not.toHaveBeenCalled();
    const afterClip = useDawStore.getState().tracks.find((t) => t.id === 't-warp')?.clips[0];
    expect(afterClip?.url).toBe(origUrl);
    expect(afterClip?.anchors).toBeUndefined();
  });

  it('blobs Apply resynthesizes into a new immutable OPFS take, updates peaks, and disables live blobMode (zero double-shift)', async () => {
    const sr = 48000;
    const frames = Math.round(sr * 0.25);
    const dryTone = makeSine(261.63, sr, frames, 0.4);
    const shiftedTone = makeSine(392.0, sr, frames, 0.4);
    const dryBuf = makeFakeAudioBuffer(dryTone, dryTone, sr);
    const origClip = {
      id: 'c-vox-orig',
      name: 'Lead Vox',
      url: 'blob:vox-original',
      opfsKey: 'orig:vox',
      startTime: 0,
      offset: 0,
      duration: 0.25,
      buffer: dryBuf,
    };
    const pitchDev = {
      ...createDefaultDevice('pitch'),
      id: 'dev-pitch-1',
      params: { ...createDefaultDevice('pitch').params, blobMode: 1 },
    };
    const voxTrack = makeTrack('vox', 'Lead Vocals', {
      clips: [origClip],
      devices: [pitchDev],
    });
    useDawStore.setState({
      tracks: [makeTrack('master', 'Master'), voxTrack],
      duration: 0.25,
    });

    const renderPcmSpy = vi.spyOn(dawEngine, 'renderPcm').mockResolvedValue({
      channels: [shiftedTone, shiftedTone],
      sampleRate: sr,
    });
    const applyBufSpy = vi.spyOn(dawEngine, 'applyAudioBufferToClip').mockResolvedValue({
      url: 'blob:vox-tuned-new',
      duration: 0.25,
      wavBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
    });
    const opfsPutSpy = vi.spyOn(opfsStore, 'put').mockResolvedValue(undefined);
    const clearPeaksSpy = vi.spyOn(waveRender, 'clearWavePyramids').mockImplementation(() => {});
    const setBlobsSpy = vi.spyOn(dawEngine, 'setPitchBlobs').mockResolvedValue(true);

    const blobs: PitchBlob[] = [
      {
        id: 1,
        startSec: 0,
        endSec: 0.25,
        origMidi: 60,
        targetMidi: 67,
        driftAmt: 0.2,
        vibScale: 1,
        formantSt: 0,
        gainDb: 0,
        timeShiftS: 0,
        unpitched: false,
      },
    ];

    const res = await applyVocalBlobsTake('vox', origClip, blobs, 'dev-pitch-1');

    // New immutable clip ID + new OPFS key (original clip's opfsKey 'orig:vox' NEVER overwritten!)
    expect(res.clipId).not.toBe('c-vox-orig');
    expect(res.opfsKey).toBe(`blobs:vox:${res.clipId}`);
    expect(res.opfsKey).not.toBe('orig:vox');
    expect(opfsPutSpy).toHaveBeenCalledWith(res.opfsKey, expect.any(ArrayBuffer), 'audio/wav');
    expect(renderPcmSpy).toHaveBeenCalledTimes(1);
    expect(applyBufSpy).toHaveBeenCalledWith('vox', res.clipId, expect.anything(), 0);
    expect(clearPeaksSpy).toHaveBeenCalled();

    // Live blobMode MUST be disabled (0) and live pitchBlobs cleared so audio is NEVER double-shifted!
    const updatedTrack = useDawStore.getState().tracks.find((t) => t.id === 'vox')!;
    const updatedPitch = updatedTrack.devices?.find((d) => d.id === 'dev-pitch-1');
    expect(updatedPitch?.params.blobMode).toBe(0);
    expect(updatedTrack.clips[0].id).toBe(res.clipId);
    expect(updatedTrack.clips[0].opfsKey).toBe(res.opfsKey);
    expect(updatedTrack.clips[0].pitchBlobs).toBeUndefined();
    expect(setBlobsSpy).toHaveBeenCalledWith('vox', 'dev-pitch-1', []);
  });
});

describe('APP-10a — Freeze Persistence, Control Room Persistence & Extra Aux Solo dimSolo Parity', () => {
  it('persists frozen state across hard reload via WIP + Loro CRDT and unfreezes original clips & devices cleanly', async () => {
    const sr = 48000;
    const tone = makeSine(330, sr, sr * 0.25, 0.3);
    const origEq = createDefaultDevice('eq');
    const origClip = {
      id: 'c-lead',
      name: 'Lead',
      url: 'blob:lead-orig',
      startTime: 0,
      offset: 0,
      duration: 0.25,
    };
    const leadTrack = makeTrack('lead', 'Lead', {
      clips: [origClip],
      devices: [origEq],
    });
    useDawStore.setState({
      songId: 'song-freeze',
      tracks: [makeTrack('master', 'Master'), leadTrack],
      selectedTrackId: 'lead',
      duration: 1,
    });

    vi.spyOn(dawEngine, 'renderPcm').mockResolvedValue({ channels: [tone, tone], sampleRate: sr });
    vi.spyOn(dawEngine, 'applyAudioBufferToClip').mockResolvedValue({
      clipId: 'freeze-lead-1',
      url: 'blob:frozen-lead',
      duration: 1,
      wavBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
    });
    vi.spyOn(opfsStore, 'put').mockResolvedValue(undefined);
    const opfsDelSpy = vi.spyOn(opfsStore, 'delete').mockResolvedValue(undefined);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const loadClipSpy = vi.spyOn(dawEngine, 'loadClip').mockResolvedValue(undefined);

    const laneProps = {
      selectedTrackId: 'lead',
      totalDuration: 1,
      viewStart: 0,
      viewEnd: 1,
      playingTakeId: null,
      isPlaying: false,
      onAudition: () => {},
      onStopAudition: () => {},
    };

    const first = render(React.createElement(LaneStage, { ...laneProps, trackItem: leadTrack }));
    fireEvent.click(screen.getByLabelText('Freeze Lead'));

    await waitFor(() => {
      const frozenTrack = useDawStore.getState().tracks.find((t) => t.id === 'lead');
      expect(frozenTrack?.frozen).toBeDefined();
    });
    const frozenTrack = useDawStore.getState().tracks.find((t) => t.id === 'lead')!;
    expect(frozenTrack.devices?.[0].bypassed).toBe(true);
    expect(frozenTrack.frozen?.clips[0].id).toBe('c-lead');
    expect(frozenTrack.frozen?.devices[0].bypassed).toBeFalsy();
    first.unmount();

    // Simulate hard page reload via WIP + Loro CRDT snapshot!
    const wip = useDawStore.getState().buildWipSnapshot();
    syncStoreToLoro('local:freeze', true);
    const loroSnap = dawDoc.exportLoroSnapshot();

    // Round-trip 1: WIP reload
    useDawStore.getState().initProject('song-freeze', 'Freeze Test', 1, 'blob:m');
    useDawStore.getState().hydrateWipSnapshot(wip);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'lead')?.frozen?.clips[0].id).toBe('c-lead');

    // Round-trip 2: Loro CRDT reload
    useDawStore.getState().initProject('song-freeze', 'Freeze Test', 1, 'blob:m');
    dawDoc.reset();
    dawDoc.importLoroBytes(loroSnap);
    hydrateStoreFromLoro(dawDoc, { recordHistory: false });
    useDawStore.setState({ selectedTrackId: 'lead' });
    const reloadedLead = useDawStore.getState().tracks.find((t) => t.id === 'lead')!;
    expect(reloadedLead.frozen?.clips[0].id).toBe('c-lead');

    // Render fresh LaneStage after simulated reload and click Unfreeze -> restores original clips & un-bypassed devices!
    const persistedOpfsKey = reloadedLead.frozen?.opfsKey;
    expect(persistedOpfsKey).toBeTruthy();
    render(React.createElement(LaneStage, { ...laneProps, trackItem: reloadedLead }));
    fireEvent.click(screen.getByLabelText('Unfreeze Lead'));

    await waitFor(() => {
      const unfrozen = useDawStore.getState().tracks.find((t) => t.id === 'lead');
      expect(unfrozen?.frozen).toBeUndefined();
    });
    const unfrozen = useDawStore.getState().tracks.find((t) => t.id === 'lead')!;
    expect(unfrozen.clips[0].id).toBe('c-lead');
    expect(unfrozen.clips[0].url).toBe('blob:lead-orig');
    expect(unfrozen.devices?.[0].bypassed).toBeFalsy();
    // OPFS entry is preserved (never eagerly deleted on unfreeze) so Undo-after-Unfreeze reloads cleanly
    expect(opfsDelSpy).not.toHaveBeenCalled();
    expect(revokeSpy).toHaveBeenCalledWith('blob:frozen-lead');

    // Undo after Unfreeze -> restores frozen clip, bypassed devices, OPFS key, and reloads from opfs://
    loadClipSpy.mockClear();
    expect(useDawStore.getState().undo()).toBe(true);
    const reFrozen = useDawStore.getState().tracks.find((t) => t.id === 'lead')!;
    expect(reFrozen.frozen?.opfsKey).toBe(persistedOpfsKey);
    expect(reFrozen.clips[0]?.opfsKey).toBe(persistedOpfsKey);
    expect(reFrozen.devices?.[0]?.bypassed).toBe(true);
    expect(loadClipSpy).toHaveBeenCalledWith(
      'lead',
      reFrozen.clips[0].id,
      `opfs://${persistedOpfsKey}`,
      0,
      0,
      1,
    );
  });

  it('persists controlRoom across WIP, Loro CRDT, and saved-session initProject hydration', () => {
    const customCr = {
      ...createDefaultControlRoomState(),
      checkMode: 'mono' as const,
      dim: true,
      dimDb: -18,
      refGainDb: -6,
      calBands: [
        { band: 0, freq: 120, gainDb: -2.5, q: 1.4 },
        { band: 1, freq: 1000, gainDb: 1.0, q: 1.0 },
        { band: 2, freq: 8000, gainDb: -1.5, q: 0.8 },
      ],
    };
    useDawStore.setState({
      songId: 'song-cr',
      tracks: [makeTrack('master', 'Master')],
      controlRoom: customCr,
    });

    // 1. WIP persistence
    const wip = useDawStore.getState().buildWipSnapshot();
    useDawStore.setState({ controlRoom: createDefaultControlRoomState() });
    useDawStore.getState().hydrateWipSnapshot(wip);
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(useDawStore.getState().controlRoom.dim).toBe(true);
    expect(useDawStore.getState().controlRoom.calBands[0].gainDb).toBe(-2.5);

    // 2. Loro CRDT persistence
    syncStoreToLoro('local:cr', true);
    const snap = dawDoc.exportLoroSnapshot();
    useDawStore.setState({ controlRoom: createDefaultControlRoomState() });
    dawDoc.reset();
    dawDoc.importLoroBytes(snap);
    hydrateStoreFromLoro(dawDoc, { recordHistory: false });
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(useDawStore.getState().controlRoom.dimDb).toBe(-18);

    // 3. initProject with saved session preserves controlRoom (never wipes it)
    const monitorSpy = vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => {});
    useDawStore.setState({ controlRoom: createDefaultControlRoomState() });
    useDawStore.getState().initProject('song-cr', 'CR Song', 30, 'blob:m', {
      stems: [],
      takes: [],
      commits: [],
      session: {
        tracks: [makeTrack('master', 'Master')],
        originals: [],
        operations: [],
        bpm: 120,
        controlRoom: customCr,
      },
    });
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(useDawStore.getState().controlRoom.refGainDb).toBe(-6);
    expect(monitorSpy).toHaveBeenCalledWith(expect.objectContaining({ checkMode: 'mono', dim: true }));
  });

  it('matches graph.ts hasExtraAuxSolo ? 1.0 dimSolo guard across doc/diff.ts and engine/render.ts', async () => {
    const sr = 48000;
    const dur = 0.25;
    const tone = makeSine(440, sr, Math.round(sr * dur), 0.3);
    const toneUrl = 'blob:aux-solo-parity';
    setCachedDecodedAudioBuffer(toneUrl, makeFakeAudioBuffer(tone, tone, sr));

    const master = makeTrack('master', 'Master', { clips: [] });
    const aux3 = makeTrack('aux-2', 'Aux 3', {
      type: 'aux',
      solo: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: true },
      bus: { ...createDefaultBus(), outBus: 'master', soloSafe: false },
    });
    const feeder = makeTrack('feeder', 'Feeder', {
      volume: 1,
      bus: {
        ...createDefaultBus(),
        sends: [{ auxIdx: 2, gain: 1.0, tap: 'post-fader' }],
      },
      clips: [{ id: 'cf', name: 'Feeder', url: toneUrl, startTime: 0, offset: 0, duration: dur, buffer: makeFakeAudioBuffer(tone, tone, sr) }],
    });
    const unrelated = makeTrack('other', 'Other', {
      volume: 0.8,
      clips: [{ id: 'co', name: 'Other', url: toneUrl, startTime: 0, offset: 0, duration: dur, buffer: makeFakeAudioBuffer(tone, tone, sr) }],
    });

    const tracks = [master, aux3, feeder, unrelated];
    const auxBuses = { 2: 'aux-2' };

    const restoreFetch = installDiskWasmFetch();
    try {
      // 1. Live graph.ts: unrelated track gets gainScale = 1.0 (NOT DIM_SOLO_GAIN 0.2512) when hasExtraAuxSolo
      const live = resolveAudibleTracks(
        { tracks, duration: dur, dimSolo: true, auxBuses },
        new Set(tracks.map((t) => t.id)),
        { auditionTrackId: null, auditionLayerIds: null },
      );
      expect(live.gainScaleByTrack.get('other')).toBe(1.0);

      // 2. doc/diff.ts (real WASM offline branch render): dimSolo=true with soloed Aux 3 matches dimSolo=false (zero -12dB double-dim)
      const diffDim = await defaultBounceBranchRenderer(
        { songId: 's-aux-solo', bpm: 120, duration: dur, tracks, auxBuses, dimSolo: true },
        { sampleRate: sr, maxSec: dur },
      );
      const diffNoDim = await defaultBounceBranchRenderer(
        { songId: 's-aux-solo', bpm: 120, duration: dur, tracks, auxBuses, dimSolo: false },
        { sampleRate: sr, maxSec: dur },
      );
      expect(measureRms(diffDim.channels[0])).toBeGreaterThan(0.05);
      expect(measureRms(diffDim.channels[0])).toBeCloseTo(measureRms(diffNoDim.channels[0]), 3);

      // 3. engine/render.ts: offline render with dimSolo=true and soloed aux-2 matches dimSolo=false (zero extra -12dB dim)
      const makeOffline = (dimSolo: boolean) =>
        new Engine(true, false, {
          getState: (): SessionState => ({
            tracks,
            takes: [],
            duration: dur,
            bpm: 120,
            timeSignature: [4, 4],
            originals: [],
            sectionEdits: [],
            selectedTrackId: 'master',
            automationLanes: [],
            modRoutes: [],
            auxReturns: createDefaultAuxReturns(),
            auxBuses,
            dimSolo,
          }),
          setPlaying: () => {},
          setAuditionId: () => {},
          setSequencerStep: () => {},
        });

      const outDim = await makeOffline(true).renderPcm(['aux-2', 'feeder', 'other'], dur, 0, { sampleRate: sr });
      const outNoDim = await makeOffline(false).renderPcm(['aux-2', 'feeder', 'other'], dur, 0, { sampleRate: sr });
      expect(measureRms(outDim.channels[0])).toBeGreaterThan(0.05);
      expect(measureRms(outDim.channels[0])).toBeCloseTo(measureRms(outNoDim.channels[0]), 3);
    } finally {
      restoreFetch();
    }
  });
});

describe('Slice 1.4 — Core Audit Fixes (Items 1–7)', () => {
  it('Item 1 (A-P0-4): renderAuditPreviewWavBase64 fails closed on render error / oversize, buildAuditStateOverride materializes group1..4, and restore/apply preserve tempo/VCA/aux/controlRoom', async () => {
    const sr = 48000;
    const tone = makeSine(440, sr, sr * 0.25, 0.25);
    const masterTrack = makeTrack('master', 'Master', {
      type: 'stem',
      clips: [{ id: 'cm', name: 'Master', url: 'blob:m-ap04', startTime: 0, offset: 0, duration: 0.25 }],
    });
    const voxTrack = makeTrack('stem-vox', 'Vocals', {
      type: 'stem',
      stemType: 'vocals',
      clips: [{ id: 'cv', name: 'Vox', url: 'blob:v-ap04', startTime: 0, offset: 0, duration: 0.25 }],
    });

    useDawStore.setState({
      tracks: [masterTrack, voxTrack],
      duration: 8,
      bpm: 120,
      tempoMap: [{ beat: 0, bpm: 120, curve: 0 }],
      vcaGroups: [{ index: 0, name: 'VCA 1', gain: 1, muted: false, solo: false }],
      auxReturns: createDefaultAuxReturns(),
      auxBuses: {},
      controlRoom: createDefaultControlRoomState(),
      dimSolo: false,
      monoMaster: false,
    });

    // 1. Fail-closed on render error — NEVER falls back to raw master "A" clip buffer!
    vi.spyOn(dawEngine, 'getClipAudioBuffer').mockReturnValue(makeFakeAudioBuffer(tone, tone, sr));
    const renderErrSpy = vi.spyOn(dawEngine, 'render').mockRejectedValueOnce(new Error('offline render failed'));
    const errRes = await renderAuditPreviewWavBase64({ startSec: 0, endSec: 2 }, []);
    expect(renderErrSpy).toHaveBeenCalledTimes(1);
    expect(errRes).toBeNull();

    // 2. Fail-closed on oversize WAV (> 3_600_000 bytes) — NEVER substitutes raw master "A"!
    const oversizeBlob = new Blob([new Uint8Array(3_700_000)], { type: 'audio/wav' });
    vi.spyOn(dawEngine, 'render').mockResolvedValueOnce(oversizeBlob);
    const oversizeRes = await renderAuditPreviewWavBase64({ startSec: 0, endSec: 2 }, []);
    expect(oversizeRes).toBeNull();

    // 3. buildAuditStateOverride materializes missing group2 (kind: 'bus') when targeted by set_bus_routing + add_device
    const groupOps: StagedOp[] = [
      { op: 'set_bus_routing', trackId: 'stem-vox', groupId: 'group2', label: 'Route to Group 2', summary: 'Route' },
      { op: 'add_device', trackId: 'group2', device: 'comp', label: 'Bus Comp', summary: 'Glue', params: { ratio: 4 } },
    ];
    const override = buildAuditStateOverride(useDawStore.getState(), groupOps);
    const matGroup = override.tracks.find((t) => t.id === 'group2');
    expect(matGroup).toBeDefined();
    expect(matGroup?.kind).toBe('bus');
    expect(matGroup?.type).toBe('bus');
    expect(matGroup?.devices?.some((d) => d.kind === 'comp')).toBe(true);
    expect(override.tracks.find((t) => t.id === 'stem-vox')?.bus?.outBus).toBe('group2');
    // Master must NOT inherit group2's devices!
    expect(override.tracks.find((t) => t.id === 'master')?.devices?.some((d) => d.kind === 'comp')).toBe(false);

    // 4. applyStagedOpsToStore persists tempoMap, vcaGroups, auxBuses/sends, and controlRoom into Zustand store
    const fullOps: StagedOp[] = [
      { op: 'set_tempo_map', label: 'Tempo', summary: '132 BPM', points: [{ timeSec: 0, bpm: 132 }] },
      { op: 'set_vca', label: 'VCA 2', summary: 'VCA', vcaId: 'vca2', gainDb: -3, mute: true, memberTrackIds: ['stem-vox'] },
      { op: 'set_aux_bus', trackId: 'stem-vox', auxId: 'aux4', sendLevel: 0.45, preFader: true, soloSafe: true, returnGainDb: -2, label: 'Aux 4', summary: 'Send' },
      { op: 'set_control_room', label: 'Monitor', summary: 'Ref', dimEnabled: true, monoCheck: true, refSource: 'ref', monitorLevelDb: -6 },
    ];
    applyStagedOpsToStore(fullOps, useDawStore.getState());
    const afterApply = useDawStore.getState();
    expect(afterApply.bpm).toBe(132);
    expect(afterApply.tempoMap[0]?.bpm).toBe(132);
    const vca2 = afterApply.vcaGroups.find((g) => g.index === 1);
    expect(vca2?.muted).toBe(true);
    expect(vca2?.gain).toBeCloseTo(Math.pow(10, -3 / 20), 2);
    expect(afterApply.auxBuses[3]).toBe('aux-3');
    expect(afterApply.tracks.find((t) => t.id === 'stem-vox')?.bus?.sends?.some((s) => s.auxIdx === 3 && Math.abs(s.gain - 0.45) < 1e-3)).toBe(true);
    expect(afterApply.controlRoom.dim).toBe(true);
    expect(afterApply.controlRoom.checkMode).toBe('mono');
    expect(afterApply.controlRoom.refActive).toBe(true);
    expect(afterApply.controlRoom.monitorLevelDb).toBe(-6);
    expect(afterApply.controlRoom.refGainDb).toBe(0);

    // 5. restorePreviewAudioSnapshot restores tempoMap, bpm, vcaGroups, auxReturns, auxBuses, sends, and full controlRoom
    const setTempoMapSpy = vi.spyOn(dawEngine, 'setTempoMap');
    const setBpmSpy = vi.spyOn(dawEngine, 'setBpm');
    const syncVcaSpy = vi.spyOn(dawEngine, 'syncVcaGroups');
    const syncAuxBusesSpy = vi.spyOn(dawEngine, 'syncAuxBuses');
    const setMonitorSpy = vi.spyOn(dawEngine, 'setMonitorState');
    const setSendSpy = vi.spyOn(dawEngine, 'setTrackSend');
    const setVcaTrackSpy = vi.spyOn(dawEngine, 'setTrackVca');

    const origCr = { ...createDefaultControlRoomState(), checkMode: 'phone' as const, refActive: true, refGainDb: -4 };
    const snap: PreviewSnapshot = {
      tracks: new Map([
        [
          'stem-vox',
          {
            id: 'stem-vox',
            volume: 1,
            pan: 0,
            muted: false,
            solo: false,
            devices: [],
            bus: { ...createDefaultBus(), sends: [] },
            spatial: createDefaultSpatial(),
            automationParams: [],
            touchedAuxIndices: [3],
          },
        ],
      ]),
      existingLanes: [],
      bpm: 118,
      tempoMap: [{ beat: 0, bpm: 118, curve: 0 }],
      vcaGroups: [{ index: 0, name: 'VCA 1', gain: 0.9, muted: false, solo: false }],
      touchedVcaIndices: [1],
      dimSolo: false,
      monoMaster: false,
      auxReturns: createDefaultAuxReturns(),
      auxBuses: { 2: 'aux-2' },
      controlRoom: origCr,
    };
    restorePreviewAudioSnapshot(snap);
    expect(setTempoMapSpy).toHaveBeenCalledWith([{ beat: 0, bpm: 118, curve: 0 }]);
    expect(setBpmSpy).toHaveBeenCalledWith(118);
    expect(syncVcaSpy).toHaveBeenCalledWith(snap.vcaGroups);
    expect(syncAuxBusesSpy).toHaveBeenCalledWith({ 2: 'aux-2' });
    expect(setMonitorSpy).toHaveBeenCalledWith(origCr);
    expect(setVcaTrackSpy).toHaveBeenCalledWith('stem-vox', null);
    expect(setSendSpy).toHaveBeenCalledWith('stem-vox', { auxIdx: 3, gain: 0, tap: 'post-fader' });
  });

  it('Item 2 (A-P0-5): preserves backing master in master + 1 spatial overdub sessions and omits IAMF loudness when preset is none', async () => {
    const sr = 48000;
    const tone = makeSine(440, sr, sr * 0.1, 0.25);
    const master = makeTrack('master', 'Master', {
      type: 'stem',
      clips: [{ id: 'cm', name: 'Backing Song', url: 'blob:m-backing', startTime: 0, offset: 0, duration: 0.1 }],
    });
    const spatialOverdub = makeTrack('overdub-1', 'Lead Guitar Overdub', {
      type: 'sample',
      spatial: { ...createDefaultSpatial(), enabled: true, mode: 'object', azimuth: 35 },
      clips: [{ id: 'co', name: 'Overdub', url: 'blob:o-overdub', startTime: 0, offset: 0, duration: 0.1 }],
    });

    // 1. IAMF: master MUST stay in bedTrackIds (NOT muted just because spatialOverdub has clips!)
    const iamfBatches: string[][] = [];
    await renderIamfSpatialStems(
      [master, spatialOverdub],
      0,
      0.1,
      async (ids) => {
        iamfBatches.push(ids);
        return { channels: [tone, tone], sampleRate: sr };
      },
      async () => new Uint8Array(64),
      sr,
    );
    expect(iamfBatches[0]).toEqual(['master']);
    expect(iamfBatches[1]).toEqual(['overdub-1']);

    // 2. ADM BWF: master MUST stay in bedTrackIds alongside spatialOverdub object!
    const admBatches: string[][] = [];
    const restoreFetch = installDiskWasmFetch();
    try {
      await renderAdmBwfOffThread({
        tracks: [master, spatialOverdub],
        targetIds: resolveExportTargetIds([master, spatialOverdub], 'mix'),
        startSec: 0,
        endSec: 0.1,
        sampleRate: sr,
        ditherShape: 'none',
        normMode: 'none',
        renderTrackPcm: async (ids) => {
          admBatches.push(ids);
          return { channels: [new Float32Array(tone), new Float32Array(tone)], sampleRate: sr };
        },
      });
      expect(admBatches[0]).toEqual(['master']);
      expect(admBatches[1]).toEqual(['overdub-1']);
    } finally {
      restoreFetch();
    }

    // 3. IAMF loudness preset 'none' -> null config and omitted `loudness` field (NO -14 fallback!)
    expect(buildIamfLoudnessConfig('none', null, -1.0)).toBeNull();
    expect(buildIamfLoudnessConfig('lufs9', -9, -0.3)).toEqual({
      integratedLufs: -9,
      digitalPeakDbfs: -0.3,
      truePeakDbtp: -0.3,
    });
    const sceneNoNorm = buildIamfExportScene(
      { title: 'Raw Mix', duration: 0.1, tracks: [master, spatialOverdub] },
      {},
      { codec: 'flac', sampleRate: 48000, bitDepth: 24, loudness: buildIamfLoudnessConfig('none', null, -1.0) },
    );
    expect(sceneNoNorm.loudness).toBeUndefined();
  });

  it('Item 3 (A-P1-3): fails closed on unavailable alt-mix passes and applies ONE shared mix-level gain scalar across batch stems', async () => {
    const masterOnly = [
      makeTrack('master', 'Master', {
        type: 'stem',
        clips: [{ id: 'cm', name: 'Song', url: 'blob:m', startTime: 0, offset: 0, duration: 1 }],
      }),
    ];
    // Unseparated master-only session: acapella, instrumental, tv, stems MUST fail closed (never duplicate full mix!)
    for (const kind of ['acapella', 'instrumental', 'tv', 'stems'] as const) {
      const avail = getDeliveryPassAvailability(masterOnly, kind);
      expect(avail.available).toBe(false);
      expect(avail.targetIds).toEqual([]);
      expect(resolveDeliveryPassTargetIds(masterOnly, kind)).toEqual([]);
    }
    expect(getDeliveryPassAvailability(masterOnly, 'full').available).toBe(true);

    // Batch stems export: ONE shared mix-level gain scalar preserves exact summed mix balance!
    const frames = 256;
    const voxL = makeSine(440, 48000, frames, 0.2);
    const drumsL = makeSine(110, 48000, frames, 0.05); // 12 dB quieter than vocals!
    const tracks = [
      makeTrack('master', 'Master', { type: 'stem' }),
      makeTrack('vox', 'Vocals', { type: 'stem', stemType: 'vocals' }),
      makeTrack('drums', 'Drums', { type: 'stem', stemType: 'drums' }),
    ];

    const encodedStems: Record<string, Float32Array> = {};
    let normalizeCallCount = 0;
    const sharedGainDb = 4.5;
    const expectedScalar = Math.pow(10, sharedGainDb / 20);

    const res = await renderNormalizedBatchStems({
      tracks,
      stemIds: ['vox', 'drums'],
      mixTargetIds: ['vox', 'drums'],
      startSec: 0,
      endSec: frames / 48000,
      targetLufs: -14,
      ceilingDbTp: -1.0,
      renderPcm: async (ids) => {
        const out = new Float32Array(frames);
        for (const id of ids) {
          const src = id === 'vox' ? voxL : drumsL;
          for (let i = 0; i < frames; i++) out[i] += src[i];
        }
        return { channels: [out, new Float32Array(out)], sampleRate: 48000 };
      },
      normalizeMix: async (channels) => {
        normalizeCallCount += 1;
        return {
          channels: applyLinearGainToChannels(channels, expectedScalar),
          gainDb: sharedGainDb,
          lufsIntegrated: -14,
          truePeakDbTp: -1.0,
        };
      },
      encodeWav: async (channels) => {
        const tag = Object.keys(encodedStems).length === 0 ? 'vox' : 'drums';
        encodedStems[tag] = new Float32Array(channels[0]);
        return new Uint8Array(44);
      },
    });

    expect(normalizeCallCount).toBe(1);
    expect(res.mixGainScalar).toBeCloseTo(expectedScalar, 5);
    // Summing exported stems reproduces exact mastered mix balance (`expectedScalar * (vox + drums)`)
    let maxErr = 0;
    for (let i = 0; i < frames; i++) {
      const summed = encodedStems.vox[i] + encodedStems.drums[i];
      const expected = expectedScalar * (voxL[i] + drumsL[i]);
      maxErr = Math.max(maxErr, Math.abs(summed - expected));
    }
    expect(maxErr).toBeLessThan(1e-5);
  });

  it('Item 4 (A-P0-6): editor.tsx uses strict dawDoc.canUndo/canRedo while live and guards local:history sync with !isLive', () => {
    const editorSrc = fs.readFileSync(path.resolve(__dirname, '../../src/pages/editor.tsx'), 'utf8');
    expect(editorSrc).toContain('const canUndo = liveConnected ? dawDoc.canUndo() : storeCanUndo;');
    expect(editorSrc).toContain('const canRedo = liveConnected ? dawDoc.canRedo() : storeCanRedo;');
    expect(editorSrc).not.toContain('storeCanUndo || dawDoc.canUndo()');
    expect(editorSrc).not.toContain('storeCanRedo || dawDoc.canRedo()');
    const historyGuardIdx = editorSrc.indexOf('if (!isLive) {');
    const syncCallIdx = editorSrc.indexOf("syncStoreToLoro('local:history', false);");
    expect(historyGuardIdx).toBeGreaterThan(-1);
    expect(syncCallIdx).toBeGreaterThan(historyGuardIdx);
    expect(syncCallIdx - historyGuardIdx).toBeLessThan(80);
  });

  it('Item 5 (A-P0-9b): auto-warp markers are idempotent on repeat runs and renderWarpedClipCache never overwrites clip source audio', async () => {
    const sr = 48000;
    const origTone = makeSine(330, sr, sr * 0.5, 0.3);
    const origBuf = makeFakeAudioBuffer(origTone, origTone, sr);
    const clip = {
      id: 'c-warp-1',
      name: 'Loop',
      url: 'blob:original-unwarped',
      opfsKey: 'orig:c-warp-1',
      startTime: 2.0,
      offset: 0,
      duration: 4.0,
      buffer: origBuf,
    };

    // 1. Running buildAutoWarpMarkers twice (100 BPM -> 120 BPM) produces identical non-double-warped result
    const pass1 = buildAutoWarpMarkers(clip, 4.0, 100, 120, [0.6, 1.2, 1.8, 2.4, 3.0, 3.6]);
    const warpedClip = { ...clip, warpMarkers: pass1.markers, duration: pass1.warpedDurationSec };
    const pass2 = buildAutoWarpMarkers(warpedClip, 4.0, 100, 120, [0.6, 1.2, 1.8, 2.4, 3.0, 3.6]);
    expect(pass1.warpedDurationSec).toBeCloseTo(4.0 * (100 / 120), 3);
    expect(pass2.warpedDurationSec).toBe(pass1.warpedDurationSec);
    expect(pass2.markers).toEqual(pass1.markers);

    // 2. renderWarpedClipCache must NEVER call dawEngine.applyAudioBufferToClip or overwrite clip.url/buffer/opfsKey
    useDawStore.setState({
      tracks: [makeTrack('t-warp', 'Audio', { clips: [warpedClip] })],
    });
    const applySpy = vi.spyOn(dawEngine, 'applyAudioBufferToClip');
    vi.spyOn(dawEngine, 'getClipAudioBuffer').mockReturnValue(origBuf);
    vi.spyOn(opfsStore, 'put').mockResolvedValue({
      key: 'warp:derived',
      hash: 'h',
      packId: 0,
      offset: 0,
      byteLength: 100,
      contentType: 'audio/wav',
      updatedAt: Date.now(),
    });
    const stretchMod = await import('@/lib/daw/stretch');
    const derivedTone = makeSine(330, sr, Math.round(sr * 0.4), 0.3);
    const derivedBuf = makeFakeAudioBuffer(derivedTone, derivedTone, sr);
    vi.spyOn(stretchMod, 'warpAudioBuffer').mockResolvedValue(derivedBuf);

    let blobSeq = 0;
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:test-core-${++blobSeq}`);
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const cached = await renderWarpedClipCache('t-warp', warpedClip, 'elastic');
      expect(cached).not.toBeNull();
      expect(cached?.buffer).toBe(derivedBuf);
      expect(applySpy).not.toHaveBeenCalled();
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }

    const storedClip = useDawStore.getState().tracks.find((t) => t.id === 't-warp')?.clips[0];
    expect(storedClip?.url).toBe('blob:original-unwarped');
    expect(storedClip?.opfsKey).toBe('orig:c-warp-1');
    expect(storedClip?.buffer).toBe(origBuf);
  });

  it('Item 6 (A-P1-1 + A-P0-3 offline): ClapOfflineInstance & ClapWorkerInstance apply CLAP_PARAM_IS_MODULATABLE additive fallback and Drums tracks never mount phantom Synth', async () => {
    // 1. Verify CLAP_PARAM_IS_MODULATABLE additive fallback parity across BOTH ClapOfflineInstance & ClapWorkerInstance
    const makeFakeClapInstance = () => {
      const mem = new WebAssembly.Memory({ initial: 4 });
      let bump = 1024;
      const alloc = (n: number) => {
        const ptr = (bump + 7) & ~7;
        bump = ptr + Math.max(8, n);
        return ptr;
      };
      const writeStr = (s: string) => {
        const p = alloc(s.length + 1);
        const u8 = new Uint8Array(mem.buffer, p, s.length + 1);
        for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
        u8[s.length] = 0;
        return p;
      };
      const readStr = (p: number) => {
        const u8 = new Uint8Array(mem.buffer);
        let s = '';
        for (let i = p; i < u8.length && u8[i] !== 0; i++) s += String.fromCharCode(u8[i]);
        return s;
      };

      const receivedEvents: Array<{ type: number; paramId: number; value: number }> = [];
      // Reserve table index 0 as WASM null function pointer sentinel (matching real wasm32 ABI)
      const tableFns: Array<(...args: number[]) => number> = [() => 0];
      const reg = (fn: (...args: number[]) => number) => {
        const idx = tableFns.length;
        tableFns.push(fn);
        return idx;
      };

      const idStr = writeStr('test.mod.plugin');
      const descPtr = alloc(64);
      const dv = new DataView(mem.buffer);
      dv.setUint32(descPtr + 12, idStr, true);

      const pluginPtr = alloc(64);
      const factoryPtr = alloc(32);
      const entryPtr = alloc(32);
      const paramsExtPtr = alloc(32);

      // Param 0: CLAP_PARAM_IS_MODULATABLE (native type=6), Param 1: NOT modulatable (fallback type=5 around base!)
      const paramDefs = [
        { id: 0, flags: CLAP_PARAM_IS_MODULATABLE, min: 0, max: 1, def: 0.5 },
        { id: 1, flags: 0, min: 0, max: 1, def: 0.4 },
      ];

      const paramsCountIdx = reg(() => paramDefs.length);
      const paramsInfoIdx = reg((_p, idx, outPtr) => {
        const meta = paramDefs[idx];
        if (!meta) return 0;
        const dvi = new DataView(mem.buffer);
        dvi.setUint32(outPtr + 0, meta.id, true);
        dvi.setUint32(outPtr + 4, meta.flags, true);
        dvi.setFloat64(outPtr + 1296, meta.min, true);
        dvi.setFloat64(outPtr + 1304, meta.max, true);
        dvi.setFloat64(outPtr + 1312, meta.def, true);
        return 1;
      });
      dv.setUint32(paramsExtPtr + 0, paramsCountIdx, true);
      dv.setUint32(paramsExtPtr + 4, paramsInfoIdx, true);

      const fnInitIdx = reg(() => 1);
      const fnDestroyIdx = reg(() => 0);
      const fnActivateIdx = reg(() => 1);
      const fnDeactivateIdx = reg(() => 0);
      const fnStartIdx = reg(() => 1);
      const fnStopIdx = reg(() => 0);
      const fnProcessIdx = reg((_p, procPtr) => {
        const d = new DataView(mem.buffer);
        const inEvPtr = d.getUint32(procPtr + 32, true);
        const sizeFnIdx = d.getUint32(inEvPtr + 4, true);
        const getFnIdx = d.getUint32(inEvPtr + 8, true);
        const sz = (table.get(sizeFnIdx) as (l: number) => number)(inEvPtr);
        for (let i = 0; i < sz; i++) {
          const evPtr = (table.get(getFnIdx) as (l: number, k: number) => number)(inEvPtr, i);
          receivedEvents.push({
            type: d.getUint16(evPtr + 10, true),
            paramId: d.getUint32(evPtr + 16, true),
            value: d.getFloat64(evPtr + 40, true),
          });
        }
        return 1;
      });
      const fnGetExtIdx = reg((_p, strPtr) => (readStr(strPtr) === 'clap.params' ? paramsExtPtr : 0));

      dv.setUint32(pluginPtr + 8, fnInitIdx, true);
      dv.setUint32(pluginPtr + 12, fnDestroyIdx, true);
      dv.setUint32(pluginPtr + 16, fnActivateIdx, true);
      dv.setUint32(pluginPtr + 20, fnDeactivateIdx, true);
      dv.setUint32(pluginPtr + 24, fnStartIdx, true);
      dv.setUint32(pluginPtr + 28, fnStopIdx, true);
      dv.setUint32(pluginPtr + 36, fnProcessIdx, true);
      dv.setUint32(pluginPtr + 40, fnGetExtIdx, true);

      const getDescIdx = reg(() => descPtr);
      const createPluginIdx = reg(() => pluginPtr);
      dv.setUint32(factoryPtr + 4, getDescIdx, true);
      dv.setUint32(factoryPtr + 8, createPluginIdx, true);

      const entryInitIdx = reg(() => 1);
      const entryGetFacIdx = reg(() => factoryPtr);
      dv.setUint32(entryPtr + 12, entryInitIdx, true);
      dv.setUint32(entryPtr + 20, entryGetFacIdx, true);

      const table = {
        length: tableFns.length,
        get: (idx: number) => tableFns[idx],
        set: (idx: number, fn: (...args: number[]) => number) => {
          tableFns[idx] = fn;
        },
        grow: (delta: number) => {
          const base = tableFns.length;
          for (let i = 0; i < delta; i++) tableFns.push(() => 0);
          return base;
        },
      } as unknown as WebAssembly.Table;

      const instance = {
        exports: {
          memory: mem,
          __indirect_function_table: table,
          malloc: alloc,
          free: () => {},
          clap_entry: entryPtr,
        },
      } as unknown as WebAssembly.Instance;

      return { instance, receivedEvents };
    };

    const z = new Float32Array(32);
    for (const Ctor of [ClapOfflineInstance, ClapWorkerInstance] as const) {
      const { instance, receivedEvents } = makeFakeClapInstance();
      const clap = new Ctor(instance, 48000);
      // Set explicit base value 0.6 on non-modulatable param 1
      clap.queueParamAt(1, 0.6, 0, 0);
      clap.processBlock(z, z, z, z, 32);
      receivedEvents.length = 0;

      // Queue modulation on param 0 (modulatable -> type 6, amount +0.2) AND param 1 (non-modulatable -> type 5, 0.6 + 0.25 = 0.85)
      clap.queueParamAt(0, 0.2, 0, 1);
      clap.queueParamAt(1, 0.25, 0, 1);
      clap.processBlock(z, z, z, z, 32);
      expect(receivedEvents).toEqual([
        { type: 6, paramId: 0, value: 0.2 },
        { type: 5, paramId: 1, value: 0.85 },
      ]);

      // Zero modulation offset on param 1 MUST return to exact unmutated base (0.6, NOT 0.85!)
      receivedEvents.length = 0;
      clap.queueParamAt(1, 0, 0, 1);
      clap.processBlock(z, z, z, z, 32);
      expect(receivedEvents).toEqual([{ type: 5, paramId: 1, value: 0.6 }]);
    }

    // 2. A-P0-3 offline: Drums track with midiNotes/activeVersionId MUST NEVER mount phantom Synth!
    const drumsTrack = makeTrack('drums-offline-guard', 'Drums', {
      type: 'sequencer',
      instrumentKind: 'drums',
      activeVersionId: 'v-drums',
      devices: [createDefaultDevice('drums')],
      midiNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 0.2, velocity: 0.9 }],
      sequencerVoices: [{ name: 'KICK', steps: [true, false, false, false], velocity: [1, 0, 0, 0], muted: false }],
    });
    const fetchSpy = vi.fn(globalThis.fetch);
    const restoreFetch = installDiskWasmFetch();
    const wrappedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchSpy(input);
      return wrappedFetch(input, init);
    }) as typeof fetch;
    try {
      const offline = new Engine(true, false, {
        getState: (): SessionState => ({
          tracks: [makeTrack('master', 'Master'), drumsTrack],
          takes: [],
          duration: 0.25,
          bpm: 120,
          timeSignature: [4, 4],
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'drums-offline-guard',
          automationLanes: [],
          modRoutes: [],
          auxReturns: createDefaultAuxReturns(),
          auxBuses: {},
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      });
      await offline.renderPcm(['drums-offline-guard'], 0.25, 0, { sampleRate: 48000, allowSilence: true });
      const requestedUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
      expect(requestedUrls.some((u) => u.includes('synth.wasm'))).toBe(false);
    } finally {
      restoreFetch();
    }
  });

  it('Item 7: decodeAudioBuffer clones ArrayBuffer without detaching, DawDoc frees decoded VersionVector, and RoomSync chunks > 2 MiB snapshots cleanly', async () => {
    // 1. decodeAudioBuffer non-detach test
    const prevOffline = (window as unknown as Record<string, unknown>).OfflineAudioContext;
    const prevAudio = (window as unknown as Record<string, unknown>).AudioContext;
    const fakeDecoded = makeFakeAudioBuffer(new Float32Array(16), new Float32Array(16), 48000);
    class DetachingContext {
      sampleRate = 48000;
      decodeAudioData(ab: ArrayBuffer, ok: (b: AudioBuffer) => void) {
        // Transfer/detach the passed ArrayBuffer to simulate Web Audio spec behavior
        structuredClone(ab, { transfer: [ab] });
        ok(fakeDecoded);
      }
    }
    (window as unknown as Record<string, unknown>).OfflineAudioContext = DetachingContext;
    (window as unknown as Record<string, unknown>).AudioContext = DetachingContext;
    try {
      const shared = new ArrayBuffer(128);
      new Uint8Array(shared).fill(0x5a);
      await decodeAudioBuffer(shared);
      expect(shared.byteLength).toBe(128);
      expect(new Uint8Array(shared)[0]).toBe(0x5a);
    } finally {
      (window as unknown as Record<string, unknown>).OfflineAudioContext = prevOffline;
      (window as unknown as Record<string, unknown>).AudioContext = prevAudio;
    }

    // 2. DawDoc VersionVector.free() verification (zero WASM leak on Uint8Array decode; caller-owned VersionVector untouched!)
    const { VersionVector } = await import('loro-crdt');
    const freeSpy = vi.spyOn(VersionVector.prototype, 'free');
    const doc = createDawDoc();
    doc.setMap('meta', 'bpm', 124);
    const vvBytes = doc.exportVersionVector();
    expect(freeSpy).toHaveBeenCalledTimes(1);
    doc.setMap('meta', 'bpm', 128);
    const delta = doc.exportLoroUpdates(vvBytes);
    expect(delta.byteLength).toBeGreaterThan(0);
    expect(freeSpy).toHaveBeenCalledTimes(2);
    const callerOwnedVv = VersionVector.decode(vvBytes);
    const delta2 = doc.exportLoroUpdates(callerOwnedVv);
    expect(delta2.byteLength).toBeGreaterThan(0);
    expect(freeSpy).toHaveBeenCalledTimes(2);
    callerOwnedVv.free();
    freeSpy.mockRestore();

    // 3. RoomSync chunked frame transport for > 2 MiB Loro snapshots (2.6 MiB round-trip out-of-order!)
    const bigSize = MAX_LORO_FRAME_BYTES + 600_000;
    const bigSnapshot = new Uint8Array(bigSize);
    for (let i = 0; i < bigSize; i += 4096) {
      bigSnapshot[i] = (i >>> 12) & 0xff;
    }
    bigSnapshot[bigSize - 1] = 0xab;

    const frames = encodeChunkedMoqLoroFrames(bigSnapshot, {
      isKeyframe: true,
      transferId: 77,
      startSeq: 10,
      timestampMs: 123456,
    });
    expect(frames.length).toBe(2);
    for (const f of frames) {
      expect(f.flags & MOQ_FLAG_CHUNKED).toBe(MOQ_FLAG_CHUNKED);
      expect(f.flags & MOQ_FLAG_KEYFRAME).toBe(MOQ_FLAG_KEYFRAME);
      expect(f.payload.byteLength).toBeLessThanOrEqual(MAX_LORO_FRAME_BYTES);
      expect(f.payload.byteLength).toBeGreaterThan(LORO_CHUNK_HEADER_BYTES);
    }

    // Wire round-trip + out-of-order reassembly
    const assembler = new LoroChunkAssembler();
    const wire1 = decodeMoqFrame(encodeMoqFrame(frames[1]))!;
    const wire0 = decodeMoqFrame(encodeMoqFrame(frames[0]))!;
    expect(assembler.push(wire1.payload, true)).toBeNull();
    const assembled = assembler.push(wire0.payload, true);
    expect(assembled).not.toBeNull();
    expect(assembled?.isKeyframe).toBe(true);
    expect(assembled?.bytes.byteLength).toBe(bigSize);
    expect(assembled?.bytes[0]).toBe(bigSnapshot[0]);
    expect(assembled?.bytes[4096]).toBe(bigSnapshot[4096]);
    expect(assembled?.bytes[bigSize - 1]).toBe(0xab);

    // RoomSync.sendLoroUpdate accepts > 2 MiB over WebSocket & chunks via WS_FRAME_LORO_CHUNK = 0x03!
    const sentPayloads: Uint8Array[] = [];
    const sync = new RoomSync(doc);
    (sync as unknown as Record<string, unknown>).transportMode = 'websocket';
    (sync as unknown as Record<string, unknown>).ws = {
      readyState: WebSocket.OPEN,
      send: (raw: Uint8Array) => {
        sentPayloads.push(raw);
      },
    };
    const sentOk = await sync.sendLoroUpdate(bigSnapshot, true);
    expect(sentOk).toBe(true);
    expect(sentPayloads.length).toBe(Math.ceil(bigSize / WS_LORO_CHUNK_SLICE_BYTES));
    const wsAssembler = new WsLoroChunkAssembler();
    let reassembled: Uint8Array | null = null;
    for (let i = sentPayloads.length - 1; i >= 0; i -= 1) {
      const raw = sentPayloads[i];
      expect(raw[0]).toBe(WS_FRAME_LORO_CHUNK);
      const dec = decodeWsLoroChunkFrame(raw);
      expect(dec).not.toBeNull();
      expect(dec!.chunkIndex).toBe(i);
      expect(dec!.chunkCount).toBe(sentPayloads.length);
      expect(dec!.data.byteLength).toBeLessThanOrEqual(WS_LORO_CHUNK_SLICE_BYTES);
      reassembled = wsAssembler.push(raw);
    }
    expect(reassembled).not.toBeNull();
    expect(reassembled!.byteLength).toBe(bigSize);
    expect(reassembled![0]).toBe(bigSnapshot[0]);
    expect(reassembled![4096]).toBe(bigSnapshot[4096]);
    expect(reassembled![bigSize - 1]).toBe(0xab);
  });
});
