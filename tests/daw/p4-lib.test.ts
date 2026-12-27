// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dspHost } from '@/lib/daw/host';
import {
  buildIamfExportScene,
  buildStemsZipBlob,
  decodeMidiProject,
  encodeMidi,
  encodeWav,
  exportDawProjectBytes,
  exportMusicXml,
  importDawProject,
  importMusicXml,
  probeIamfPlaybackSupport,
  readZipArchive,
  type MpeNote,
} from '@/lib/daw/interchange';
import { MidiHost } from '@/lib/daw/midi';
import * as pluginUiMod from '@/lib/daw/plugins';
import { mountPluginWebview } from '@/lib/daw/plugins';
import {
  GM_DRUM_KIT,
  parseStrudelPattern,
  resolveDrumSound,
} from '@/lib/daw/strudel/parse';
import { DEFAULT_FX, createDefaultDevice, type DAWTrack, type MidiMapping } from '@/lib/daw/types';
import {
  RCST_CHUNKS,
  WclapHost,
  bytesToBase64,
  decodeOrb1Chunk,
  decodeRcstState,
  encodeOrb1Chunk,
  encodeRcstState,
  inspectLocalWclapFile,
  probeWclapModule,
  setBlake3EngineSource,
  verifyWclapBlake3,
  wclapHost,
  type PluginManifest,
} from '@/lib/daw/wclap';

const nodeRequire = createRequire(import.meta.url);
const DSP_DIST_DIR = path.dirname(nodeRequire.resolve('@rawchunks/dsp/engine.wasm'));
const ENGINE_WASM_PATH = path.join(DSP_DIST_DIR, 'engine.wasm');
const SHELF_JSON_PATH = path.join(DSP_DIST_DIR, 'shelf.json');

interface ShelfJsonShape {
  version: string;
  abi: string;
  plugins: Array<PluginManifest & { moduleWasmUrl: string; latencySamples: number; blake3: string }>;
}

let shelfData: ShelfJsonShape;
let engineWasmBytes: Uint8Array;
const pluginBytesById = new Map<string, Uint8Array>();

