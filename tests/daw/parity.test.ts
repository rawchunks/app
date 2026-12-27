// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  SPEC_MAX_HZ,
  SPEC_MIN_HZ,
  hzToYRatio,
  yRatioToHz,
} from '@/components/daw/clip/stage';
import { isSeparableExtract, resolveComposerCredits, resolveEditCredits } from '@/lib/daw/pricing';
import { Drums, DRUM_OUT_OPTIONS } from '@/components/daw/toolbox/drums';
import { api } from '@/lib/api/client';
import { isolateStems } from '@/lib/api/editing';
import { UnpaidError } from '@/lib/api/stream';
import { assistantClient } from '@/lib/daw/client';
import { syncEditorLyrics } from '@/lib/lyrics/api';
import { dawEngine } from '@/lib/daw/engine';
import {
  DRUM_OUT_BUS_MAP,
  encodeDeviceParams,
  normalizeDeviceParam,
  scaleDeviceAutomationPoint,
} from '@/lib/daw/host';
import { HZ_MAX, HZ_MIN } from '@/lib/daw/render/gl';
import { createGoniometerState, renderGoniometer } from '@/lib/daw/render/meter';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_SPATIAL,
  FORMANT_PLUGIN_ID,
  SPLIT_PLUGIN_ID,
  SYNTH_WAVE_PRESETS,
  createDefaultAuxReturns,
  isMasterLocallyModified,
} from '@/lib/daw/types';
import { allocClapHost, probeWclapModule } from '@/lib/daw/wclap';

const APP_ROOT = path.resolve(import.meta.dirname, '../..');

