// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, dawEngine } from '@/lib/daw/engine';
import { DIM_SOLO_GAIN, resolveAudibleTracks } from '@/lib/daw/engine/graph';
import { DawDoc } from '@/lib/daw/doc';
import { computeAcousticBranchDiff, defaultBounceBranchRenderer } from '@/lib/daw/doc/diff';
import { encodeIrFloat32Base64 } from '@/lib/daw/host';
import { setCachedDecodedAudioBuffer } from '@/lib/audio/fetch';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import { editingClient } from '@/lib/daw/client';
import * as neuralMod from '@/lib/daw/neural';
import { fetchPluginShelf, wclapHost } from '@/lib/daw/wclap';
import {
  dawDoc,
  hydrateStoreFromLoro,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultAuxReturns,
  createDefaultDevice,
  createDefaultMeterMap,
  createDefaultModMacros,
  createDefaultModSources,
  createDefaultTempoMap,
  createDefaultVcaGroups,
  createSynthDevice,
  type DAWTrack,
} from '@/lib/daw/types';
import type { SessionState } from '@/lib/daw/engine/context';
import { GoniometerCanvas, projectGoniometerPoints } from '@/components/daw/toolbox/control';
import { Keys } from '@/components/daw/toolbox/keys';
import { Mixer } from '@/components/daw/toolbox/mixer';
import { ModulateBar } from '@/components/daw/toolbox/modulate';
import {
  resolveDeliveryPassTargetIds,
  resolveExportTargetIds,
} from '@/components/daw/editor/export';
import {
  buildPhase6GenerativeFields,
  encodeMidiGuideTrack,
} from '@/components/daw/editor/jobs';

const nodeRequire = createRequire(import.meta.url);
const ENGINE_WASM_PATH = nodeRequire.resolve('@rawchunks/dsp/engine.wasm');
const DSP_DIST_DIR = path.dirname(ENGINE_WASM_PATH);
const ENGINE_WASM_BYTES = fs.readFileSync(ENGINE_WASM_PATH);
const SHELF_JSON_TEXT = fs.readFileSync(path.join(DSP_DIST_DIR, 'shelf.json'), 'utf8');
const HRIR_BIN_BYTES = fs.readFileSync(path.join(DSP_DIST_DIR, 'assets', 'hrir.bin'));
const APP_SRC_ROOT = path.resolve(import.meta.dirname, '../../src');

function makeSine(freqHz: number, frames: number, amp = 0.5, sr = 48000): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
  }
  return out;
}

function makeBurst(freqHz: number, totalFrames: number, burstFrames: number, amp = 0.6, sr = 48000): Float32Array {
  const out = new Float32Array(totalFrames);
  const count = Math.min(totalFrames, burstFrames);
  for (let i = 0; i < count; i++) {
    const env = Math.sin((Math.PI * i) / count);
    out[i] = amp * env * Math.sin((2 * Math.PI * freqHz * i) / sr);
  }
  return out;
}

function measureWindowRms(samples: Float32Array, startSec: number, endSec: number, sr = 48000): number {
  const s0 = Math.max(0, Math.min(samples.length, Math.round(startSec * sr)));
  const s1 = Math.max(s0 + 1, Math.min(samples.length, Math.round(endSec * sr)));
  let sumSq = 0;
  for (let i = s0; i < s1; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / (s1 - s0));
}

function makeTrack(id: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  const vol = overrides.volume ?? 1;
  const pan = overrides.pan ?? 0;
  const muted = overrides.muted ?? false;
  const solo = overrides.solo ?? false;
  return {
    id,
    name: overrides.name ?? id,
    type: overrides.type ?? 'sample',
    color: overrides.color ?? 'var(--primary)',
    volume: vol,
    pan,
    muted,
    solo,
    mixer: overrides.mixer ?? { volume: vol, pan, muted, solo },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    bus: { ...DEFAULT_BUS },
    spatial: { ...DEFAULT_SPATIAL },
    mounted: true,
    clips: [],
    ...overrides,
  };
}

function makeOfflineEngine(state: SessionState): Engine {
  return new Engine(true, false, {
    getState: () => state,
    setPlaying: () => {},
    setAuditionId: () => {},
    setSequencerStep: () => {},
  });
}

function baseSession(tracks: DAWTrack[], duration: number, extra: Partial<SessionState> = {}): SessionState {
  return {
    tracks,
    takes: [],
    duration,
    bpm: 120,
    timeSignature: [4, 4],
    originals: [],
    sectionEdits: [],
    selectedTrackId: tracks[0]?.id ?? 'master',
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
    ...extra,
  };
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (
      entry.name.endsWith('.ts') ||
      entry.name.endsWith('.tsx') ||
      entry.name.endsWith('.js') ||
      entry.name.endsWith('.jsx')
    ) {
      out.push(full);
    }
  }
  return out;
}