beforeAll(() => {
  shelfData = JSON.parse(fs.readFileSync(SHELF_JSON_PATH, 'utf8')) as ShelfJsonShape;
  engineWasmBytes = new Uint8Array(fs.readFileSync(ENGINE_WASM_PATH));
  setBlake3EngineSource(engineWasmBytes);
  for (const p of shelfData.plugins) {
    const fileName = path.basename(p.moduleWasmUrl);
    const full = path.join(DSP_DIST_DIR, 'plugins', fileName);
    pluginBytesById.set(p.id, new Uint8Array(fs.readFileSync(full)));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function crc32Bytes(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildDeflatedZipArchive(
  files: Array<{ name: string; data: Uint8Array }>,
  opts?: { corruptCrcName?: string },
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const compressed = new Uint8Array(zlib.deflateRawSync(file.data));
    const sum = opts?.corruptCrcName === file.name ? (crc32Bytes(file.data) ^ 0x12345678) >>> 0 : crc32Bytes(file.data);
    const compSize = compressed.byteLength;
    const uncompSize = file.data.byteLength;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 8, true); // DEFLATE
    lv.setUint32(14, sum, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, compressed);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true); // DEFLATE
    cv.setUint32(16, sum, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength + compSize;
  }

  const centralSize = centralParts.reduce((s, c) => s + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + eocd.byteLength);
  let p = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

describe('Track 4.3-Lib — 1. Hardened WCLAP 1.2.11 Host & All 23 Live Studio Plugins', () => {
  it('verifies all 23 shelf v0.5.0 .wclap binaries with BLAKE3, CLAP 1.2.11 capabilities, latencies, sidechain, HRIR & wclap-bridge compat', async () => {
    expect(shelfData.version).toBe('0.5.0');
    expect(shelfData.plugins.length).toBe(23);

    const expectedSidechainIds = new Set([
      'space.rawchunks.deess',
      'space.rawchunks.sculptor',
      'space.rawchunks.phase',
      'space.rawchunks.align',
      'space.rawchunks.vocoder',
      'space.rawchunks.gate',
      'space.rawchunks.glitch',
      'space.rawchunks.modal',
    ]);
    const expectedTailIds = new Set([
      'space.rawchunks.space',
      'space.rawchunks.plate',
      'space.rawchunks.conv',
    ]);

    for (const p of shelfData.plugins) {
      const bytes = pluginBytesById.get(p.id)!;
      expect(bytes.byteLength).toBeGreaterThan(10_000);
      expect(p.blake3).toMatch(/^[0-9a-f]{64}$/);

      const digest = await verifyWclapBlake3(bytes, p.blake3);
      expect(digest.ok).toBe(true);
      expect(digest.actualHex).toBe(p.blake3);

      const probe = await probeWclapModule(bytes);
      expect(probe.id).toBe(p.id);
      expect(probe.vendor).toBe('Rawchunks');
      expect(probe.latencySamples).toBe(p.latencySamples);
      expect(probe.capabilities.clapVersion[0]).toBe(1);
      expect(probe.capabilities.clapVersion[1]).toBe(2);
      expect(probe.capabilities.clapVersion[2]).toBeGreaterThanOrEqual(10);
      expect(probe.capabilities.params).toBe(true);
      expect(probe.capabilities.state).toBe(true);
      expect(probe.capabilities.transport).toBe(true);
      expect(probe.capabilities.audioPorts).toBe(true);
      expect(probe.sidechain).toBe(expectedSidechainIds.has(p.id));
      expect(probe.audioInputPorts).toBe(expectedSidechainIds.has(p.id) ? 2 : 1);
      if (expectedTailIds.has(p.id)) {
        expect(probe.capabilities.tail).toBe(true);
        expect(probe.tailSamples).toBeGreaterThan(0);
      }
      expect(probe.wclapBridgeCompat.compatible).toBe(true);
      expect(probe.hasCabiRealloc).toBe(true);
      if (p.id === 'space.rawchunks.space') {
        expect(probe.hasLoadHrir).toBe(true);
      }
      if (p.id === 'space.rawchunks.synth') {
        expect(probe.notePorts.inputs.length).toBeGreaterThan(0);
      }
    }
  });

  it('fails closed on BLAKE3 mismatch for built-in plugins with zero technical jargon in user errors', async () => {
    const ampManifest = shelfData.plugins.find((p) => p.id === 'space.rawchunks.amp')!;
    const tampered = pluginBytesById.get('space.rawchunks.amp')!.slice();
    tampered[tampered.length - 1] ^= 0xff;

    const check = await verifyWclapBlake3(tampered, ampManifest.blake3);
    expect(check.ok).toBe(false);

    const host = new WclapHost();
    let caughtError = '';
    try {
      await host.instantiate(
        {
          ...ampManifest,
          wasmBytes: tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
        },
        't1',
        'slot-tampered',
      );
    } catch (err) {
      caughtError = err instanceof Error ? err.message : String(err);
    }
    expect(caughtError).toContain('integrity verification');
    expect(caughtError.toLowerCase()).not.toContain('wasm');
    expect(caughtError.toLowerCase()).not.toContain('clap');
    expect(caughtError.toLowerCase()).not.toContain('blake3');
  });

  it('encodes & decodes RCST tagged binary chunks (ORB1) and allows user-drop custom .wclap binaries', async () => {
    const orbKfs = [
      { timeSec: 0, azimuthDeg: -90, elevationDeg: 10, distance: 1.2 },
      { timeSec: 2, azimuthDeg: 90, elevationDeg: -5, distance: 2.5 },
    ];
    const orbChunk = encodeOrb1Chunk(orbKfs);
    const encodedAll = encodeRcstState({ 0: 0.75, 1: -3.5 }, [orbChunk]);
    const decodedAll = decodeRcstState(encodedAll)!;
    expect(decodedAll.params['0']).toBeCloseTo(0.75, 6);
    expect(decodedAll.params['1']).toBeCloseTo(-3.5, 6);
    expect(decodedAll.chunks.map((c) => c.tag)).toEqual([RCST_CHUNKS.ORB1]);
    const orbBack = decodeOrb1Chunk(decodedAll.chunks[0].payload)!;
    expect(orbBack).toHaveLength(2);
    expect(orbBack[0].azimuthDeg).toBeCloseTo(-90, 3);
    expect(orbBack[1].distance).toBeCloseTo(2.5, 3);

    const raw = pluginBytesById.get('space.rawchunks.deess')!;
    const fakeFile = {
      name: 'custom-deess.wclap',
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    } as unknown as File;
    const inspected = await inspectLocalWclapFile(fakeFile);
    expect(inspected.isBuiltin).toBe(false);
    expect(inspected.id).toBe('space.rawchunks.deess');
    expect(inspected.latencySamples).toBe(32);
    expect(inspected.sidechain).toBe(true);
  });
});

describe('Track 4.3-Lib — 2. Sandboxed clap.webview Bridge & Honest Plugin UI Worker', () => {
  it('prunes dead visualizer exports and removes fake Math.sin Balance ripple fallback', () => {
    expect('WEBVIEW_SANDBOX_ATTR' in pluginUiMod).toBe(false);
    expect('WEBVIEW_CSP' in pluginUiMod).toBe(false);
    expect('hzToPitchNote' in pluginUiMod).toBe(false);
    expect('renderPluginVisualizer' in pluginUiMod).toBe(false);
    const pluginUiSource = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/daw/plugins.ts'), 'utf8');
    expect(pluginUiSource).not.toContain('const ripple = Math.sin');
  });

  it('mounts opt-in clap.webview iframe strictly with sandbox="allow-scripts" (NEVER allow-same-origin) and CSP', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const bridge = mountPluginWebview({
      container,
      instanceId: 'inst-wv-1',
      title: 'Custom View',
      html: '<div>Custom Plugin UI</div>',
      initialParams: { '0': 0.5 },
    });

    expect(bridge.sandbox).toBe('allow-scripts');
    expect(bridge.iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(bridge.iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(bridge.iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(bridge.iframe.srcdoc).toContain('Content-Security-Policy');
    expect(bridge.iframe.srcdoc).toContain("default-src 'none'");

    bridge.postParam('0', 0.75);
    bridge.postTelemetry({ inPeak: 0.4, outPeak: 0.4, grDb: -2, bypassed: false });
    bridge.dispose();
    expect(container.querySelector('iframe')).toBeNull();
    container.remove();
  });
});

describe('Track 4.3-Lib — 3. MIDI / MPE Sustain, CC64 Learn Skip & WCLAP Dispatch', () => {
  it('skips CC64 in MIDI Learn, propagates MPE into sustainedChannelNotes, dispatches to WCLAP instruments, and branches WCLAP Learn cleanly', () => {
    const host = new MidiHost();
    const pushSpy = vi.spyOn(dspHost, 'pushNote');
    const extParamSpy = vi.spyOn(dspHost, 'setExternalParam');
    const wclapOnSpy = vi.spyOn(wclapHost, 'sendTrackNoteOn').mockReturnValue(1);
    const wclapOffSpy = vi.spyOn(wclapHost, 'sendTrackNoteOff').mockReturnValue(1);
    const wclapExprSpy = vi.spyOn(wclapHost, 'sendTrackNoteExpression').mockReturnValue(1);

    const applied: Array<{ deviceId: string; paramKey: string; value: number }> = [];
    const learned: MidiMapping[] = [];

    host.connectStore({
      getSelectedTrackId: () => 'inst-track',
      getTrackInstrumentKind: () => 'synth',
      getDeviceKind: (_tid, did) => (did === 'wclap-1' ? 'wclap' : 'eq'),
      applyDeviceParam: (_tid, deviceId, paramKey, value) => {
        applied.push({ deviceId, paramKey, value });
      },
    });
    host.setMpeEnabled(true, 48);

    // 1. Arm MIDI Learn and press Sustain CC64 -> MUST NOT hijack Learn!
    host.startLearn(
      { trackId: 'inst-track', deviceId: 'eq-1', paramKey: '1' },
      { min: -12, max: 12, onMapped: (m) => learned.push(m) },
    );
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 64, 127])); // Sustain DOWN on ch2
    expect(host.getLearnTarget()?.deviceId).toBe('eq-1'); // Still armed!
    expect(learned).toHaveLength(0);

    // Now move CC20 -> captured for stock EQ (numeric key '1' MUST NOT call setExternalParam!)
    host.ingestMidi1Bytes(new Uint8Array([0xb0, 20, 64]));
    expect(host.getLearnTarget()).toBeNull();
    expect(learned).toHaveLength(1);

    host.ingestMidi1Bytes(new Uint8Array([0xb0, 20, 127]));
    expect(applied[applied.length - 1]).toEqual({ deviceId: 'eq-1', paramKey: '1', value: 12 });
    expect(extParamSpy).not.toHaveBeenCalled();

    // Now learn a WCLAP param ('0') on wclap-1 -> MUST dispatch directly to numeric param 0
    host.startLearn(
      { trackId: 'inst-track', deviceId: 'wclap-1', paramKey: '0' },
      { min: 0, max: 1, deviceKind: 'wclap' },
    );
    host.ingestMidi1Bytes(new Uint8Array([0xb0, 21, 64]));
    host.ingestMidi1Bytes(new Uint8Array([0xb0, 21, 127]));
    expect(extParamSpy).toHaveBeenCalledWith('inst-track', 'wclap-1', 0, 1);

    // 2. Play note 67 on ch2 while sustain CC64 is down, release key (moves to sustainedChannelNotes!)
    // Single-path dispatch via dspHost.pushNote ONLY (zero duplicate wclapHost.sendTrackNote* double-trigger)
    pushSpy.mockClear();
    host.ingestMidi1Bytes(new Uint8Array([0x92, 67, 100]));
    expect(pushSpy).toHaveBeenCalledWith(
      'inst-track',
      expect.objectContaining({ pitch: 67, isOn: 1, channel: 2, velocity: expect.closeTo(100 / 127, 3) }),
    );
    expect(wclapOnSpy).not.toHaveBeenCalled();
    host.ingestMidi1Bytes(new Uint8Array([0x82, 67, 0])); // Held by sustain
    expect(pushSpy.mock.calls.some((c) => c[1].isOn === 0)).toBe(false);
    expect(wclapOffSpy).not.toHaveBeenCalled();

    // 3. MPE pitch bend, CC74 slide, pressure MUST propagate to sustained pitch 67 (NOT fallback 60!)
    pushSpy.mockClear();
    wclapExprSpy.mockClear();
    host.ingestMidi1Bytes(new Uint8Array([0xe2, 0x00, 0x60])); // +24 semi
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 74, 127])); // slide = 1.0
    host.ingestMidi1Bytes(new Uint8Array([0xd2, 96])); // pressure

    expect(pushSpy).toHaveBeenCalledTimes(3);
    expect(pushSpy.mock.calls.every((c) => c[1].pitch === 67 && c[1].isOn === 2 && c[1].channel === 2)).toBe(true);
    expect(pushSpy.mock.calls[0][1].pitchBend).toBeGreaterThan(20);
    expect(pushSpy.mock.calls[1][1].slide).toBeCloseTo(1, 2);
    expect(pushSpy.mock.calls[2][1].pressure).toBeCloseTo(96 / 127, 2);
    expect(wclapExprSpy).not.toHaveBeenCalled();

    // 4. Release sustain CC64 -> flushes NoteOff 67 via single dspHost.pushNote path
    pushSpy.mockClear();
    host.ingestMidi1Bytes(new Uint8Array([0xb2, 64, 0]));
    expect(pushSpy).toHaveBeenCalledWith(
      'inst-track',
      expect.objectContaining({ pitch: 67, velocity: 0, isOn: 0, channel: 2 }),
    );
    expect(wclapOffSpy).not.toHaveBeenCalled();
    host.dispose();
  });
});