describe('Phase 0 Production Headers, Licensing, ABI, Render & Store Parity', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAutomationLane').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'clearAutomation').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMetronome').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setRecordArm').mockImplementation(() => {});
  });

  afterEach(() => {
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('enforces CORP asset headers + global SPA Document-Isolation-Policy without COOP in vercel.json, removes TONE_SILENCE_LOGGING, and ships @rawchunks/dsp@0.5.0 with 23 permissive-SPDX plugins & budget-checked WASM/HRIR', () => {
    const vercel = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'vercel.json'), 'utf8')) as {
      headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const headers = vercel.headers ?? [];
    const assetsRule = headers.find((h) => h.source === '/assets/(.*)');
    const editorRule = headers.find((h) => h.source === '/editor(.*)');
    const spaRule = headers.find((h) => h.source === '/(.*)');

    expect(assetsRule?.headers).toContainEqual({
      key: 'Cross-Origin-Resource-Policy',
      value: 'cross-origin',
    });
    expect(editorRule?.headers).toContainEqual({
      key: 'Document-Isolation-Policy',
      value: 'isolate-and-credentialless',
    });
    expect(spaRule?.headers.some((x) => x.key === 'Document-Isolation-Policy')).toBe(false);
    // Must NEVER inject COOP (preserves OAuth popups) and scopes DIP strictly to /editor(.*)
    const allHeaderKeys = headers.flatMap((h) => h.headers.map((x) => x.key.toLowerCase()));
    expect(allHeaderKeys).not.toContain('cross-origin-opener-policy');

    const indexHtml = fs.readFileSync(path.join(APP_ROOT, 'index.html'), 'utf8');
    expect(indexHtml).not.toContain('TONE_SILENCE_LOGGING');

    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@mediabunny/mp3-encoder']).toBeUndefined();
    expect(pkg.devDependencies['@mediabunny/mp3-encoder']).toBeUndefined();
    expect(typeof pkg.dependencies['@rawchunks/dsp']).toBe('string');
    expect(Object.values(pkg.dependencies).some((v) => v.startsWith('file:'))).toBe(false);

    const lock = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, { version?: string }>;
    };
    const lockedDspVersion = lock.packages?.['node_modules/@rawchunks/dsp']?.version;
    expect(typeof lockedDspVersion).toBe('string');
    expect(lockedDspVersion!.split('.')).toHaveLength(3);

    const dspDir = path.join(APP_ROOT, 'node_modules/@rawchunks/dsp');
    const dspPkg = JSON.parse(fs.readFileSync(path.join(dspDir, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(dspPkg.version).toBe('0.5.0');
    expect(fs.existsSync(path.join(dspDir, 'THIRD_PARTY_NOTICES.md'))).toBe(true);

    const shelf = JSON.parse(
      fs.readFileSync(path.join(dspDir, 'dist/shelf.json'), 'utf8'),
    ) as {
      version?: string;
      assets?: {
        hrir?: { path?: string; blake3?: string };
        amp?: { path?: string; blake3?: string };
        denoise?: { path?: string; blake3?: string };
      };
      plugins: Array<{
        id: string;
        license?: string;
        moduleWasmUrl?: string;
        params?: Array<{
          id: number;
          name: string;
          min: number;
          max: number;
          default: number;
          labels?: string[];
        }>;
      }>;
    };
    expect(shelf.version).toBe(dspPkg.version);
    expect(shelf.plugins).toHaveLength(23);
    const pluginIds = shelf.plugins.map((p) => p.id);
    expect(pluginIds).toContain(SPLIT_PLUGIN_ID);
    expect(pluginIds).toContain(FORMANT_PLUGIN_ID);
    const allowedLicenses = new Set([
      'MIT',
      'MIT AND CC-BY-4.0',
      'MIT AND BSD-3-Clause',
      'MIT AND BSD-3-Clause-Clear AND AOM-Patent-1.0',
    ]);
    expect(
      shelf.plugins.every((p) => typeof p.license === 'string' && allowedLicenses.has(p.license)),
    ).toBe(true);

    const isHex64 = (s: string | undefined): boolean => {
      if (typeof s !== 'string' || s.length !== 64) return false;
      for (let i = 0; i < 64; i++) {
        const c = s.charCodeAt(i);
        const ok = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
        if (!ok) return false;
      }
      return true;
    };
    expect(isHex64(shelf.assets?.hrir?.blake3)).toBe(true);
    expect(isHex64(shelf.assets?.amp?.blake3)).toBe(true);
    expect(isHex64(shelf.assets?.denoise?.blake3)).toBe(true);

    const engineBytes = fs.statSync(path.join(dspDir, 'dist/engine.wasm')).size;
    const spaceBytes = fs.statSync(path.join(dspDir, 'dist/plugins/space.wasm')).size;
    const hrirBytes = fs.statSync(path.join(dspDir, 'dist/assets/hrir.bin')).size;
    const ampBinBytes = fs.statSync(path.join(dspDir, 'dist/assets/amp.bin')).size;
    const denoiseBinBytes = fs.statSync(path.join(dspDir, 'dist/assets/denoise.bin')).size;
    expect(engineBytes).toBeLessThan(2.0 * 1024 * 1024);
    expect(spaceBytes).toBeLessThan(150 * 1024);
    expect(hrirBytes).toBeGreaterThan(50 * 1024);
    expect(ampBinBytes).toBeGreaterThan(1024);
    expect(denoiseBinBytes).toBeGreaterThan(1024);

    // Every one of the 23 .wclap plugins must stay <= 220 KiB
    const pluginDir = path.join(dspDir, 'dist/plugins');
    const wasmFiles = fs.readdirSync(pluginDir).filter((f) => f.endsWith('.wasm'));
    expect(wasmFiles).toHaveLength(23);
    for (const file of wasmFiles) {
      const sz = fs.statSync(path.join(pluginDir, file)).size;
      expect(sz).toBeLessThanOrEqual(220 * 1024);
    }
  });

  it('allocates a full 48-byte zeroed clap_host_t and isolates wclap wrapper params from numeric CLAP IDs', () => {
    const mem = new WebAssembly.Memory({ initial: 1 });
    // Poison memory before allocation to prove zero-fill across all 48 bytes (including tail 44..47)
    new Uint8Array(mem.buffer, 256, 128).fill(0xaa);
    const allocSizes: number[] = [];
    let cursor = 256;
    const alloc = (size: number) => {
      allocSizes.push(size);
      const ptr = cursor;
      cursor += (size + 7) & ~7;
      return ptr;
    };
    const hostPtr = allocClapHost(mem, alloc);
    expect(hostPtr).toBe(256);
    expect(allocSizes[0]).toBe(48);

    const dv = new DataView(mem.buffer);
    expect(dv.getUint32(hostPtr + 0, true)).toBe(1);
    expect(dv.getUint32(hostPtr + 4, true)).toBe(2);
    expect(dv.getUint32(hostPtr + 8, true)).toBe(11);
    // Name/vendor pointers written at +16 and +20; all other bytes (12..15, 24..47 incl. request_callback) zeroed!
    expect(dv.getUint32(hostPtr + 12, true)).toBe(0);
    expect(dv.getUint32(hostPtr + 16, true)).toBeGreaterThan(256);
    expect(dv.getUint32(hostPtr + 20, true)).toBeGreaterThan(256);
    for (let off = 24; off < 48; off++) {
      expect(dv.getUint8(hostPtr + off)).toBe(0);
    }

    // encodeDeviceParams('wclap', ...) emits ONLY wrapMix->0 and wrapOutputDb->1, never numeric CLAP IDs
    const encoded = encodeDeviceParams('wclap', {
      0: -24,
      1: 8,
      2: 10,
      5: 1,
      mix: 0.25,
      wrapMix: 0.75,
      wrapOutputDb: -1.5,
    });
    expect(encoded).toEqual({ 0: 0.75, 1: -1.5 });
  });

  it('aligns spectral Y-axis range to 20..20000 Hz across WebGL/WebGPU renderer and spectral stage', () => {
    expect(HZ_MIN).toBe(20);
    expect(HZ_MAX).toBe(20000);
    expect(SPEC_MIN_HZ).toBe(HZ_MIN);
    expect(SPEC_MAX_HZ).toBe(HZ_MAX);

    expect(yRatioToHz(1)).toBeCloseTo(20, 3);
    expect(yRatioToHz(0)).toBeCloseTo(20000, 1);
    expect(yRatioToHz(hzToYRatio(1000))).toBeCloseTo(1000, 1);
    expect(yRatioToHz(hzToYRatio(440))).toBeCloseTo(440, 1);
  });

  it('plots pure Left to the left of center (-X) and pure Right to the right of center (+X) on Goniometer', () => {
    const drawCoords = (l: number, r: number): Array<{ x: number; y: number }> => {
      const coords: Array<{ x: number; y: number }> = [];
      const canvas = document.createElement('canvas');
      canvas.width = 200;
      canvas.height = 160;
      Object.defineProperty(canvas, 'clientWidth', { value: 200, configurable: true });
      Object.defineProperty(canvas, 'clientHeight', { value: 160, configurable: true });
      const noop = () => {};
      const ctx = {
        save: noop,
        restore: noop,
        scale: noop,
        clearRect: noop,
        fillRect: (x: number, y: number, w: number, h: number) => {
          // Point dots are 2x2 rects
          if (w <= 3 && h <= 3) coords.push({ x, y });
        },
        strokeRect: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        arc: noop,
        fill: noop,
        stroke: noop,
        setLineDash: noop,
        fillText: noop,
        fillStyle: '#000',
        strokeStyle: '#000',
        lineWidth: 1,
        font: '10px monospace',
        textAlign: 'left',
      } as unknown as CanvasRenderingContext2D;
      vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);

      const state = createGoniometerState(8);
      const xy = new Float32Array([l, r, l, r]);
      renderGoniometer(canvas, { xyPairs: xy, correlation: 0, lra: 4, state });
      return coords;
    };

    const cx = 100;
    const leftPts = drawCoords(1.0, 0.0);
    const rightPts = drawCoords(0.0, 1.0);
    expect(leftPts.length).toBeGreaterThan(0);
    expect(rightPts.length).toBeGreaterThan(0);
    expect(leftPts.every((p) => p.x < cx - 10)).toBe(true);
    expect(rightPts.every((p) => p.x > cx + 10)).toBe(true);
  });

  it('captures unity automation at 0.5 (not +3.74 dB), normalizes/unscales device params, and purges automation on removeTrack', () => {
    const store = useDawStore.getState();
    store.initProject('song-auto', 'Auto Test', 30, 'https://cdn.test/m.wav');
    const filtDev = store.addTrackDevice('master', 'filter');
    store.updateTrackDevice('master', filtDev.id, {
      params: { cutoff: 10010, resonance: 5 },
    });

    store.captureAutomationSnapshot('master', 4.0);
    const volPt = useDawStore
      .getState()
      .automationLanes.find((l) => l.trackId === 'master' && l.param === 'volume')
      ?.points.find((p) => Math.abs(p.time - 4.0) < 0.01);
    expect(volPt?.value).toBeCloseTo(0.5, 6);

    const devPt = useDawStore
      .getState()
      .automationLanes.find((l) => l.trackId === 'master' && l.param === `device:${filtDev.id}:cutoff`)
      ?.points.find((p) => Math.abs(p.time - 4.0) < 0.01);
    expect(devPt).toBeDefined();
    expect(devPt!.value).toBeCloseTo(normalizeDeviceParam('filter', 'cutoff', 10010), 6);
    expect(devPt!.value).toBeGreaterThan(0.45);
    expect(devPt!.value).toBeLessThan(0.55);
    expect(scaleDeviceAutomationPoint('filter', 'cutoff', devPt!.value)).toBeCloseTo(10010, 1);

    // Adding a track + automation lane, then removing track must purge lane + call clearAutomation
    const addedTrack = useDawStore.getState().addInstrumentTrack('keys', 'Temp Keys');
    useDawStore.getState().captureAutomationSnapshot(addedTrack.id, 1.0);
    expect(useDawStore.getState().automationLanes.some((l) => l.trackId === addedTrack.id)).toBe(true);

    const clearSpy = vi.spyOn(dawEngine, 'clearAutomation');
    useDawStore.getState().removeTrack(addedTrack.id);
    expect(useDawStore.getState().automationLanes.some((l) => l.trackId === addedTrack.id)).toBe(false);
    expect(clearSpy).toHaveBeenCalledWith(addedTrack.id);
  });

  it('hydrates synthTracks BEFORE trackEdits, syncs bpm/auxReturns/metronome/monoMaster, and resets master devices/bus/spatial', () => {
    const store = useDawStore.getState();
    store.initProject('song-wip', 'WIP Order Test', 45, 'https://cdn.test/m.wav');

    const bpmSpy = vi.spyOn(dawEngine, 'setBpm');
    const auxSpy = vi.spyOn(dawEngine, 'syncAuxReturns');
    const metroSpy = vi.spyOn(dawEngine, 'setMetronome');
    const monitorSpy = vi.spyOn(dawEngine, 'setMonitorState');
    const devSpy = vi.spyOn(dawEngine, 'updateTrackDevices');

    const customAux = createDefaultAuxReturns();
    customAux.a.gainDb = -3.5;

    useDawStore.getState().hydrateWipSnapshot({
      songId: 'song-wip',
      bpm: 138,
      auxReturns: customAux,
      metronomeEnabled: true,
      monoMaster: true,
      synthTracks: [
        {
          id: 'inst-keys-1',
          name: 'Keys',
          type: 'pianoroll',
          instrumentKind: 'keys',
          color: '#00ccff',
          volume: 1.0,
          pan: 0,
          pianoRollNotes: [{ id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 2, velocity: 0.9 }],
        },
      ],
      trackEdits: {
        'inst-keys-1': {
          volume: 0.65,
          pan: -0.3,
          muted: false,
          solo: false,
          devices: [
            {
              id: 'keys-eq',
              kind: 'eq',
              name: 'EQ',
              enabled: true,
              params: { b1Gain: 2.5 },
            },
          ],
          bus: { ...DEFAULT_BUS, hpfHz: 90 },
          spatial: { ...DEFAULT_SPATIAL, enabled: true, azimuth: -25 },
        },
        master: {
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          devices: [
            {
              id: 'm-sat',
              kind: 'saturator',
              name: 'Sat',
              enabled: true,
              params: { drive: 0.4 },
            },
          ],
          bus: { ...DEFAULT_BUS, width: 1.3 },
          spatial: { ...DEFAULT_SPATIAL, enabled: true, azimuth: 15 },
        },
      },
    });

    // Instrument track created by synthTracks MUST retain its trackEdits (volume, devices, bus, spatial)!
    const inst = useDawStore.getState().tracks.find((t) => t.id === 'inst-keys-1');
    expect(inst).toBeDefined();
    expect(inst!.volume).toBeCloseTo(0.65, 4);
    expect(inst!.pan).toBeCloseTo(-0.3, 4);
    expect(inst!.devices?.some((d) => d.id === 'keys-eq')).toBe(true);
    expect(inst!.bus?.hpfHz).toBe(90);
    expect(inst!.spatial?.azimuth).toBe(-25);

    // Engine synced for bpm, auxReturns, metronomeEnabled, and local controlRoom monoMaster
    expect(bpmSpy).toHaveBeenCalledWith(138);
    expect(auxSpy).toHaveBeenCalledWith(expect.objectContaining({ a: expect.objectContaining({ gainDb: -3.5 }) }));
    expect(metroSpy).toHaveBeenCalledWith(true);
    expect(monitorSpy).toHaveBeenCalledWith(expect.objectContaining({ checkMode: 'mono' }));

    // Direct store actions also sync engine without mutating master.bus.mono
    metroSpy.mockClear();
    useDawStore.getState().toggleMetronome();
    expect(metroSpy).toHaveBeenCalledWith(false);

    monitorSpy.mockClear();
    useDawStore.getState().setMonoMaster(false);
    expect(monitorSpy).toHaveBeenCalledWith(expect.objectContaining({ checkMode: 'stereo' }));
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.bus?.mono).toBe(false);

    auxSpy.mockClear();
    useDawStore.getState().updateAuxReturn('b', { gainDb: -4 });
    expect(auxSpy).toHaveBeenCalledWith(expect.objectContaining({ b: expect.objectContaining({ gainDb: -4 }) }));

    // isMasterLocallyModified detects master.devices / bus / spatial and resetMasterEdits clears all of them
    expect(isMasterLocallyModified(useDawStore.getState())).toBe(true);
    devSpy.mockClear();
    useDawStore.getState().resetMasterEdits();
    const resetMaster = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(resetMaster.devices).toEqual([]);
    expect(resetMaster.bus).toEqual(DEFAULT_BUS);
    expect(resetMaster.spatial).toEqual(DEFAULT_SPATIAL);
    expect(isMasterLocallyModified(useDawStore.getState())).toBe(false);
    expect(devSpy).toHaveBeenCalledWith('master', []);

    // Spatial-only edit on master is also detected by isMasterLocallyModified
    useDawStore.getState().updateTrackSpatial('master', { enabled: true, azimuth: 30 });
    expect(isMasterLocallyModified(useDawStore.getState())).toBe(true);
    useDawStore.getState().resetMasterEdits();
    expect(isMasterLocallyModified(useDawStore.getState())).toBe(false);
  });

  it('computes dynamic tier x batchSize (1..2) edit credits, separable vs generative extract, flat Voice Swap, Composer quote, and propagates userAddress & UnpaidError on 402', async () => {
    const mockEditingOptions = {
      modes: [],
      tasks: [
        { id: 'edit', label: 'Edit', credits: 2, modes: ['turbo', 'base', 'sft'], description: '' },
        { id: 'extract', label: 'Extract', credits: 3, modes: ['base', 'sft'], description: '' },
      ],
      tiers: {
        fast: { model: 'turbo', steps: 8, credits: 2 },
        balanced: { model: 'base', steps: 40, credits: 3 },
        master: { model: 'sft', steps: 50, credits: 4 },
      },
      separatorModes: [
        { id: '6stem', label: '6-Stem Split', desc: '', credits: 3 },
        { id: 'drum_kit', label: '5-Piece Drum Kit', desc: '', credits: 3 },
        { id: 'dereverb', label: 'De-Reverb', desc: '', credits: 2 },
        { id: 'debleed', label: 'De-Bleed', desc: '', credits: 2 },
      ],
      voice: { swapCredits: 3, captureCredits: 0, captureIsolateCredits: 2, trainCredits: 5 },
      composer: { credits: 5 },
      editModes: [],
      stems: [],
      duration: { min: 5, max: 300 },
      parameters: {},
    };

    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 1 })).toBe(2);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 2 })).toBe(4);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'fast', selectedQuality: 'turbo', takesCount: 4 })).toBe(4);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'balanced', selectedQuality: 'base', takesCount: 1 })).toBe(3);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'balanced', selectedQuality: 'base', takesCount: 2 })).toBe(6);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'edit', qualityTier: 'balanced', selectedQuality: 'base', takesCount: 3 })).toBe(6);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'remix', qualityTier: 'master', selectedQuality: 'sft', takesCount: 1 })).toBe(4);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'remix', qualityTier: 'master', selectedQuality: 'sft', takesCount: 2 })).toBe(8);
    expect(resolveEditCredits({ options: mockEditingOptions, task: 'remix', qualityTier: 'master', selectedQuality: 'sft', takesCount: 4 })).toBe(8);

    // Voice Swap is flat 3 CR regardless of stale qualityTier or takesCount
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'remix',
        remixMode: 'voice',
        qualityTier: 'master',
        selectedQuality: 'sft',
        takesCount: 2,
      }),
    ).toBe(3);

    // Isolate 6-stem / drum_kit = 3 CR, dereverb / debleed = 2 CR (flat, zero retired pro-vocals)
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: '6stem', separatorMode: '6stem' },
        qualityTier: 'master',
        takesCount: 2,
      }),
    ).toBe(3);
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: '6stem', separatorMode: 'drum_kit' },
        qualityTier: 'master',
        takesCount: 2,
      }),
    ).toBe(3);
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: '6stem', separatorMode: 'dereverb' },
        qualityTier: 'master',
        takesCount: 2,
      }),
    ).toBe(2);

    // Separable full-song single-stem extract (6-stem MSST stem, no sub-region) = flat 3 CR
    expect(isSeparableExtract({ hasSubRegion: false, stemType: 'vocals' })).toBe(true);
    expect(isSeparableExtract({ hasSubRegion: false, stemType: 'guitar' })).toBe(true);
    expect(isSeparableExtract({ hasSubRegion: false, stemType: 'piano' })).toBe(true);
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: 'single' },
        stemType: 'vocals',
        hasSubRegion: false,
        qualityTier: 'master',
        takesCount: 2,
      }),
    ).toBe(3);

    // Generative Path B extract (sub-region OR non-6-stem target) bills balanced (3 CR) / master (4 CR) x takes
    expect(isSeparableExtract({ hasSubRegion: true, stemType: 'vocals' })).toBe(false);
    expect(isSeparableExtract({ hasSubRegion: false, stemType: 'strings' })).toBe(false);
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: 'single' },
        stemType: 'strings',
        hasSubRegion: false,
        qualityTier: 'fast',
        takesCount: 1,
      }),
    ).toBe(3);
    expect(
      resolveEditCredits({
        options: mockEditingOptions,
        task: 'extract',
        parameters: { isolateMode: 'single' },
        stemType: 'vocals',
        hasSubRegion: true,
        qualityTier: 'master',
        takesCount: 2,
      }),
    ).toBe(8);

    // Strudel AI Composer quote reads strictly from /api/options
    expect(resolveComposerCredits(mockEditingOptions)).toBe(5);

    const fetchSpy = vi.spyOn(api, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Session budget exhausted' }), {
        status: 402,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await isolateStems('song-1', '0xabc123', 'all');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/editing/isolate',
      expect.objectContaining({
        method: 'POST',
        userAddress: '0xabc123',
      }),
    );

    await expect(
      syncEditorLyrics('song-1', { userAddress: '0xabc123', mode: 'extract' }),
    ).rejects.toBeInstanceOf(UnpaidError);

    await expect(
      assistantClient.turn({ prompt: 'brighter vocals' } as any, { onEvent: () => {} }),
    ).rejects.toBeInstanceOf(UnpaidError);
    expect(fetchSpy).toHaveBeenCalledWith('/api/editor/assistant', expect.objectContaining({ method: 'POST' }));

    await expect(
      assistantClient.turn({ prompt: 'brighter vocals' } as any),
    ).rejects.toBeInstanceOf(UnpaidError);
  });

  it('wires APP-08 16-pad drum multi-out routing against DRUM_OUT_BUS_MAP (-1, 0..15) and auto-provisions aux buses', () => {
    expect(DRUM_OUT_BUS_MAP.main).toBe(-1);
    expect(DRUM_OUT_BUS_MAP.bus1).toBe(0);
    expect(DRUM_OUT_BUS_MAP.bus16).toBe(15);
    expect(DRUM_OUT_OPTIONS).toHaveLength(17);

    const encoded = encodeDeviceParams('drums', {
      voiceOut0: 'main',
      voiceOut1: 'bus1',
      voiceOut2: 'bus3',
      voiceOut15: 'bus16',
    });
    expect(encoded).toEqual({ 180: -1, 181: 0, 182: 2, 195: 15 });

    const store = useDawStore.getState();
    store.initProject('song-drums-mo', 'Drum Multi-Out', 30, 'https://cdn.test/m.wav');
    const drumTrack = store.addInstrumentTrack('drums', 'Drums');
    useDawStore.setState({ selectedTrackId: drumTrack.id });
    vi.spyOn(dawEngine, 'setAuxBus').mockImplementation(() => {});

    const view = render(React.createElement(Drums, { inline: true }));
    fireEvent.click(screen.getByRole('button', { name: /OPEN DRUMS/i }));
    const outSelect = screen.getByRole('combobox', { name: 'Pad output bus' }) as HTMLSelectElement;
    expect(outSelect.options).toHaveLength(17);

    fireEvent.change(outSelect, { target: { value: 'bus5' } });
    const latestState = useDawStore.getState();
    expect(latestState.auxBuses[4]).toBe('aux-4');
    const latestDrums = latestState.tracks.find((t) => t.id === drumTrack.id);
    const drumsDev = latestDrums?.devices?.find((d) => d.kind === 'drums');
    expect(drumsDev?.params.voiceOut0).toBe('bus5');
    view.unmount();
  });

  it('wires real vocoder 24-band RO telemetry (100..=123) with zero fake Gaussian bars, phase clamps/auto-lock, split/formant, mtrans/tuner/denoise, and restored 0.4.0 stock & synth params', async () => {
    const dspDir = path.join(APP_ROOT, 'node_modules/@rawchunks/dsp');
    const shelf = JSON.parse(fs.readFileSync(path.join(dspDir, 'dist/shelf.json'), 'utf8')) as {
      plugins: Array<{
        id: string;
        uiKind: string;
        summary: string;
        latencySamples: number;
        params: Array<{ id: number; name: string; readonly?: boolean; labels?: string[] }>;
      }>;
    };

    // 1. Verify split.wasm & formant.wasm descriptors + real probe
    const splitEntry = shelf.plugins.find((p) => p.id === SPLIT_PLUGIN_ID)!;
    const formantEntry = shelf.plugins.find((p) => p.id === FORMANT_PLUGIN_ID)!;
    expect(splitEntry.uiKind).toBe('split');
    expect(splitEntry.params).toHaveLength(23);
    expect(formantEntry.uiKind).toBe('formant');
    expect(formantEntry.latencySamples).toBe(512);
    expect(formantEntry.params).toHaveLength(11);

    const splitProbe = await probeWclapModule(fs.readFileSync(path.join(dspDir, 'dist/plugins/split.wasm')));
    const formantProbe = await probeWclapModule(fs.readFileSync(path.join(dspDir, 'dist/plugins/formant.wasm')));
    expect(splitProbe.id).toBe(SPLIT_PLUGIN_ID);
    expect(formantProbe.id).toBe(FORMANT_PLUGIN_ID);
    expect(formantProbe.latencySamples).toBe(512);

    // 2. Verify denoise copy has ZERO DeepFilterNet3_ll leaks & exposes De-Reverb + Studio mode
    const denoiseEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.denoise')!;
    expect(denoiseEntry.summary.toLowerCase()).not.toContain('deepfilternet');
    expect(denoiseEntry.params.find((p) => p.id === 2)?.name).toBe('De-Reverb');
    expect(denoiseEntry.params.find((p) => p.id === 6)?.labels).toEqual(['Standard', 'Studio', 'LowLat']);

    // 3. Verify mtrans restored params (12 Hard, 13 Delta, 14 Speed) & tuner Mute (1)
    const mtransEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.mtrans')!;
    expect(mtransEntry.params.find((p) => p.id === 12)?.name).toBe('Hard');
    expect(mtransEntry.params.find((p) => p.id === 13)?.name).toBe('Delta');
    expect(mtransEntry.params.find((p) => p.id === 14)?.name).toBe('Speed');
    const tunerEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.tuner')!;
    expect(tunerEntry.params.find((p) => p.id === 1)?.name).toBe('Mute');

    // 4. Verify vocoder Carrier ADSR (10..=13) + 24 RO band params (100..=123), ZERO Gaussian fallback,
    //    phase clamps (0..5.33ms, 0..360deg), split/formant visualizers, and 5-engine synth labels in plugins.ts
    const vocoderEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.vocoder')!;
    expect(vocoderEntry.params.filter((p) => p.id >= 10 && p.id <= 13)).toHaveLength(4);
    expect(vocoderEntry.params.filter((p) => p.id >= 100 && p.id <= 123 && p.readonly)).toHaveLength(24);

    const pluginsSource = fs.readFileSync(path.join(APP_ROOT, 'src/lib/daw/plugins.ts'), 'utf8');
    expect(pluginsSource).not.toContain('formantCenters');
    expect(pluginsSource).toContain('state.vocoderBands');
    expect(pluginsSource).toContain('Math.min(5.33, readParam(p, [\'0\', \'delayMs\'], 0))');
    expect(pluginsSource).toContain('Math.min(360, readParam(p, [\'1\', \'rotation\', \'phase\'], 0))');
    expect(pluginsSource).toContain("state.uiKind === 'split'");
    expect(pluginsSource).toContain("state.uiKind === 'formant'");
    expect(pluginsSource).toContain("'SUPERSAW'");
    expect(pluginsSource).toContain("'TINE FM'");

    const wclapSource = fs.readFileSync(path.join(APP_ROOT, 'src/lib/daw/wclap.ts'), 'utf8');
    expect(wclapSource).toContain('vocoderBands');
    expect(wclapSource).toContain('VOCODER_PLUGIN_ID');

    // 5. Verify restored 0.4.0 stock device params & 5-engine synth presets
    expect(encodeDeviceParams('saturator', { mode: 'tape', bump: 0.7, flutter: 0.4 })).toEqual({
      2: 1,
      8: 0.7,
      9: 0.4,
    });
    expect(encodeDeviceParams('saturator', { mode: 'fold', folds: 4.5, subBlend: 0.35, tiltDb: 3.5 })).toEqual({
      2: 3,
      10: 4.5,
      11: 0.35,
      12: 3.5,
    });
    expect(encodeDeviceParams('reverb', { modDepth: 0.8 })).toEqual({ 11: 0.8 });
    expect(
      encodeDeviceParams('limiter', {
        clipEnable: true,
        clipKnee: 0.4,
        deltaListen: true,
        ditherShape: 'shaped',
      }),
    ).toEqual({ 11: 1, 6: 0.4, 8: 1, 10: 2 });

    const synthEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.synth')!;
    expect(synthEntry.params.find((p) => p.id === 0)?.labels).toEqual([
      'VA Dual',
      'TZFM',
      'Wavetable',
      'SuperSaw',
      'Warm Tine FM',
      'Acid',
      'Delta',
      'FoldFM',
    ]);
    expect(SYNTH_WAVE_PRESETS.supersaw['0']).toBe(3);
    expect(SYNTH_WAVE_PRESETS.rhodes['0']).toBe(4);
    expect(SYNTH_WAVE_PRESETS.acid['0']).toBe(5);
    expect(SYNTH_WAVE_PRESETS.delta['0']).toBe(6);
    expect(SYNTH_WAVE_PRESETS.foldfm['0']).toBe(7);

    // 6. Verify @rawchunks/dsp@0.4.1 params across amp, denoise, mtrans, vocoder, phase, and synth
    const ampEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.amp')!;
    expect(ampEntry.params.find((p) => p.id === 9)?.name).toBe('Sag');
    expect(ampEntry.params.find((p) => p.id === 1)?.labels).toEqual(['Full', 'Lite']);
    expect(ampEntry.params.find((p) => p.id === 7)?.name).toBe('Gate');

    expect(denoiseEntry.params.find((p) => p.id === 7)?.name).toBe('Breath');

    expect(mtransEntry.params.find((p) => p.id === 15)?.name).toBe('Bands');
    expect(mtransEntry.params.find((p) => p.id === 15)?.labels).toEqual(['3-Band', '1-Band']);
    expect(mtransEntry.params.find((p) => p.id === 0)?.default).toBe(220);

    expect(vocoderEntry.params.find((p) => p.id === 14)?.name).toBe('Carrier');
    expect(vocoderEntry.params.find((p) => p.id === 14)?.labels).toEqual(['MIDI', 'Chord', 'External']);
    expect(vocoderEntry.params.find((p) => p.id === 2)?.default).toBe(1);

    const phaseEntry = shelf.plugins.find((p) => p.id === 'space.rawchunks.phase')!;
    expect(phaseEntry.params.find((p) => p.id === 7)?.min).toBeCloseTo(-5.33, 2);
    expect(phaseEntry.params.find((p) => p.id === 7)?.max).toBeCloseTo(5.33, 2);

    const synthNoteWave = synthEntry.params.find((p) => p.id === 28);
    expect(synthNoteWave?.name).toBe('Note Wave');
    expect(synthNoteWave?.min).toBe(-1);
    expect(synthNoteWave?.max).toBe(5);
    expect(synthEntry.params.find((p) => p.id === 29)?.name).toBe('Note LPF');
    expect(synthEntry.params.find((p) => p.id === 30)?.name).toBe('Note HPF');
  });
});