describe('Offline Bounce Parity, Routing Truth, Goniometer, AI Inversions & masterEq Purge', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (rawUrl.includes('engine.wasm')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            ENGINE_WASM_BYTES.buffer.slice(
              ENGINE_WASM_BYTES.byteOffset,
              ENGINE_WASM_BYTES.byteOffset + ENGINE_WASM_BYTES.byteLength,
            ),
        } as unknown as Response;
      }
      if (rawUrl.includes('shelf.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => JSON.parse(SHELF_JSON_TEXT),
          text: async () => SHELF_JSON_TEXT,
        } as unknown as Response;
      }
      if (rawUrl.includes('hrir.bin')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            HRIR_BIN_BYTES.buffer.slice(
              HRIR_BIN_BYTES.byteOffset,
              HRIR_BIN_BYTES.byteOffset + HRIR_BIN_BYTES.byteLength,
            ),
        } as unknown as Response;
      }
      if (rawUrl.includes('/plugins/') && rawUrl.endsWith('.wasm')) {
        const fileName = rawUrl.slice(rawUrl.lastIndexOf('/') + 1);
        const fullPath = path.join(DSP_DIST_DIR, 'plugins', fileName);
        if (fs.existsSync(fullPath)) {
          const bytes = fs.readFileSync(fullPath);
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () =>
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          } as unknown as Response;
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    useDawStore.getState().resetDaw();
    dawDoc.reset();
    vi.restoreAllMocks();
  });

  it('honors monoMaster on real engine.wasm offline bounce (anti-phase cancellation & mono sum)', async () => {
    const sr = 48000;
    const dur = 0.25;
    const frames = Math.round(sr * dur);
    const left = makeSine(440, frames, 0.5, sr);
    const antiRight = new Float32Array(frames);
    for (let i = 0; i < frames; i++) antiRight[i] = -left[i];
    const antiUrl = 'blob:offline-mono-anti';
    setCachedDecodedAudioBuffer(antiUrl, createStereoAudioBuffer(left, antiRight, sr));

    const hardLeftUrl = 'blob:offline-mono-hard-left';
    setCachedDecodedAudioBuffer(hardLeftUrl, createStereoAudioBuffer(left, new Float32Array(frames), sr));

    const antiMaster = makeTrack('master', {
      clips: [{ id: 'c1', name: 'Anti', url: antiUrl, startTime: 0, offset: 0, duration: dur }],
    });

    const stereoOut = await makeOfflineEngine(baseSession([antiMaster], dur, { monoMaster: false })).renderPcm(
      ['master'],
      dur,
      0,
      { sampleRate: sr },
    );
    const monoOut = await makeOfflineEngine(baseSession([antiMaster], dur, { monoMaster: true })).renderPcm(
      ['master'],
      dur,
      0,
      { sampleRate: sr, allowSilence: true },
    );

    const stereoRms = measureWindowRms(stereoOut.channels[0], 0.02, 0.22, sr);
    const monoRms = measureWindowRms(monoOut.channels[0], 0.02, 0.22, sr);
    expect(stereoRms).toBeGreaterThan(0.25);
    expect(monoRms).toBeLessThan(1e-4);

    // Hard-left stereo signal becomes identical L === R under monoMaster: true
    const hardLeftMaster = makeTrack('master', {
      clips: [{ id: 'c2', name: 'HardL', url: hardLeftUrl, startTime: 0, offset: 0, duration: dur }],
    });
    const summed = await makeOfflineEngine(baseSession([hardLeftMaster], dur, { monoMaster: true })).renderPcm(
      ['master'],
      dur,
      0,
      { sampleRate: sr },
    );
    let maxLrDiff = 0;
    for (let i = 0; i < summed.channels[0].length; i++) {
      const d = Math.abs(summed.channels[0][i] - summed.channels[1][i]);
      if (d > maxLrDiff) maxLrDiff = d;
    }
    expect(measureWindowRms(summed.channels[0], 0.02, 0.22, sr)).toBeGreaterThan(0.1);
    expect(maxLrDiff).toBeLessThan(1e-4);
  });

  it('applies TempoMap, VCA Masters 1-4, Global Modulation Matrix, Aux 3-16 Return, and Custom Reverb IR in real engine.wasm offline bounce', async () => {
    const sr = 48000;

    // 1. VCA Masters 1-4: gain 0.25 -> exact -12.04 dB, mute -> silence
    const vcaDur = 0.25;
    const vcaFrames = Math.round(sr * vcaDur);
    const vcaTone = makeSine(440, vcaFrames, 0.5, sr);
    const vcaUrl = 'blob:offline-vca-tone';
    setCachedDecodedAudioBuffer(vcaUrl, createStereoAudioBuffer(vcaTone, vcaTone, sr));
    const vcaTracks = [
      makeTrack('master'),
      makeTrack('t-vca', {
        bus: { ...DEFAULT_BUS, vcaIndex: 0 },
        clips: [{ id: 'c-vca', name: 'Tone', url: vcaUrl, startTime: 0, offset: 0, duration: vcaDur }],
      }),
    ];

    const vcaUnityGroups = createDefaultVcaGroups();
    const vcaDimGroups = createDefaultVcaGroups();
    vcaDimGroups[0] = { ...vcaDimGroups[0], gain: 0.25, muted: false };
    const vcaMuteGroups = createDefaultVcaGroups();
    vcaMuteGroups[0] = { ...vcaMuteGroups[0], gain: 1.0, muted: true };

    const vcaUnityOut = await makeOfflineEngine(baseSession(vcaTracks, vcaDur, { vcaGroups: vcaUnityGroups })).renderPcm(
      ['master', 't-vca'],
      vcaDur,
      0,
      { sampleRate: sr },
    );
    const vcaDimOut = await makeOfflineEngine(baseSession(vcaTracks, vcaDur, { vcaGroups: vcaDimGroups })).renderPcm(
      ['master', 't-vca'],
      vcaDur,
      0,
      { sampleRate: sr },
    );
    const vcaMuteOut = await makeOfflineEngine(baseSession(vcaTracks, vcaDur, { vcaGroups: vcaMuteGroups })).renderPcm(
      ['master', 't-vca'],
      vcaDur,
      0,
      { sampleRate: sr, allowSilence: true },
    );

    const vcaUnityRms = measureWindowRms(vcaUnityOut.channels[0], 0.05, 0.22, sr);
    const vcaDimRms = measureWindowRms(vcaDimOut.channels[0], 0.05, 0.22, sr);
    const vcaMuteRms = measureWindowRms(vcaMuteOut.channels[0], 0.05, 0.22, sr);
    const vcaDeltaDb = 20 * Math.log10(Math.max(1e-9, vcaDimRms) / Math.max(1e-9, vcaUnityRms));
    expect(vcaDeltaDb).toBeCloseTo(-12.04, 0);
    expect(Math.abs(vcaDeltaDb - -12.04)).toBeLessThan(0.25);
    expect(vcaMuteRms).toBeLessThan(1e-4);

    // 2. TempoMap: tempo-synced 1/4 delay shifts echo from 0.500s (120 BPM) to 0.333s (180 BPM)
    const tempoDur = 0.7;
    const tempoFrames = Math.round(sr * tempoDur);
    const burst = makeBurst(660, tempoFrames, Math.round(sr * 0.045), 0.7, sr);
    const burstUrl = 'blob:offline-tempo-burst';
    setCachedDecodedAudioBuffer(burstUrl, createStereoAudioBuffer(burst, burst, sr));

    const delayDev = createDefaultDevice('delay');
    delayDev.params = {
      ...delayDev.params,
      sync: true,
      division: '1/4',
      feedback: 0,
      wet: 1.0,
      pingPong: false,
      filterHz: 18000,
    };
    const tempoTracks = [
      makeTrack('master'),
      makeTrack('t-tempo', {
        devices: [delayDev],
        clips: [{ id: 'c-tempo', name: 'Burst', url: burstUrl, startTime: 0, offset: 0, duration: tempoDur }],
      }),
    ];

    const out120 = await makeOfflineEngine(
      baseSession(tempoTracks, tempoDur, {
        bpm: 120,
        tempoMap: [{ beat: 0, bpm: 120, curve: 0 }],
      }),
    ).renderPcm(['master', 't-tempo'], tempoDur, 0, { sampleRate: sr });
    const out180 = await makeOfflineEngine(
      baseSession(tempoTracks, tempoDur, {
        bpm: 120,
        tempoMap: [{ beat: 0, bpm: 180, curve: 0 }],
      }),
    ).renderPcm(['master', 't-tempo'], tempoDur, 0, { sampleRate: sr });

    const fastWin120 = measureWindowRms(out120.channels[0], 0.32, 0.4, sr);
    const fastWin180 = measureWindowRms(out180.channels[0], 0.32, 0.4, sr);
    const slowWin120 = measureWindowRms(out120.channels[0], 0.49, 0.57, sr);
    expect(fastWin180).toBeGreaterThan(0.05);
    expect(fastWin180).toBeGreaterThan(fastWin120 * 10);
    expect(slowWin120).toBeGreaterThan(0.05);

    // 3. Global Modulation Matrix: Macro 0 modulates filter.cutoff (+8000 Hz) on 2500 Hz tone
    const modDur = 0.25;
    const modFrames = Math.round(sr * modDur);
    const brightTone = makeSine(2500, modFrames, 0.5, sr);
    const modUrl = 'blob:offline-mod-bright';
    setCachedDecodedAudioBuffer(modUrl, createStereoAudioBuffer(brightTone, brightTone, sr));
    const filterDev = createDefaultDevice('filter');
    filterDev.id = 'flt-mod-1';
    filterDev.params = { ...filterDev.params, cutoff: 300, resonance: 0.707, mode: 'lowpass' };
    const modTracks = [
      makeTrack('master'),
      makeTrack('t-mod', {
        devices: [filterDev],
        clips: [{ id: 'c-mod', name: 'Bright', url: modUrl, startTime: 0, offset: 0, duration: modDur }],
      }),
    ];
    const modRoute = {
      id: 'gmod-1',
      srcId: 0,
      targetTrackId: 't-mod',
      targetDeviceId: 'flt-mod-1',
      deviceKind: 'filter' as const,
      targetParam: 'cutoff',
      depth: 8000,
      bipolar: false,
    };

    const modLow = await makeOfflineEngine(
      baseSession(modTracks, modDur, { modMacros: [0, 0, 0, 0], globalModRoutes: [modRoute] }),
    ).renderPcm(['master', 't-mod'], modDur, 0, { sampleRate: sr });
    const modHigh = await makeOfflineEngine(
      baseSession(modTracks, modDur, { modMacros: [1, 0, 0, 0], globalModRoutes: [modRoute] }),
    ).renderPcm(['master', 't-mod'], modDur, 0, { sampleRate: sr });

    const modLowRms = measureWindowRms(modLow.channels[0], 0.04, 0.22, sr);
    const modHighRms = measureWindowRms(modHigh.channels[0], 0.04, 0.22, sr);
    const modDeltaDb = 20 * Math.log10(Math.max(1e-9, modHighRms) / Math.max(1e-9, modLowRms));
    expect(modHighRms).toBeGreaterThan(0.2);
    expect(modDeltaDb).toBeGreaterThan(10);

    // 4. Aux 3-16 Return (`auxBuses: { 2: 'aux-2' }` + `bus.sends`): wet delayed Aux 3 energy
    const auxDur = 0.35;
    const auxFrames = Math.round(sr * auxDur);
    const auxBurst = makeBurst(880, auxFrames, Math.round(sr * 0.04), 0.7, sr);
    const auxBurstUrl = 'blob:offline-aux3-burst';
    setCachedDecodedAudioBuffer(auxBurstUrl, createStereoAudioBuffer(auxBurst, auxBurst, sr));

    const auxDelay = createDefaultDevice('delay');
    auxDelay.params = {
      ...auxDelay.params,
      sync: false,
      timeMs: 140,
      feedback: 0,
      wet: 1.0,
      pingPong: false,
      filterHz: 18000,
    };
    const auxReturnTrack = makeTrack('aux-2', {
      name: 'Aux 3',
      type: 'aux',
      devices: [auxDelay],
      bus: { ...DEFAULT_BUS, outBus: 'master' },
    });
    const makeAuxSendSource = (sendGain: number) =>
      makeTrack('t-src', {
        bus: {
          ...DEFAULT_BUS,
          sends: [{ auxIdx: 2, gain: sendGain, tap: 'post-fader', followPan: true, muted: false }],
        },
        clips: [{ id: 'c-aux', name: 'AuxBurst', url: auxBurstUrl, startTime: 0, offset: 0, duration: auxDur }],
      });

    const auxDry = await makeOfflineEngine(
      baseSession([makeTrack('master'), makeAuxSendSource(0), auxReturnTrack], auxDur, {
        auxBuses: { 2: 'aux-2' },
      }),
    ).renderPcm(['master', 't-src'], auxDur, 0, { sampleRate: sr });
    const auxWet = await makeOfflineEngine(
      baseSession([makeTrack('master'), makeAuxSendSource(1.0), auxReturnTrack], auxDur, {
        auxBuses: { 2: 'aux-2' },
      }),
    ).renderPcm(['master', 't-src'], auxDur, 0, { sampleRate: sr });

    const auxDryTail = measureWindowRms(auxDry.channels[0], 0.135, 0.2, sr);
    const auxWetTail = measureWindowRms(auxWet.channels[0], 0.135, 0.2, sr);
    expect(auxDryTail).toBeLessThan(1e-4);
    expect(auxWetTail).toBeGreaterThan(0.05);

    // 5. Custom Reverb IR (`irBase64` -> `wasm.reverb_load_ir` FFT convolution): impulse at 0.10s vs 0.20s
    const irDur = 0.35;
    const irFrames = Math.round(sr * irDur);
    const irBurst = makeBurst(1000, irFrames, Math.round(sr * 0.025), 0.7, sr);
    const irBurstUrl = 'blob:offline-ir-burst';
    setCachedDecodedAudioBuffer(irBurstUrl, createStereoAudioBuffer(irBurst, irBurst, sr));

    const makeDelayedIrBase64 = (delaySec: number): string => {
      const len = Math.round(sr * 0.26);
      const interleaved = new Float32Array(len * 2);
      const idx = Math.round(delaySec * sr);
      interleaved[idx * 2] = 0.9;
      interleaved[idx * 2 + 1] = 0.9;
      return encodeIrFloat32Base64(interleaved);
    };

    const makeReverbTrack = (irBase64: string) => {
      const rev = createDefaultDevice('reverb');
      rev.params = {
        ...rev.params,
        mode: 1,
        wet: 1.0,
        predelayMs: 0,
        decay: 1.0,
        irName: 'custom-ir.wav',
        irBase64,
        irChannels: 2,
        irSampleRate: sr,
      };
      return makeTrack('t-ir', {
        devices: [rev],
        clips: [{ id: 'c-ir', name: 'IrBurst', url: irBurstUrl, startTime: 0, offset: 0, duration: irDur }],
      });
    };

    const irEarlyOut = await makeOfflineEngine(
      baseSession([makeTrack('master'), makeReverbTrack(makeDelayedIrBase64(0.1))], irDur),
    ).renderPcm(['master', 't-ir'], irDur, 0, { sampleRate: sr });
    const irLateOut = await makeOfflineEngine(
      baseSession([makeTrack('master'), makeReverbTrack(makeDelayedIrBase64(0.2))], irDur),
    ).renderPcm(['master', 't-ir'], irDur, 0, { sampleRate: sr });

    const earlyIn100 = measureWindowRms(irEarlyOut.channels[0], 0.095, 0.145, sr);
    const earlyIn200 = measureWindowRms(irEarlyOut.channels[0], 0.195, 0.245, sr);
    const lateIn100 = measureWindowRms(irLateOut.channels[0], 0.095, 0.145, sr);
    const lateIn200 = measureWindowRms(irLateOut.channels[0], 0.195, 0.245, sr);
    expect(earlyIn100).toBeGreaterThan(0.05);
    expect(earlyIn100).toBeGreaterThan(earlyIn200 * 10);
    expect(lateIn200).toBeGreaterThan(0.05);
    expect(lateIn200).toBeGreaterThan(lateIn100 * 10);
  });

  it('attenuates Group Bus children by exact single-stage -12.0 +/- 0.1 dB under dimSolo (never -24 dB)', async () => {
    const sr = 48000;
    const dur = 0.25;
    const frames = Math.round(sr * dur);
    const tone = makeSine(440, frames, 0.5, sr);
    const childUrl = 'blob:offline-dimsolo-child';
    const silentUrl = 'blob:offline-dimsolo-silent';
    setCachedDecodedAudioBuffer(childUrl, createStereoAudioBuffer(tone, tone, sr));
    setCachedDecodedAudioBuffer(silentUrl, createStereoAudioBuffer(new Float32Array(frames), new Float32Array(frames), sr));

    // Single Group Bus: child -> group1 -> Master, otherTrack soloed
    const child = makeTrack('t-child', {
      bus: { ...DEFAULT_BUS, outBus: 'group1' },
      clips: [{ id: 'c-child', name: 'Child', url: childUrl, startTime: 0, offset: 0, duration: dur }],
    });
    const group1 = makeTrack('group1', {
      name: 'Group 1',
      type: 'stem',
      bus: { ...DEFAULT_BUS, outBus: 'master' },
    });
    const otherSolo = makeTrack('t-other', {
      solo: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: true },
      clips: [{ id: 'c-other', name: 'SilentSolo', url: silentUrl, startTime: 0, offset: 0, duration: dur }],
    });
    const otherNormal = makeTrack('t-other', {
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      clips: [{ id: 'c-other', name: 'SilentSolo', url: silentUrl, startTime: 0, offset: 0, duration: dur }],
    });

    // Graph-level single-stage verification: child gets 1.0, group1 gets DIM_SOLO_GAIN
    const graphEval = resolveAudibleTracks(
      { tracks: [makeTrack('master'), child, group1, otherSolo], duration: dur, dimSolo: true },
      { auditionTrackId: null, auditionLayerIds: null },
      [],
    );
    expect(graphEval.gainScaleByTrack.get('t-child')).toBeCloseTo(1.0, 6);
    expect(graphEval.gainScaleByTrack.get('group1')).toBeCloseTo(DIM_SOLO_GAIN, 6);

    // Real engine.wasm offline bounce measurement: exact -12.0 +/- 0.1 dB (NOT -24 dB!)
    const refOut = await makeOfflineEngine(
      baseSession([makeTrack('master'), child, group1, otherNormal], dur, { dimSolo: false }),
    ).renderPcm(['master', 't-child', 'group1', 't-other'], dur, 0, { sampleRate: sr });
    const dimOut = await makeOfflineEngine(
      baseSession([makeTrack('master'), child, group1, otherSolo], dur, { dimSolo: true }),
    ).renderPcm(['master', 't-child', 'group1', 't-other'], dur, 0, { sampleRate: sr });

    const refRms = measureWindowRms(refOut.channels[0], 0.04, 0.22, sr);
    const dimRms = measureWindowRms(dimOut.channels[0], 0.04, 0.22, sr);
    const attenDb = 20 * Math.log10(Math.max(1e-9, dimRms) / Math.max(1e-9, refRms));
    expect(Math.abs(attenDb - -12.0)).toBeLessThanOrEqual(0.1);

    // Nested Group Bus: child -> group1 -> group2 -> Master must ALSO measure exact -12.0 +/- 0.1 dB!
    const nestedGroup1 = makeTrack('group1', {
      name: 'Group 1',
      type: 'stem',
      bus: { ...DEFAULT_BUS, outBus: 'group2' },
    });
    const nestedGroup2 = makeTrack('group2', {
      name: 'Group 2',
      type: 'stem',
      bus: { ...DEFAULT_BUS, outBus: 'master' },
    });
    const nestedEval = resolveAudibleTracks(
      { tracks: [makeTrack('master'), child, nestedGroup1, nestedGroup2, otherSolo], duration: dur, dimSolo: true },
      { auditionTrackId: null, auditionLayerIds: null },
      [],
    );
    expect(nestedEval.gainScaleByTrack.get('t-child')).toBeCloseTo(1.0, 6);
    expect(nestedEval.gainScaleByTrack.get('group1')).toBeCloseTo(1.0, 6);
    expect(nestedEval.gainScaleByTrack.get('group2')).toBeCloseTo(DIM_SOLO_GAIN, 6);

    const nestedDimOut = await makeOfflineEngine(
      baseSession([makeTrack('master'), child, nestedGroup1, nestedGroup2, otherSolo], dur, { dimSolo: true }),
    ).renderPcm(['master', 't-child', 'group1', 'group2', 't-other'], dur, 0, { sampleRate: sr });
    const nestedRms = measureWindowRms(nestedDimOut.channels[0], 0.04, 0.22, sr);
    const nestedAttenDb = 20 * Math.log10(Math.max(1e-9, nestedRms) / Math.max(1e-9, refRms));
    expect(Math.abs(nestedAttenDb - -12.0)).toBeLessThanOrEqual(0.1);
  });

  it('drives GoniometerCanvas purely from real stereo (L, R) PCM pairs with zero synthetic trig', () => {
    const cx = 100;
    const cy = 50;
    const r = 40;

    // 1. Silence -> centered idle dot (silent: true, empty trace)
    const silence = projectGoniometerPoints(new Float32Array(64), cx, cy, r);
    expect(silence.silent).toBe(true);
    expect(silence.points).toHaveLength(0);

    // 2. Pure mono (L === R) -> exact vertical M-axis trace (every x === cx)
    const monoPairs = new Float32Array(64);
    for (let i = 0; i < 32; i++) {
      const s = Math.sin((2 * Math.PI * i) / 32) * 0.8;
      monoPairs[i * 2] = s;
      monoPairs[i * 2 + 1] = s;
    }
    const monoProj = projectGoniometerPoints(monoPairs, cx, cy, r);
    expect(monoProj.silent).toBe(false);
    expect(monoProj.points).toHaveLength(32);
    for (const pt of monoProj.points) {
      expect(Math.abs(pt.x - cx)).toBeLessThan(1e-6);
    }
    const monoYSpread = Math.max(...monoProj.points.map((p) => p.y)) - Math.min(...monoProj.points.map((p) => p.y));
    expect(monoYSpread).toBeGreaterThan(r);

    // 3. Inverted polarity (L === -R) -> exact horizontal S-axis trace (every y === cy)
    const antiPairs = new Float32Array(64);
    for (let i = 0; i < 32; i++) {
      const s = Math.sin((2 * Math.PI * i) / 32) * 0.8;
      antiPairs[i * 2] = s;
      antiPairs[i * 2 + 1] = -s;
    }
    const antiProj = projectGoniometerPoints(antiPairs, cx, cy, r);
    expect(antiProj.silent).toBe(false);
    for (const pt of antiProj.points) {
      expect(Math.abs(pt.y - cy)).toBeLessThan(1e-6);
    }
    const antiXSpread = Math.max(...antiProj.points.map((p) => p.x)) - Math.min(...antiProj.points.map((p) => p.x));
    expect(antiXSpread).toBeGreaterThan(r);

    // 4. Quadrature stereo -> 2D phase cloud spanning both X and Y axes
    const stereoPairs = new Float32Array(64);
    for (let i = 0; i < 32; i++) {
      const th = (2 * Math.PI * i) / 32;
      stereoPairs[i * 2] = Math.sin(th) * 0.8;
      stereoPairs[i * 2 + 1] = Math.cos(th) * 0.8;
    }
    const stereoProj = projectGoniometerPoints(stereoPairs, cx, cy, r);
    const stereoXSpread = Math.max(...stereoProj.points.map((p) => p.x)) - Math.min(...stereoProj.points.map((p) => p.x));
    const stereoYSpread = Math.max(...stereoProj.points.map((p) => p.y)) - Math.min(...stereoProj.points.map((p) => p.y));
    expect(stereoXSpread).toBeGreaterThan(r * 0.7);
    expect(stereoYSpread).toBeGreaterThan(r * 0.7);

    // 5. Render GoniometerCanvas cleanly on silence and live stereo
    const { rerender } = render(React.createElement(GoniometerCanvas, { corr: 1, xyPairs: new Float32Array(64) }));
    rerender(React.createElement(GoniometerCanvas, { corr: 0.2, xyPairs: stereoPairs }));

    // 6. Source verification: zero fake synthetic trig (`Math.sin`, `Math.cos`, `phaseRef`) in control.tsx
    const controlSrc = fs.readFileSync(path.join(APP_SRC_ROOT, 'components/daw/toolbox/control.tsx'), 'utf8');
    expect(controlSrc.includes('Math.sin')).toBe(false);
    expect(controlSrc.includes('Math.cos')).toBe(false);
    expect(controlSrc.includes('phaseRef')).toBe(false);
  });

  it('creates a dedicated Aux 3-16 return track in Mixer +AUX with zero self-feedback loop', () => {
    const setAuxBusSpy = vi.spyOn(dawEngine, 'setAuxBus').mockImplementation(() => {});
    const setTrackSendSpy = vi.spyOn(dawEngine, 'setTrackSend').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});

    const masterTrack = makeTrack('master', { name: 'Master' });
    const voxTrack = makeTrack('vox-1', { name: 'Vocals', type: 'stem' });
    useDawStore.setState({
      songId: 'song-aux-check',
      tracks: [masterTrack, voxTrack],
      selectedTrackId: 'vox-1',
      mixerRoutingOpen: true,
      auxBuses: {},
    });

    render(React.createElement(Mixer, {}));
    fireEvent.click(screen.getByRole('button', { name: '+AUX' }));

    const state = useDawStore.getState();
    const auxId = state.auxBuses[2];
    expect(auxId).toBe('aux-2');
    expect(auxId).not.toBe('vox-1');

    const auxTrack = state.tracks.find((t) => t.id === 'aux-2');
    expect(auxTrack).toBeDefined();
    expect(auxTrack?.type).toBe('aux');
    expect(auxTrack?.bus?.outBus).toBe('master');

    const updatedVox = state.tracks.find((t) => t.id === 'vox-1');
    expect(updatedVox?.bus?.sends).toEqual(
      expect.arrayContaining([expect.objectContaining({ auxIdx: 2 })]),
    );
    expect(setAuxBusSpy).toHaveBeenCalledWith(2, 'aux-2');
    expect(setTrackSendSpy).toHaveBeenCalledWith('vox-1', expect.objectContaining({ auxIdx: 2 }));
  });

  it('runs $0 local polyphonic ONNX transcription FIRST in Keys and skips remote /transcribe when local succeeds', async () => {
    const sr = 48000;
    const tone = makeSine(440, sr / 4, 0.5, sr);
    const clipBuf = createStereoAudioBuffer(tone, tone, sr);

    const localSpy = vi.spyOn(neuralMod, 'transcribePolyphonicOnnx').mockResolvedValue({
      notes: [
        { id: 'ln-1', midi: 69, pitch: 'A4', startTime: 0, duration: 2, velocity: 0.9 },
        { id: 'ln-2', midi: 73, pitch: 'C#5', startTime: 2, duration: 2, velocity: 0.85 },
      ],
      provider: 'webgpu',
      windowsProcessed: 24,
    });
    const remoteSpy = vi.spyOn(editingClient, 'transcribe').mockResolvedValue({
      notes: [{ midi: 60, pitchName: 'C4', startSec: 0, durationSec: 0.5, velocity: 0.8 }],
    });
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});

    const masterTrack = makeTrack('master', {
      name: 'Master',
      clips: [
        {
          id: 'c-local',
          name: 'Master',
          url: 'https://cdn.test/local-first.wav',
          startTime: 0,
          offset: 0,
          duration: 0.25,
          buffer: clipBuf,
        },
      ],
    });
    const keysTrackInit = makeTrack('keys-1', {
      name: 'Keys',
      type: 'pianoroll',
      instrumentKind: 'keys',
      pianoRollNotes: [],
    });
    useDawStore.setState({
      songId: 'song-local-transcribe',
      bpm: 120,
      timeSignature: [4, 4],
      tracks: [masterTrack, keysTrackInit],
      selectedTrackId: 'master',
    });

    render(React.createElement(Keys, { track: keysTrackInit }));
    fireEvent.click(screen.getByText('OPEN KEYS'));
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe audio to notes' }));

    await waitFor(() => {
      expect(localSpy).toHaveBeenCalledTimes(1);
    });
    expect(remoteSpy).not.toHaveBeenCalled();

    const keysTrack = useDawStore.getState().tracks.find((t) => t.type === 'pianoroll');
    expect(keysTrack?.pianoRollNotes?.map((n) => n.midi)).toEqual([69, 73]);

    // When local ONNX throws, cleanly falls back to remote editingClient.transcribe
    localSpy.mockRejectedValueOnce(new Error('WebGPU unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe audio to notes' }));
    await waitFor(() => {
      expect(remoteSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('emits exact backend Zod midiEventSchema from encodeMidiGuideTrack with audioCodeString undefined', () => {
    const midiTrack = makeTrack('midi-guide-1', {
      name: 'Lead Synth',
      type: 'pianoroll',
      midiNotes: [
        { id: 'n1', midi: 60, pitch: 'C4', startTime: 0, duration: 4, velocity: 0.9 },
        { id: 'n2', midi: 67, pitch: 'G4', startTime: 4, duration: 2, velocity: 0.5 },
      ],
    });

    const encoded = encodeMidiGuideTrack(midiTrack, 120);
    expect(encoded).not.toBeNull();
    expect('audioCodeString' in (encoded as Record<string, unknown>)).toBe(false);
    expect(encoded?.midiEvents).toHaveLength(2);

    for (const ev of encoded!.midiEvents) {
      expect(Number.isInteger(ev.pitch)).toBe(true);
      expect(ev.pitch).toBeGreaterThanOrEqual(0);
      expect(ev.pitch).toBeLessThanOrEqual(127);
      expect(ev.startSec).toBeGreaterThanOrEqual(0);
      expect(ev.endSec).toBeGreaterThan(ev.startSec);
      expect(Number.isInteger(ev.velocity)).toBe(true);
      expect(ev.velocity).toBeGreaterThanOrEqual(1);
      expect(ev.velocity).toBeLessThanOrEqual(127);
      expect(ev.channel).toBe(0);
      expect(ev.trackRole).toBe('Lead Synth');
    }

    const payload = buildPhase6GenerativeFields(
      { midiGuideTrackId: 'midi-guide-1' },
      { tracks: [midiTrack], bpm: 120 },
    );
    expect(payload.audioCodeString).toBeUndefined();
    expect(payload.midiEvents).toEqual(encoded!.midiEvents);
  });

  it('persists promoted TempoMap, MeterMap, Markers, VCA Groups, Global Mod Matrix, Aux 3-16 & Reverb IR across Loro CRDT and Undo/Redo', () => {
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setTempoMap').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncVcaGroups').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncGlobalMods').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAuxBuses').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAuxBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setVcaGain').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setVcaMute').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setModMacro').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'addGlobalModRoute').mockImplementation(() => {});

    const store = useDawStore.getState();
    store.initProject('song-crdt-promote', 'CRDT Parity', 30, 'https://cdn.test/master.wav');
    const revDev = useDawStore.getState().addTrackDevice('master', 'reverb');
    const irB64 = encodeIrFloat32Base64(new Float32Array([0.5, 0.5, 0.25, 0.25]));
    useDawStore.getState().updateTrackDevice('master', revDev.id, {
      params: { mode: 1, irName: 'hall.wav', irBase64: irB64, irChannels: 2, irSampleRate: 48000 },
    });

    useDawStore.getState().pushHistory();
    useDawStore.getState().setTempoMap([
      { beat: 0, bpm: 120, curve: 0 },
      { beat: 16, bpm: 142, curve: 0.5 },
    ]);
    useDawStore.getState().setMeterMap([
      { bar: 0, num: 4, den: 4 },
      { bar: 8, num: 7, den: 8 },
    ]);
    useDawStore.getState().setMarkers([{ id: 'mk-1', timeSec: 4.5, label: 'Drop' }]);
    useDawStore.getState().setVcaGain(1, 0.65);
    useDawStore.getState().setVcaMute(1, true);
    useDawStore.getState().setModMacro(0, 0.72);
    useDawStore.getState().addGlobalModRoute({
      id: 'gr-1',
      srcId: 0,
      targetTrackId: 'master',
      targetDeviceId: revDev.id,
      deviceKind: 'reverb',
      targetParam: 'wet',
      depth: 0.4,
      bipolar: false,
    });
    const auxTrack = useDawStore.getState().ensureDynamicAuxTrack(3);
    expect(auxTrack.id).toBe('aux-3');

    syncStoreToLoro('local:test-promote', true);
    const snapshot = dawDoc.exportLoroSnapshot();

    // Reset store & reload purely from Loro snapshot
    useDawStore.getState().resetDaw();
    dawDoc.reset();
    dawDoc.importLoroBytes(snapshot);
    hydrateStoreFromLoro(dawDoc, { recordHistory: false });

    const reloaded = useDawStore.getState();
    expect(reloaded.tempoMap).toEqual([
      { beat: 0, bpm: 120, curve: 0 },
      { beat: 16, bpm: 142, curve: 0.5 },
    ]);
    expect(reloaded.meterMap).toEqual([
      { bar: 0, num: 4, den: 4 },
      { bar: 8, num: 7, den: 8 },
    ]);
    expect(reloaded.markers).toEqual([{ id: 'mk-1', timeSec: 4.5, label: 'Drop' }]);
    expect(reloaded.vcaGroups[1]).toEqual(expect.objectContaining({ gain: 0.65, muted: true }));
    expect(reloaded.modMacros[0]).toBeCloseTo(0.72, 4);
    expect(reloaded.globalModRoutes).toHaveLength(1);
    expect(reloaded.globalModRoutes[0].targetParam).toBe('wet');
    expect(reloaded.auxBuses[3]).toBe('aux-3');
    const reloadedRev = reloaded.tracks.find((t) => t.id === 'master')?.devices?.find((d) => d.kind === 'reverb');
    expect(reloadedRev?.params.irBase64).toBe(irB64);

    // Undo/Redo restores promoted state cleanly
    useDawStore.getState().pushHistory();
    useDawStore.getState().setVcaGain(1, 0.25);
    useDawStore.getState().setVcaMute(1, false);
    useDawStore.getState().setModMacro(0, 0.1);
    expect(useDawStore.getState().vcaGroups[1].gain).toBeCloseTo(0.25, 4);
    expect(useDawStore.getState().revertLastChange()).toBe(true);
    expect(useDawStore.getState().vcaGroups[1].gain).toBeCloseTo(0.65, 4);
    expect(useDawStore.getState().modMacros[0]).toBeCloseTo(0.72, 4);
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().vcaGroups[1].gain).toBeCloseTo(0.25, 4);
    expect(useDawStore.getState().modMacros[0]).toBeCloseTo(0.1, 4);
  });

  it('delivers zero-bleed wet return when soloing Extra Aux Bus (auxBuses[2]) across live graph, offline renderPcm, and acoustic diff', async () => {
    const sr = 48000;
    const dur = 0.55;
    const frames = Math.round(sr * dur);
    const burst = makeBurst(440, frames, Math.round(sr * 0.05), 0.7, sr);
    const burstBuf = createStereoAudioBuffer(burst, burst, sr);

    // 200ms delayed impulse Reverb IR so dry (0..120ms) and wet return (200..320ms) separate cleanly
    const delaySamples = Math.round(sr * 0.2);
    const ir = new Float32Array(delaySamples + 128);
    ir[delaySamples] = 1.0;
    const irBase64 = encodeIrFloat32Base64(ir);

    const revDev = {
      ...createDefaultDevice('reverb', 0),
      id: 'aux3-rev',
      enabled: true,
      bypassed: false,
      params: { mode: 1, wet: 1.0, decay: 1.5, irBase64, irChannels: 1, irSampleRate: sr },
    };

    const masterTrack = makeTrack('master', { clips: [] });
    const srcTrack = makeTrack('t-src', {
      bus: {
        ...DEFAULT_BUS,
        sends: [{ auxIdx: 2, gain: 0.85, pan: 0, tap: 'post-fader', followPan: true, muted: false }],
      },
      clips: [{ id: 'c-src', name: 'Burst', url: 'https://cdn.test/aux3-burst.wav', startTime: 0, offset: 0, duration: dur, buffer: burstBuf }],
    });
    const aux3SoloTrack = makeTrack('aux-3', {
      solo: true,
      mixer: { volume: 1, pan: 0, muted: false, solo: true },
      devices: [revDev],
      clips: [],
    });
    const session = baseSession([masterTrack, srcTrack, aux3SoloTrack], dur, {
      auxBuses: { 2: 'aux-3' },
    });

    // 1. Live graph audibility: aux-3 gets real WASM solo=true, feeding t-src stays unmuted with solo=false
    const liveAud = resolveAudibleTracks(session, { auditionTrackId: null, auditionLayerIds: null });
    expect(liveAud.wasmSoloByTrack.get('aux-3')).toBe(true);
    expect(liveAud.mutedByTrack.get('aux-3')).toBe(false);
    expect(liveAud.mutedByTrack.get('t-src')).toBe(false);
    expect(liveAud.wasmSoloByTrack.get('t-src')).toBe(false);
    expect(liveAud.auxFeedIds.has('t-src')).toBe(true);
    expect(liveAud.masterMutedForOriginals).toBe(true);

    // 2. Offline renderPcm (both full target list and isolated ['aux-3'] target list)
    const offFull = await makeOfflineEngine(session).renderPcm(['master', 't-src', 'aux-3'], dur, 0, {
      sampleRate: sr,
    });
    const offSoloOnly = await makeOfflineEngine(session).renderPcm(['aux-3'], dur, 0, {
      sampleRate: sr,
    });
    for (const rendered of [offFull, offSoloOnly]) {
      const dryRms = measureWindowRms(rendered.channels[0], 0.0, 0.12, sr);
      const wetRms = measureWindowRms(rendered.channels[0], 0.2, 0.32, sr);
      expect(dryRms).toBeLessThan(1e-6);
      expect(wetRms).toBeGreaterThan(0.05);
    }

    // 3. Acoustic Diff renderer parity
    const diffOut = await defaultBounceBranchRenderer(session, { sampleRate: sr, maxSec: dur });
    const diffDryRms = measureWindowRms(diffOut.channels[0], 0.0, 0.12, sr);
    const diffWetRms = measureWindowRms(diffOut.channels[0], 0.2, 0.32, sr);
    expect(diffDryRms).toBeLessThan(1e-6);
    expect(diffWetRms).toBeGreaterThan(0.05);
  });

  it('enforces offline Master-bus parity (Master mute silence & monoMaster Side cancellation) regardless of exportTargetIds', async () => {
    const sr = 48000;
    const dur = 0.25;
    const frames = Math.round(sr * dur);
    const mid = makeSine(440, frames, 0.35, sr);
    const side = makeSine(1000, frames, 0.35, sr);
    const msL = new Float32Array(frames);
    const msR = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      msL[i] = mid[i] + side[i];
      msR[i] = mid[i] - side[i];
    }
    const msBuf = createStereoAudioBuffer(msL, msR, sr);

    const mutedMaster = makeTrack('master', {
      muted: true,
      mixer: { volume: 1, pan: 0, muted: true, solo: false },
      clips: [],
    });
    const unmutedMaster = makeTrack('master', {
      muted: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      clips: [],
    });
    const vocalTrack = makeTrack('t-voc', {
      name: 'Vocals',
      clips: [{ id: 'c-voc', name: 'MS', url: 'https://cdn.test/ms-voc.wav', startTime: 0, offset: 0, duration: dur, buffer: msBuf }],
    });
    const instTrack = makeTrack('t-inst', {
      name: 'Drums',
      clips: [{ id: 'c-inst', name: 'MS', url: 'https://cdn.test/ms-inst.wav', startTime: 0, offset: 0, duration: dur, buffer: msBuf }],
    });

    // export.tsx target selection never drops muted 'master' on mixdown / full pass
    expect(resolveExportTargetIds([mutedMaster, vocalTrack], 'mix')).toEqual(['master', 't-voc']);
    expect(resolveDeliveryPassTargetIds([mutedMaster, vocalTrack, instTrack], 'full')).toEqual([
      'master',
      't-voc',
      't-inst',
    ]);
    expect(resolveDeliveryPassTargetIds([unmutedMaster, vocalTrack, instTrack], 'acapella')).toEqual(['t-voc']);
    expect(resolveDeliveryPassTargetIds([unmutedMaster, vocalTrack, instTrack], 'instrumental')).toEqual(['t-inst']);

    // Muted Master renders exact silence even when exportTargetIds omits 'master'
    const mutedOut = await makeOfflineEngine(
      baseSession([mutedMaster, vocalTrack], dur, { monoMaster: true }),
    ).renderPcm(['t-voc'], dur, 0, { sampleRate: sr, allowSilence: true });
    expect(measureWindowRms(mutedOut.channels[0], 0.02, 0.22, sr)).toBeLessThan(1e-6);
    expect(measureWindowRms(mutedOut.channels[1], 0.02, 0.22, sr)).toBeLessThan(1e-6);

    // Unmuted Master with monoMaster=true collapses Side 1 kHz to < -180 dBFS even when exportTargetIds omits 'master'
    const monoSubmix = await makeOfflineEngine(
      baseSession([unmutedMaster, vocalTrack], dur, { monoMaster: true }),
    ).renderPcm(['t-voc'], dur, 0, { sampleRate: sr });
    const diffSide = new Float32Array(monoSubmix.channels[0].length);
    for (let i = 0; i < diffSide.length; i++) {
      diffSide[i] = 0.5 * (monoSubmix.channels[0][i] - monoSubmix.channels[1][i]);
    }
    const midRms = measureWindowRms(monoSubmix.channels[0], 0.02, 0.22, sr);
    const sideRms = measureWindowRms(diffSide, 0.02, 0.22, sr);
    // Measure exact 1 kHz Side tone bin amplitude (matching Phase A -180 dBFS Side rejection gate)
    const measureToneDb = (buf: Float32Array, freqHz: number, startSec: number, endSec: number) => {
      const s0 = Math.round(startSec * sr);
      const s1 = Math.min(buf.length, Math.round(endSec * sr));
      let re = 0;
      let im = 0;
      const n = Math.max(1, s1 - s0);
      for (let i = s0; i < s1; i++) {
        const ph = (2 * Math.PI * freqHz * i) / sr;
        re += buf[i] * Math.cos(ph);
        im += buf[i] * Math.sin(ph);
      }
      const mag = (Math.SQRT2 * Math.hypot(re, im)) / n;
      return mag > 1e-12 ? 20 * Math.log10(mag) : -240;
    };
    expect(midRms).toBeGreaterThan(0.1);
    expect(sideRms).toBeLessThan(1e-7);
    expect(measureToneDb(diffSide, 1000, 0.05, 0.22)).toBeLessThan(-180);

    // Even with no 'master' track entry in state.tracks, monoMaster=true collapses Track 0 Side 1 kHz to < -180 dBFS
    const noMasterTrackOut = await makeOfflineEngine(
      baseSession([vocalTrack], dur, { monoMaster: true }),
    ).renderPcm(['t-voc'], dur, 0, { sampleRate: sr });
    const diffSideNoMaster = new Float32Array(noMasterTrackOut.channels[0].length);
    for (let i = 0; i < diffSideNoMaster.length; i++) {
      diffSideNoMaster[i] = 0.5 * (noMasterTrackOut.channels[0][i] - noMasterTrackOut.channels[1][i]);
    }
    expect(measureWindowRms(diffSideNoMaster, 0.02, 0.22, sr)).toBeLessThan(1e-7);
    expect(measureToneDb(diffSideNoMaster, 1000, 0.05, 0.22)).toBeLessThan(-180);
  });

  it('renders non-silent Acoustic Diff audio for synth.wasm, Drums, Strudel, spatial:* Orbit automation, and WCLAP automation', async () => {
    const sr = 48000;
    const dur = 0.6;
    const frames = Math.round(sr * dur);

    // 1. synth.wasm Piano Roll chord edit (C4+G4 -> E4+G4), zero audio clips
    const makeSynthBranch = (rootMidi: number, rootPitch: string) =>
      baseSession(
        [
          makeTrack('master', { clips: [] }),
          makeTrack('keys-1', {
            type: 'pianoroll',
            instrumentKind: 'keys',
            devices: [{ ...createSynthDevice('sawtooth'), id: 'd-synth' }],
            pianoRollNotes: [
              { id: 'n1', pitch: rootPitch, midi: rootMidi, startTime: 0, duration: 2, velocity: 0.85 },
              { id: 'n2', pitch: 'G4', midi: 67, startTime: 0, duration: 2, velocity: 0.85 },
            ],
            clips: [],
          }),
        ],
        dur,
      );
    const synthDiff = await computeAcousticBranchDiff({
      stateA: makeSynthBranch(60, 'C4'),
      stateB: makeSynthBranch(64, 'E4'),
      sampleRate: sr,
      maxSec: dur,
    });
    expect(measureWindowRms(synthDiff.audioA[0], 0.02, 0.3, sr)).toBeGreaterThan(0.01);
    expect(measureWindowRms(synthDiff.audioB[0], 0.02, 0.3, sr)).toBeGreaterThan(0.01);
    expect(synthDiff.rmsDeltaDb).toBeGreaterThan(-45);

    // 2. Drum Sequencer edit (kick vs kick+snare), zero audio clips
    const makeDrumBranch = (snareOn: boolean) =>
      baseSession(
        [
          makeTrack('master', { clips: [] }),
          makeTrack('drums-1', {
            type: 'sequencer',
            instrumentKind: 'drums',
            devices: [createDefaultDevice('drums', 0)],
            drumPattern: [
              {
                name: 'Kick',
                steps: [true, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
                velocity: new Array(16).fill(0.9),
              },
              {
                name: 'Snare',
                steps: [false, false, snareOn, false, false, false, false, false, false, false, false, false, false, false, false, false],
                velocity: new Array(16).fill(0.9),
              },
            ],
            clips: [],
          }),
        ],
        dur,
      );
    const drumDiff = await computeAcousticBranchDiff({
      stateA: makeDrumBranch(false),
      stateB: makeDrumBranch(true),
      sampleRate: sr,
      maxSec: dur,
    });
    expect(measureWindowRms(drumDiff.audioA[0], 0.0, 0.35, sr)).toBeGreaterThan(0.01);
    expect(drumDiff.rmsDeltaDb).toBeGreaterThan(-45);

    // 3. Strudel Pattern Code edit, zero audio clips
    const makeStrudelBranch = (code: string) =>
      baseSession(
        [
          makeTrack('master', { clips: [] }),
          makeTrack('code-1', {
            type: 'strudel',
            instrumentKind: 'pattern',
            patternCode: code,
            clips: [],
          }),
        ],
        dur,
      );
    const strudelDiff = await computeAcousticBranchDiff({
      stateA: makeStrudelBranch('s("bd ~ ~ ~")'),
      stateB: makeStrudelBranch('s("bd sd hh cp")'),
      sampleRate: sr,
      maxSec: dur,
    });
    expect(measureWindowRms(strudelDiff.audioB[0], 0.0, 0.5, sr)).toBeGreaterThan(0.01);
    expect(strudelDiff.rmsDeltaDb).toBeGreaterThan(-45);

    // 4. spatial:azimuth automation + WCLAP numeric param automation on a clip
    const sig = makeSine(880, frames, 0.4, sr);
    const sigBuf = createStereoAudioBuffer(sig, sig, sr);
    const makeSpatialWclapBranch = (azNorm: number, mtransNorm: number) =>
      baseSession(
        [
          makeTrack('master', { clips: [] }),
          makeTrack('t-sp', {
            spatial: { ...DEFAULT_SPATIAL, enabled: true, azimuth: 0, elevation: 0, distance: 1 },
            devices: [
              {
                id: 'd-mtrans',
                kind: 'wclap',
                pluginId: 'space.rawchunks.mtrans',
                name: 'Multi-Band Transient',
                enabled: true,
                bypassed: false,
                params: { '0': 0 },
              },
            ],
            clips: [{ id: 'c-sp', name: 'Tone', url: 'https://cdn.test/sp-auto.wav', startTime: 0, offset: 0, duration: dur, buffer: sigBuf }],
          }),
        ],
        dur,
        {
          automationLanes: [
            {
              id: 'auto-az',
              trackId: 't-sp',
              param: 'spatial:azimuth',
              points: [
                { time: 0, value: azNorm },
                { time: dur, value: azNorm },
              ],
            },
            {
              id: 'auto-wclap',
              trackId: 't-sp',
              param: 'device:d-mtrans:0',
              deviceId: 'd-mtrans',
              paramKey: '0',
              points: [
                { time: 0, value: mtransNorm },
                { time: dur, value: mtransNorm },
              ],
            },
          ],
        },
      );
    const spDiff = await computeAcousticBranchDiff({
      stateA: makeSpatialWclapBranch(0.25, 0.1),
      stateB: makeSpatialWclapBranch(0.75, 0.9),
      sampleRate: sr,
      maxSec: dur,
    });
    expect(spDiff.rmsDeltaDb).toBeGreaterThan(-45);
  });

  it('mints a fresh unique numericPeerId on every DawDoc.reset() so reset+rejoin never triggers Loro duplicate op-id errors', () => {
    const doc = new DawDoc('peer-reset-test');
    const id0 = doc.numericPeerId;
    doc.syncFromProjectState({ songId: 's-1', bpm: 120, tracks: [] });
    const upd0 = doc.exportLoroSnapshot();

    const remote = new DawDoc('peer-remote-receiver');
    expect(() => remote.importLoroBytes(upd0)).not.toThrow();

    // Reset + rejoin room snapshot -> fresh PeerID edits causally after upd0 without duplicate op-id error
    doc.reset();
    const id1 = doc.numericPeerId;
    expect(id1).not.toBe(id0);
    expect(doc.loro.peerIdStr).toBe(id1);
    expect(() => doc.importLoroBytes(remote.exportLoroSnapshot())).not.toThrow();
    doc.syncFromProjectState({ songId: 's-1', bpm: 128, tracks: [] });
    const upd1 = doc.exportLoroSnapshot();

    doc.reset();
    const id2 = doc.numericPeerId;
    expect(id2).not.toBe(id1);
    expect(id2).not.toBe(id0);
    expect(doc.loro.peerIdStr).toBe(id2);

    expect(() => remote.importLoroBytes(upd1)).not.toThrow();
    expect(remote.extractProjectState().bpm).toBe(128);
    doc.dispose();
    remote.dispose();
  });

  it('exposes real modulatable .wclap manifest parameters in ModulateBar even when device.params is empty', async () => {
    const shelf = await fetchPluginShelf();
    expect(shelf.length).toBe(13);
    const mtransManifest = wclapHost.getManifest('space.rawchunks.mtrans');
    expect(mtransManifest).toBeDefined();
    expect(mtransManifest!.params.length).toBeGreaterThan(0);

    const track = makeTrack('t-mod-wclap', {
      devices: [
        {
          id: 'dev-mtrans-fresh',
          kind: 'wclap',
          pluginId: 'space.rawchunks.mtrans',
          name: 'Multi-Band Transient',
          enabled: true,
          bypassed: false,
          params: {},
        },
      ],
    });
    useDawStore.setState({ tracks: [track], globalModRoutes: [] });

    render(React.createElement(ModulateBar, { track, expanded: true }));

    const paramSelect = screen.getByLabelText('Modulation target parameter') as HTMLSelectElement;
    await waitFor(() => {
      expect(paramSelect.disabled).toBe(false);
    });
    const optionTexts = Array.from(paramSelect.options).map((o) => o.textContent ?? '');
    expect(optionTexts).not.toContain('No params');
    const firstNonReadonly = mtransManifest!.params.find((p) => !p.readonly)!;
    expect(optionTexts).toContain(firstNonReadonly.name);
    expect(paramSelect.value).toBe(String(firstNonReadonly.id));

    fireEvent.click(screen.getByRole('button', { name: 'ROUTE' }));
    const routes = useDawStore.getState().globalModRoutes;
    expect(routes).toHaveLength(1);
    expect(routes[0].targetDeviceId).toBe('dev-mtrans-fresh');
    expect(routes[0].targetParam).toBe(String(firstNonReadonly.id));
  });

  it('has 0 legacy masterEq references anywhere under app/src/', () => {
    const files = walkSourceFiles(APP_SRC_ROOT);
    const hits: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('masterEq')) {
        hits.push(path.relative(APP_SRC_ROOT, file));
      }
    }
    expect(hits).toEqual([]);
  });
});