describe('Track 4.3-Lib — 4. Deterministic Lexer + AST Strudel Parser (Zero Regex)', () => {
  it('supports negative .speed(-1) reverse flag decoupled from bar rate, jux(slow(2)), stack(.slow()), nested cat(), seq(), and all 16 GM drums', () => {
    // 1. Negative speed(-1) sets reversed flag without breaking bar rate
    const revSpeed = parseStrudelPattern('s("bd sd").speed(-1)');
    expect(revSpeed.effectiveBarRate).toBe(1.0);
    expect(revSpeed.isReversed).toBe(true);
    expect(revSpeed.events).toHaveLength(2);
    expect(revSpeed.events[0].speed).toBe(-1);
    expect(revSpeed.events[0].reversed).toBe(true);

    // 2. jux(slow(2)) stereo split: left full-speed 4 notes, right half-speed 2 notes per cycle across 2 cycles
    const juxSlow = parseStrudelPattern('note("c3 e3 g3 b3").jux(slow(2))');
    expect(juxSlow.cycleCount).toBe(2);
    const cyc0Right = juxSlow.cycles[0].filter((e) => e.pan === 0.6);
    const cyc1Right = juxSlow.cycles[1].filter((e) => e.pan === 0.6);
    const cyc0Left = juxSlow.cycles[0].filter((e) => e.pan === -0.6);
    expect(cyc0Left.map((e) => e.value)).toEqual(['C3', 'E3', 'G3', 'B3']);
    expect(cyc0Right.map((e) => e.value)).toEqual(['C3', 'E3']);
    expect(cyc1Right.map((e) => e.value)).toEqual(['G3', 'B3']);
    expect(cyc0Right[0].duration).toBeCloseTo(0.5, 3);

    // 3. stack() honors subRateModifier < 1 (.slow(2)) alongside .fast(2)
    const stacked = parseStrudelPattern('stack(s("bd sd").fast(2), note("c3 e3 g3 b3").slow(2))');
    expect(stacked.cycleCount).toBe(2);
    expect(stacked.cycles[0].filter((e) => e.type === 'sound')).toHaveLength(4);
    expect(stacked.cycles[0].filter((e) => e.type === 'note').map((e) => e.value)).toEqual(['C3', 'E3']);
    expect(stacked.cycles[1].filter((e) => e.type === 'note').map((e) => e.value)).toEqual(['G3', 'B3']);

    // 4. Nested cat() composes cycles multiplicatively: cat(bd, cat(sd, cp)) -> 4 cycles: bd, sd, bd, cp
    const nestedCat = parseStrudelPattern('cat(s("bd"), cat(s("sd"), s("cp")))');
    expect(nestedCat.cycleCount).toBe(4);
    expect(nestedCat.cycles.map((c) => c[0]?.value)).toEqual(['bd', 'sd', 'bd', 'cp']);

    // 5. seq() subdivides a single cycle sequentially
    const seqPat = parseStrudelPattern('seq(s("bd"), s("sd"), s("cp"))');
    expect(seqPat.events.map((e) => e.value)).toEqual(['bd', 'sd', 'cp']);
    expect(seqPat.events[1].time).toBeCloseTo(1 / 3, 3);
    expect(seqPat.events[2].time).toBeCloseTo(2 / 3, 3);

    // 6. Full 16-voice GM drum kit bijection matching Phase 1 drums.rs
    expect(GM_DRUM_KIT).toHaveLength(16);
    const testAliases = [
      'bd', 'kick', 'sd', 'snare', 'ch', 'hh', 'oh', 'cp', 'clap',
      'rim', 'lt', 'mt', 'ht', 'ride', 'crash', 'cb', 'cowbell',
      'tamb', 'shaker', 'perc1', 'perc2',
    ];
    const seenVoiceIds = new Set<number>();
    for (const alias of testAliases) {
      const m = resolveDrumSound(alias);
      expect(m, `expected GM drum mapping for "${alias}"`).not.toBeNull();
      seenVoiceIds.add(m!.voiceId);
    }
    expect(seenVoiceIds.size).toBe(16);

    const parsedKit = parseStrudelPattern('s("bd sd ch oh cp rim lt mt ht ride crash cb tamb shaker perc1 perc2")');
    expect(parsedKit.events).toHaveLength(16);
    expect(new Set(parsedKit.events.map((e) => e.drumVoiceId)).size).toBe(16);
    expect(new Set(parsedKit.events.map((e) => e.gmMidi)).size).toBe(16);
  });
});

describe('Track 4.3-Lib — 5. Bidirectional DAWproject v1.0 (STORED + DEFLATE), SMF1 MIDI, Multi-Measure MusicXML 4.0, Stems ZIP & IAMF v2.0.0', () => {
  it('round-trips .dawproject v1.0 (STORED and DEFLATE compressed) with embedded WAV audio, MIDI+MPE, 8-band EQ, devices, spatial & markers', async () => {
    const pcmL = new Float32Array(480);
    const pcmR = new Float32Array(480);
    for (let i = 0; i < 480; i++) {
      pcmL[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
      pcmR[i] = pcmL[i];
    }
    const wavBytes = new Uint8Array(encodeWav([pcmL, pcmR], 48000, 24));
    const mpeNotes: MpeNote[] = [
      { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.9, channel: 2, pitchBend: 12, slide: 0.75, pressure: 0.6 },
    ];
    const tracks: DAWTrack[] = [
      {
        id: 'master',
        name: 'Master',
        type: 'stem',
        color: '#ff2a85',
        volume: 0.95,
        pan: 0,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        devices: [createDefaultDevice('eq')],
        clips: [],
      },
      {
        id: 'vox-1',
        name: 'Lead Vocal',
        type: 'stem',
        color: '#00ff41',
        volume: 0.85,
        pan: -0.15,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [{ id: 'c1', name: 'Vocal Take', url: 'blob:vox-1', startTime: 2.0, duration: 8.0, offset: 0.5, fadeIn: 0.1, fadeOut: 0.25, gainDb: -1.5 }],
        devices: [{ id: 'd1', kind: 'wclap', name: 'De-Ess', pluginId: 'space.rawchunks.deess', enabled: true, stateBase64: bytesToBase64(encodeRcstState({ 0: -20 })), params: { '0': -20 } }],
        spatial: {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: -35,
          elevation: 15,
          distance: 1.8,
          spread: 0.3,
          roomSize: 0.25,
          roomPreset: 'studio',
          orbitKeyframes: [
            { time: 0, azimuth: -35, elevation: 15, distance: 1.8 },
            { time: 4, azimuth: 45, elevation: 20, distance: 1.5 },
          ],
        },
      },
      {
        id: 'keys-1',
        name: 'MPE Keys',
        type: 'pianoroll',
        color: '#00ccff',
        volume: 0.8,
        pan: 0.1,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [],
        pianoRollNotes: mpeNotes,
      },
    ];

    const bytes = exportDawProjectBytes({
      title: 'Frontier Session',
      bpm: 124,
      timeSignature: [3, 4],
      duration: 16,
      tracks,
      markers: [{ name: 'Chorus', time: 8.0, color: '#ffb700' }],
      audioAssets: { 'blob:vox-1': wavBytes },
    });

    const imported = await importDawProject(bytes);
    expect(imported.version).toBe('0.12.0');
    // Verify exported archive uses true RFC 1951 DEFLATE compression (method === 8) on every entry
    const exportDv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(exportDv.getUint16(8, true)).toBe(8);
    expect(imported.title).toBe('Frontier Session');
    expect(imported.bpm).toBeCloseTo(124, 2);
    expect(imported.timeSignature).toEqual([3, 4]);
    expect(imported.markers).toHaveLength(1);
    expect(imported.markers[0].name).toBe('Chorus');
    const importedMasterEq = imported.tracks
      .find((t) => t.id === 'master')
      ?.devices?.find((d) => d.kind === 'eq');
    expect(importedMasterEq).toBeDefined();
    expect(importedMasterEq?.params.b1Freq).toBe(60);
    expect(importedMasterEq?.params.b8Freq).toBe(12000);

    const vox = imported.tracks.find((t) => t.id === 'vox-1')!;
    expect(vox.clips[0].url).toMatch(/^audio\/01-vocal-take\.wav$/);
    expect(imported.audioFiles[vox.clips[0].url].byteLength).toBe(wavBytes.byteLength);
    expect(vox.devices?.[0].pluginId).toBe('space.rawchunks.deess');
    expect(vox.spatial?.azimuth).toBeCloseTo(-35, 2);
    expect(vox.spatial?.orbitKeyframes).toHaveLength(2);

    const keys = imported.tracks.find((t) => t.id === 'keys-1')!;
    const n0 = keys.pianoRollNotes?.[0] as MpeNote;
    expect(n0.midi).toBe(60);
    expect(n0.pitchBend).toBeCloseTo(12, 2);
    expect(n0.slide).toBeCloseTo(0.75, 2);
    expect(n0.pressure).toBeCloseTo(0.6, 2);

    // Real DEFLATE (method === 8) compressed .dawproject import round-trip (Bitwig / Studio One / Cubase / Reaper)
    const rawEntries = await readZipArchive(bytes);
    const uncompressedBytesTotal = Array.from(rawEntries.values()).reduce((s, v) => s + v.byteLength, 0);
    expect(bytes.byteLength).toBeLessThan(uncompressedBytesTotal);
    const deflatedZip = buildDeflatedZipArchive(
      Array.from(rawEntries.entries()).map(([name, data]) => ({ name, data })),
    );
    const importedDeflate = await importDawProject(deflatedZip);
    expect(importedDeflate.version).toBe('0.12.0');
    expect(importedDeflate.title).toBe('Frontier Session');
    expect(importedDeflate.bpm).toBeCloseTo(124, 2);
    expect(importedDeflate.tracks).toHaveLength(3);
    expect(importedDeflate.audioFiles[vox.clips[0].url]).toEqual(wavBytes);

    // Corrupted CRC-32 inside DEFLATE entry MUST fail closed
    const badDeflate = buildDeflatedZipArchive(
      Array.from(rawEntries.entries()).map(([name, data]) => ({ name, data })),
      { corruptCrcName: 'project.xml' },
    );
    await expect(importDawProject(badDeflate)).rejects.toThrow('checksum verification');

    // Stems ZIP archive roundtrip
    const stemsBlob = buildStemsZipBlob([{ name: 'Lead Vocal', wavBytes }]);
    const stemsFiles = await readZipArchive(await stemsBlob.arrayBuffer());
    expect(stemsFiles.get('stems/01-lead-vocal.wav')?.byteLength).toBe(wavBytes.byteLength);
  });

  it('round-trips SMF1 .mid with full 16-voice GM drums & MPE expression AND multi-measure MusicXML 4.0 with barline ties', () => {
    const tracks: DAWTrack[] = [
      {
        id: 'drums-1',
        name: 'Kit',
        type: 'strudel',
        color: '#ffaa00',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [],
        strudelCode: 's("bd sd oh cp ride crash cb shaker")',
      },
      {
        id: 'lead-1',
        name: 'Lead',
        type: 'pianoroll',
        color: '#00ff41',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [],
        pianoRollNotes: [
          // Beat 1 C4 (4 steps), beat 4 E4 tied across barline 1->2 (8 steps: 12..20), measure 2 chord G4+B4 at step 20..24, measure 3 C5 at step 32..36
          { id: 'n1', pitch: 'C4', midi: 60, startTime: 0, duration: 4, velocity: 0.9, channel: 1, slide: 0.8 } as MpeNote,
          { id: 'n2', pitch: 'E4', midi: 64, startTime: 12, duration: 8, velocity: 0.85 },
          { id: 'n3', pitch: 'G4', midi: 67, startTime: 20, duration: 4, velocity: 0.8 },
          { id: 'n4', pitch: 'B4', midi: 71, startTime: 20, duration: 4, velocity: 0.8 },
          { id: 'n5', pitch: 'C5', midi: 72, startTime: 32, duration: 4, velocity: 0.95 },
        ],
      },
    ];

    // 1. SMF1 roundtrip
    const smf = encodeMidi(tracks, 118, [4, 4]);
    const decodedMidi = decodeMidiProject(smf);
    expect(decodedMidi.format).toBe(1);
    expect(decodedMidi.bpm).toBeCloseTo(118, 1);
    const drumTrack = decodedMidi.tracks.find((t) => t.isDrums)!;
    expect(drumTrack.notes.map((n) => n.midi)).toEqual([36, 38, 46, 39, 51, 49, 56, 70]);
    const leadTrack = decodedMidi.tracks.find((t) => !t.isDrums)!;
    expect(leadTrack.notes[0].slide).toBeCloseTo(0.8, 1);

    // 2. Multi-measure MusicXML 4.0 roundtrip
    const xml = exportMusicXml(tracks, 118, [4, 4], 'Multi Bar Test', {
      songId: 'song-1',
      bpm: 118,
      timeSignature: [4, 4],
      key: 'C minor',
      durationSec: 16,
      sections: [],
      chords: [],
      beats: [],
      words: [],
    });
    expect(xml).toContain('<measure number="1">');
    expect(xml).toContain('<measure number="2">');
    expect(xml).toContain('<measure number="3">');
    expect(xml).toContain('<fifths>-3</fifths>');
    expect(xml).toContain('<tie type="start"/>');
    expect(xml).toContain('<tie type="stop"/>');
    expect(xml).toContain('<chord/>');

    const importedXml = importMusicXml(xml);
    expect(importedXml.title).toBe('Multi Bar Test');
    expect(importedXml.bpm).toBe(118);
    expect(importedXml.parts[0].notes).toHaveLength(5);
    const tiedE4 = importedXml.parts[0].notes.find((n) => n.midi === 64)!;
    expect(tiedE4.startTime).toBeCloseTo(12, 3);
    expect(tiedE4.duration).toBeCloseTo(8, 3); // Stitched seamlessly across barline 1->2!
    const bar3C5 = importedXml.parts[0].notes.find((n) => n.midi === 72)!;
    expect(bar3C5.startTime).toBeCloseTo(32, 3);
  });

  it('builds schema-exact IAMF v2.0.0 spatial scenes and probes MediaCapabilities decodingInfo cleanly', async () => {
    const orbStateB64 = bytesToBase64(
      encodeRcstState({ 0: 60, 1: 15, 2: 2.0, 3: 0.4 }, [
        encodeOrb1Chunk([
          { timeSec: 0, azimuthDeg: -60, elevationDeg: 0, distance: 1.5 },
          { timeSec: 4, azimuthDeg: 60, elevationDeg: 25, distance: 2.0 },
        ]),
      ]),
    );
    const tracks: DAWTrack[] = [
      { id: 'master', name: 'Master', type: 'stem', color: '#fff', volume: 1, pan: 0, muted: false, solo: false, fx: { ...DEFAULT_FX }, clips: [] },
      {
        id: 'vox',
        name: 'Vocal Object',
        type: 'stem',
        color: '#0f0',
        volume: 0.9,
        pan: 0,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [],
        spatial: {
          enabled: true,
          mode: 'hoa',
          binaural: true,
          azimuth: -45,
          elevation: 20,
          distance: 1.4,
          spread: 0.25,
          roomSize: 0.2,
          roomPreset: 'hall',
          orbitKeyframes: [{ time: 0, azimuth: -45, elevation: 20, distance: 1.4 }],
        },
      },
      {
        id: 'synth-orbit',
        name: 'Orbit Synth',
        type: 'stem',
        color: '#0cf',
        volume: 0.8,
        pan: 0,
        muted: false,
        solo: false,
        fx: { ...DEFAULT_FX },
        clips: [],
        devices: [
          {
            id: 'dev-orb',
            kind: 'wclap',
            name: 'Orbit',
            pluginId: 'space.rawchunks.space',
            enabled: true,
            stateBase64: orbStateB64,
            params: { '0': 60, '1': 15, '2': 2.0, '3': 0.4 },
          },
        ],
      },
    ];

    const scene = buildIamfExportScene(
      { title: 'Atmos-Free Spatial', duration: 12, tracks },
      { vox: { wavBytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]) } },
      { codec: 'opus', sampleRate: 96000, hoaOrder: 3 },
    );

    // Opus forces 48000 Hz, HOA order 3 = 16 ch + 2 objects = 18 ch -> Base-Advanced!
    expect(scene.codec).toBe('opus');
    expect(scene.sampleRate).toBe(48000);
    expect(scene.bed.kind).toBe('hoa');
    expect(scene.bed.order).toBe(3);
    expect(scene.profile).toBe('Base-Advanced');
    expect(scene.objects).toHaveLength(2);
    expect(scene.objects[0].audioBase64).toBe(bytesToBase64(new Uint8Array([0x52, 0x49, 0x46, 0x46])));
    expect(scene.objects[0].keyframes[0].interpolation).toBe('INTER_BEZIER');
    expect(scene.objects[1].keyframes).toHaveLength(2);
    expect(scene.objects[1].keyframes[1].azimuthDeg).toBeCloseTo(60, 2);

    // Probe fallback when MediaCapabilities is absent
    const fallback = await probeIamfPlaybackSupport();
    expect(fallback.supported).toBe(false);
    expect(fallback.playbackMode).toBe('binaural-fallback');

    // Probe native support when MediaCapabilities reports IAMF decodingInfo
    const prevMc = (navigator as Navigator & { mediaCapabilities?: MediaCapabilities }).mediaCapabilities;
    Object.defineProperty(navigator, 'mediaCapabilities', {
      configurable: true,
      value: {
        decodingInfo: vi.fn(async (cfg: { audio?: { contentType?: string } }) => ({
          supported: Boolean(cfg.audio?.contentType?.includes('iamf')),
          smooth: true,
          powerEfficient: true,
        })),
      },
    });
    try {
      const native = await probeIamfPlaybackSupport();
      expect(native.supported).toBe(true);
      expect(native.playbackMode).toBe('native');
      expect(native.supportedCodecs).toEqual(['opus', 'flac', 'lpcm']);
    } finally {
      Object.defineProperty(navigator, 'mediaCapabilities', {
        configurable: true,
        value: prevMc,
      });
    }
  });
});
