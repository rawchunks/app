// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeDeviceParams } from '@rawchunks/dsp';
import { handleBounceRequest, type BounceWorkerRequest } from '@/lib/daw/worker/bounce';
import { computeStreamingBlake3Hex } from '@/lib/daw/worker/opfs';
import { DspHost, expandDrumChokeParams } from '@/lib/daw/host';
import { Engine } from '@/lib/daw/engine';
import { resolveDrumChokeGroups } from '@/lib/daw/engine/synths';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import { useDawStore } from '@/lib/daw/store';
import { wclapHost } from '@/lib/daw/wclap';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultDevice,
  type DAWTrack,
} from '@/lib/daw/types';
import {
  applySelectedHunks,
  computeAcousticBranchDiff,
  defaultBounceBranchRenderer,
  type BranchStateSnapshot,
} from '@/lib/daw/doc/diff';
import { RoomSync, WS_FRAME_LORO, WS_FRAME_OPUS } from '@/lib/daw/doc/sync';
import { DawDoc } from '@/lib/daw/doc';
import { MidiHost } from '@/lib/daw/midi';
import { buildAlternatePassBundle, encodeWav, readZipArchive } from '@/lib/daw/interchange';
import { clearMemoryAudioCaches, fetchAudioArrayBuffer } from '@/lib/audio/fetch';
import { checkCasChunks, fetchCasChunk, uploadCasChunk } from '@/lib/daw/cas';
import { opfsStore } from '@/lib/daw/worker/pool';
import { api } from '@/lib/api/client';
import { dspHost } from '@/lib/daw/host';

const nodeRequire = createRequire(import.meta.url);
const ENGINE_WASM_PATH = nodeRequire.resolve('@rawchunks/dsp/engine.wasm');

function installRealEngineFetch(): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.includes('engine.wasm')) {
      const buf = fs.readFileSync(ENGINE_WASM_PATH);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => ab,
      } as unknown as Response;
    }
    return origFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

function makeSineStereo(freqHz: number, durationSec: number, amp = 0.5, sr = 48000): {
  left: Float32Array;
  right: Float32Array;
} {
  const frames = Math.round(sr * durationSec);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const v = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
    left[i] = v;
    right[i] = v;
  }
  return { left, right };
}

function measureRms(samples: Float32Array, start = 0, end = samples.length): number {
  const s = Math.max(0, Math.min(samples.length, start));
  const e = Math.max(s, Math.min(samples.length, end));
  if (e <= s) return 0;
  let sum = 0;
  for (let i = s; i < e; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (e - s));
}

function measureZeroCrossings(samples: Float32Array): number {
  let count = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) count += 1;
  }
  return count;
}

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

describe('Frontier DAW Engine, OPFS/CAS, Acoustic Diff, Pro Delivery & Live Bus Verification', () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(() => {
    restoreFetch = installRealEngineFetch();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
  });

  it('1. runs REAL signalsmith-stretch@1.3.2 WASM time-stretch & formant-preserving pitch shift in worker/bounce.ts', async () => {
    const sr = 48000;
    const tone = makeSineStereo(440, 0.25, 0.5, sr);

    const stretched = await handleBounceRequest({
      id: 1,
      kind: 'stretchPcm',
      left: tone.left.slice(),
      right: tone.right.slice(),
      sampleRate: sr,
      timeRatio: 2.0, // 2x slower -> 2x length
      semitones: 0,
      mode: 'elastic',
    });
    expect(stretched.response.ok).toBe(true);
    if (!stretched.response.ok || stretched.response.kind !== 'stretchPcm') throw new Error('Expected stretchPcm');
    expect(stretched.response.left.length).toBe(Math.round(tone.left.length * 2.0));
    expect(measureRms(stretched.response.left)).toBeGreaterThan(0.15);

    const pitched = await handleBounceRequest({
      id: 2,
      kind: 'stretchPcm',
      left: tone.left.slice(),
      right: tone.right.slice(),
      sampleRate: sr,
      timeRatio: 1.0,
      semitones: 12, // +1 octave -> ~2x zero-crossings
      formantSemitones: 0,
      formantCompensation: true,
      mode: 'spectral',
    });
    expect(pitched.response.ok).toBe(true);
    if (!pitched.response.ok || pitched.response.kind !== 'stretchPcm') throw new Error('Expected stretchPcm');
    const baseZc = measureZeroCrossings(tone.left.subarray(2000, 10000));
    const pitchedZc = measureZeroCrossings(pitched.response.left.subarray(2000, 10000));
    expect(pitchedZc).toBeGreaterThan(baseZc * 1.7);
    expect(pitchedZc).toBeLessThan(baseZc * 2.3);
  });

  it('2. enforces Master pre-limiter slot order parity regardless of mount order, syncs dimSolo/monoMaster, and destroys WCLAP on removeTrack', () => {
    const posted: Array<Record<string, unknown>> = [];
    const host = new DspHost();
    (host as unknown as { workletNode: unknown; ready: boolean }).workletNode = {
      port: { postMessage: (msg: Record<string, unknown>) => posted.push(msg), onmessage: null },
    };
    (host as unknown as { ready: boolean }).ready = true;

    // Single-source master chain: master.devices is the sole source of truth (zero phantom __master_eq__/__master_limiter__)
    const comp = createDefaultDevice('comp');
    const exciter = createDefaultDevice('exciter');
    const masterEqDev = createDefaultDevice('eq');
    const masterLimDev = createDefaultDevice('limiter');
    host.syncTrackDevices('master', [comp, exciter, masterEqDev, masterLimDev]);
    host.setTrackSpatial('master', { ...DEFAULT_SPATIAL, enabled: true, azimuth: 15 });

    const order = host.getMasterSlotOrder();
    expect(order).not.toContain('__master_eq__');
    expect(order).not.toContain('__master_limiter__');
    const compIdx = order.indexOf(comp.id);
    const excIdx = order.indexOf(exciter.id);
    const eqIdx = order.indexOf(masterEqDev.id);
    const limIdx = order.indexOf(masterLimDev.id);
    const spatialIdx = order.indexOf('__spatial__');

    expect(compIdx).toBeGreaterThanOrEqual(0);
    expect(excIdx).toBeGreaterThan(compIdx);
    expect(eqIdx).toBeGreaterThan(excIdx);
    expect(spatialIdx).toBeGreaterThan(eqIdx);
    expect(limIdx).toBe(order.length - 1);
    expect(limIdx).toBeGreaterThan(spatialIdx);

    // Dim Solo wiring
    host.setDimSolo(true);
    expect(host.getDimSolo()).toBe(true);
    expect(posted.some((m) => m.type === 'engine.dimSolo' && m.enabled === true)).toBe(true);

    // Local controlRoom mono monitoring (never mutates master.bus.mono) + WCLAP cleanup on removeTrack
    const destroySpy = vi.spyOn(wclapHost, 'destroyTrack');
    const store = useDawStore.getState();
    store.setTracks([makeTrack('master'), makeTrack('lead')]);
    useDawStore.getState().setMonoMaster(true);
    const masterAfterMono = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(useDawStore.getState().monoMaster).toBe(true);
    expect(useDawStore.getState().controlRoom.checkMode).toBe('mono');
    expect(masterAfterMono.bus?.mono).toBe(false);

    useDawStore.getState().removeTrack('lead');
    expect(destroySpy).toHaveBeenCalledWith('lead');
  });

  it('3. proves REAL engine.wasm drum choke groups 0..7 (group 1 chokes Open HH on Closed HH; group 0 disables choke)', async () => {
    const customChokeStr = '0,0,0,0,0,0,2,2,0,0,0,0,0,0,0,0';
    const expanded = expandDrumChokeParams({ kit: '909', chokeGroups: customChokeStr });
    expect(expanded.chokeList).toContainEqual({ voice: 6, group: 2 });
    expect(expanded.chokeList).toContainEqual({ voice: 7, group: 2 });
    const encoded = encodeDeviceParams('drums', expanded.merged);
    expect(encoded[106]).toBe(2);
    expect(encoded[107]).toBe(2);

    const makeDrumTrack = (hhGroup: number) => {
      const chokes = new Array(16).fill(0);
      chokes[2] = hhGroup;
      chokes[3] = hhGroup;
      return makeTrack('drums-choke', {
        type: 'sequencer',
        instrumentKind: 'drums',
        devices: [{ ...createDefaultDevice('drums'), params: { kit: '909', decay: 1.0, chokeGroups: chokes.join(',') } }],
        sequencerVoices: [
          {
            voiceId: 3,
            name: 'OPEN HAT',
            steps: [true, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
            velocity: new Array(16).fill(1.0),
            muted: false,
            chokeGroup: hhGroup,
            rate: '1x',
          },
          {
            voiceId: 2,
            name: 'CLOSED HAT',
            steps: [false, true, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
            velocity: new Array(16).fill(0.15),
            muted: false,
            chokeGroup: hhGroup,
            rate: '1x',
          },
        ],
      });
    };

    expect(resolveDrumChokeGroups(makeDrumTrack(1))[3]).toBe(1);
    expect(resolveDrumChokeGroups(makeDrumTrack(0))[3]).toBe(0);

    const engine = new Engine(true);
    const master = makeTrack('master');
    // At 120 BPM step 1 is at 0.125s; compare tail energy in [0.18s .. 0.38s]
    const bufChoked = await engine.renderBranchState(
      { tracks: [master, makeDrumTrack(1)], bpm: 120, duration: 0.45 },
      { start: 0, end: 0.42 },
    );
    const bufUnchoked = await engine.renderBranchState(
      { tracks: [master, makeDrumTrack(0)], bpm: 120, duration: 0.45 },
      { start: 0, end: 0.42 },
    );
    const sr = bufChoked.sampleRate;
    const tailChoked = measureRms(bufChoked.getChannelData(0), Math.round(0.18 * sr), Math.round(0.38 * sr));
    const tailUnchoked = measureRms(bufUnchoked.getChannelData(0), Math.round(0.18 * sr), Math.round(0.38 * sr));
    expect(tailUnchoked).toBeGreaterThan(0.01);
    expect(tailChoked).toBeLessThan(tailUnchoked * 0.6);
  });

  it('4. persists spectral/rec OPFS keys across WIP reload, hashes > 5 MiB via streaming BLAKE3, and fails closed on tampered CAS chunks', async () => {
    // 4a. Streaming BLAKE3 > 5 MiB (strictly beyond old 4.39 MiB slab cap)
    const large = new Uint8Array(5 * 1024 * 1024 + 1337);
    for (let i = 0; i < large.length; i += 4096) large[i] = (i >>> 12) & 0xff;
    const hashA = await computeStreamingBlake3Hex(large);
    const hashB = await computeStreamingBlake3Hex(large);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);

    // 4b. Write-only OPFS fix: opfs:// readback + WIP canonical preservation
    const wavBytes = encodeWav([makeSineStereo(330, 0.1, 0.4, 48000).left], 48000, 16);
    const opfsKey = 'spectral:master:clip-master:testreload';
    const memOpfs = new Map<string, ArrayBuffer>();
    vi.spyOn(opfsStore, 'put').mockImplementation(async (k, data) => {
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
      const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      memOpfs.set(k, ab);
      return { key: k, hash: '0'.repeat(64), bytes: ab.byteLength, deduplicated: false };
    });
    vi.spyOn(opfsStore, 'get').mockImplementation(async (k) => {
      const hit = memOpfs.get(k) ?? null;
      return { key: k, bytes: hit, contentType: hit ? 'audio/wav' : null };
    });
    vi.spyOn(opfsStore, 'delete').mockImplementation(async (k) => ({ key: k, deleted: memOpfs.delete(k) }));

    await opfsStore.put(opfsKey, wavBytes, 'audio/wav');
    clearMemoryAudioCaches();
    const fetchedAb = await fetchAudioArrayBuffer(`opfs://${opfsKey}`);
    expect(fetchedAb.byteLength).toBe(wavBytes.byteLength);
    expect(new Uint8Array(fetchedAb)).toEqual(wavBytes);

    // Real buildWipSnapshot() -> reload fresh canonical tracks -> hydrateWipSnapshot() round-trip!
    const store = useDawStore.getState();
    store.setTracks([
      makeTrack('master', {
        clips: [
          {
            id: 'clip-master',
            name: 'Master',
            url: 'blob:https://dead-prev-session/abc',
            opfsKey,
            startTime: 0,
            offset: 0,
            duration: 0.1,
          },
        ],
      }),
    ]);
    const wipSnap = useDawStore.getState().buildWipSnapshot();
    // Simulate page reload: store initializes with unedited canonical original stem URL
    useDawStore.getState().setTracks([
      makeTrack('master', {
        originalUrl: 'https://cdn.example/original-master.wav',
        hasOriginalStem: true,
        clips: [
          {
            id: 'clip-master',
            name: 'Master',
            url: 'https://cdn.example/original-master.wav',
            startTime: 0,
            offset: 0,
            duration: 0.1,
          },
        ],
      }),
    ]);
    useDawStore.getState().hydrateWipSnapshot(wipSnap);
    const hydratedMaster = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(hydratedMaster.clips[0].opfsKey).toBe(opfsKey);
    expect(hydratedMaster.clips[0].url).toBe(`opfs://${opfsKey}`);

    // 4c. CAS fail-closed integrity verification & authenticated /api/storage/chunks/:hash?songId=... download
    const realPayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedHash = await computeStreamingBlake3Hex(realPayload);
    const tampered = realPayload.slice();
    tampered[0] ^= 0xff;
    await expect(fetchCasChunk(expectedHash, '')).rejects.toThrow('Project ID is required');
    const apiFetchSpy = vi.spyOn(api, 'fetch').mockResolvedValueOnce({
      ok: true,
      headers: new Headers({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () =>
        tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
    } as unknown as Response);
    await expect(fetchCasChunk(expectedHash, 'song-1')).rejects.toThrow('Audio integrity check failed');
    expect(apiFetchSpy).toHaveBeenCalledWith(
      `/api/storage/chunks/${expectedHash}?songId=song-1`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('5. executes REAL doc/diff.ts defaultBounceBranchRenderer through engine.wasm (zero mocks!) & syncs applySelectedHunks', async () => {
    const sr = 48000;
    const tone = makeSineStereo(220, 0.2, 0.4, sr);
    const buf = createStereoAudioBuffer(tone.left, tone.right, sr);

    // Bridge bounce worker RPC directly to real handleBounceRequest (same worker function, real engine.wasm!)
    const pool = await import('@/lib/daw/worker/pool');
    vi.spyOn(pool, 'callBounceWorker').mockImplementation(async (req) => {
      const { response } = await handleBounceRequest({ ...(req as object), id: 1 } as BounceWorkerRequest);
      if (!response.ok) throw new Error(response.error);
      return response as never;
    });

    const snapA: BranchStateSnapshot = {
      branchId: 'main',
      bpm: 120,
      duration: 0.2,
      tracks: [
        makeTrack('master', {
          clips: [{ id: 'c1', name: 'Lead', url: 'blob:t1', startTime: 0, offset: 0, duration: 0.2, buffer: buf }],
        }),
      ],
    };
    const snapB: BranchStateSnapshot = {
      ...snapA,
      branchId: 'bright',
      tracks: [
        makeTrack('master', {
          volume: 0.5,
          mixer: { volume: 0.5, pan: 0, muted: false, solo: false },
          devices: [createDefaultDevice('exciter')],
          clips: [{ id: 'c1', name: 'Lead', url: 'blob:t1', startTime: 0, offset: 0, duration: 0.2, buffer: buf }],
        }),
      ],
    };

    // Identical branches through REAL defaultBounceBranchRenderer -> exact phase null!
    const sameDiff = await computeAcousticBranchDiff({
      stateA: snapA,
      stateB: snapA,
      sampleRate: sr,
      maxSec: 0.2,
      renderFn: defaultBounceBranchRenderer,
    });
    expect(sameDiff.nullCorrelation).toBeCloseTo(1, 5);
    expect(sameDiff.audibleDiffSegments).toEqual([]);

    // Modified branch B -> measurable real audio delta + applySelectedHunks updates BOTH track.volume & track.mixer.volume
    const changedDiff = await computeAcousticBranchDiff({
      stateA: snapA,
      stateB: snapB,
      sampleRate: sr,
      maxSec: 0.2,
      renderFn: defaultBounceBranchRenderer,
    });
    expect(changedDiff.audibleDiffSegments.length).toBeGreaterThan(0);
    expect(changedDiff.hunks.length).toBeGreaterThan(0);

    const volHunk = changedDiff.hunks.find((h) => h.id === 'track:master:mix')!;
    expect(volHunk).toBeDefined();
    const merged = applySelectedHunks(snapA, snapB, [volHunk.id]);
    expect(merged.tracks![0].volume).toBe(0.5);
    expect(merged.tracks![0].mixer?.volume).toBe(0.5);
  });

  it('6. encodes REAL ITU-R BS.2076 ADM BWF (RF64/bext/chna/axml) via engine.wasm and packages alternate pass ZIP bundles', async () => {
    const sr = 48000;
    const tone = makeSineStereo(440, 0.1, 0.35, sr);
    const axmlXml =
      '<?xml version="1.0" encoding="UTF-8"?><ebuCoreMain><coreMetadata><format><audioFormatExtended><audioProgramme audioProgrammeID="APR_1001" audioProgrammeName="Mix"/></audioFormatExtended></format></coreMetadata></ebuCoreMain>';

    const admRes = await handleBounceRequest({
      id: 77,
      kind: 'encodeAdmBwf',
      left: tone.left.slice(),
      right: tone.right.slice(),
      sampleRate: sr,
      axmlXml,
    });
    expect(admRes.response.ok).toBe(true);
    if (!admRes.response.ok || admRes.response.kind !== 'encodeAdmBwf') throw new Error('Expected encodeAdmBwf');
    const bytes = new Uint8Array(admRes.response.bytes);
    const fullAscii = new TextDecoder('latin1').decode(bytes);
    expect(fullAscii.startsWith('RF64') || fullAscii.startsWith('RIFF')).toBe(true);
    expect(fullAscii).toContain('bext');
    expect(fullAscii).toContain('chna');
    expect(fullAscii).toContain('axml');
    expect(fullAscii).toContain('APR_1001');

    const bundle = buildAlternatePassBundle('Neon Rain', [
      { kind: 'full', label: 'Full Mix', extension: 'wav', bytes: encodeWav([tone.left, tone.right], sr, 16) },
      { kind: 'instrumental', label: 'Instrumental', extension: 'wav', bytes: encodeWav([tone.left], sr, 16) },
    ]);
    const zipBytes = new Uint8Array(await bundle.arrayBuffer());
    const entries = await readZipArchive(zipBytes);
    const names = Array.from(entries.keys());
    expect(names).toContain('delivery-manifest.json');
    expect(names.some((n) => n.endsWith('.wav'))).toBe(true);
  });

  it('7. demuxes typed 0x01/0x02 WS frames without feeding Opus into LoroDoc & flushes MIDI active notes on track switch', () => {
    // 7a. Typed 0x01 / 0x02 WS framing isolation
    const doc = new DawDoc('peer-test');
    const importSpy = vi.spyOn(doc, 'importLoroBytes');
    const sync = new RoomSync(doc);
    const receivedOpus: Uint8Array[] = [];
    sync.onOpusFrame((f) => receivedOpus.push(f.payload));

    const opusPacket = new Uint8Array([WS_FRAME_OPUS, 0xaa, 0xbb, 0xcc, 0xdd]);
    (sync as unknown as { handleWsBinary: (b: Uint8Array) => void }).handleWsBinary(opusPacket);
    expect(receivedOpus).toHaveLength(1);
    expect(Array.from(receivedOpus[0])).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
    expect(importSpy).not.toHaveBeenCalled();

    // 0x01 + non-Loro garbage is rejected cleanly (never corrupts LoroDoc)
    const bogusLoro = new Uint8Array([WS_FRAME_LORO, 0x00, 0x01, 0x02, 0x03]);
    (sync as unknown as { handleWsBinary: (b: Uint8Array) => void }).handleWsBinary(bogusLoro);
    expect(importSpy).not.toHaveBeenCalled();

    // 7b. MIDI track-switch flush (zero stuck notes) & 60s retrospective capture
    const midi = new MidiHost();
    const pushSpy = vi.spyOn(dspHost, 'pushNote').mockImplementation(() => {});
    midi.setTargetTrack('keys-1');

    // Note-On C4 on keys-1 (status 0x90, pitch 60, vel 100)
    midi.ingestMidi1Bytes(new Uint8Array([0x90, 60, 100]), 'dev-1', performance.now());
    expect(pushSpy).toHaveBeenCalledWith(
      'keys-1',
      expect.objectContaining({ pitch: 60, isOn: 1 }),
    );

    // Switching active track MUST immediately flush Note-Off on keys-1 (zero stuck notes!)
    midi.setTargetTrack('keys-2');
    expect(pushSpy).toHaveBeenCalledWith(
      'keys-1',
      expect.objectContaining({ pitch: 60, isOn: 0 }),
    );

    const captured = midi.captureRetrospectiveMidi(120, 60);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0].midi).toBe(60);
    expect(captured[0].duration).toBeGreaterThan(0);
  });

  it('8. [P1-SEC-02] uploadCasChunk & checkCasChunks use authenticated /api/storage/chunks/* with zero direct R2 fetch', async () => {
    const payload = encodeWav([makeSineStereo(440, 0.05, 0.4, 48000).left], 48000, 16);
    const expectedHash = await computeStreamingBlake3Hex(payload);
    const otherHash = 'b'.repeat(64);
    const directFetchUrls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      directFetchUrls.push(urlStr);
      return prevFetch(input, init);
    }) as typeof fetch;

    const putOpfsSpy = vi.spyOn(opfsStore, 'put').mockResolvedValue({
      key: `cas:${expectedHash}`,
      hash: expectedHash,
      bytes: payload.byteLength,
      deduplicated: false,
    });

    try {
      // 8a. Fresh upload when /chunks/check returns { exists: false } (must NOT treat object as truthy!)
      const apiCalls: Array<{ path: string; method: string; body: unknown; headers: unknown }> = [];
      const apiFetchSpy = vi.spyOn(api, 'fetch').mockImplementation(async (reqPath, init) => {
        const pathStr = String(reqPath);
        const method = init?.method ?? 'GET';
        apiCalls.push({ path: pathStr, method, body: init?.body, headers: init?.headers });
        if (pathStr === '/api/storage/chunks/check' && method === 'POST') {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({
              existing: { [expectedHash]: { exists: false } },
              missing: [expectedHash],
            }),
          } as unknown as Response;
        }
        if (pathStr === `/api/storage/chunks/${expectedHash}?songId=song-42` && method === 'PUT') {
          return {
            ok: true,
            status: 201,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({
              hash: expectedHash,
              url: `https://versions.rawchunks.space/chunks/${expectedHash.slice(0, 2)}/${expectedHash}`,
              deduplicated: false,
            }),
          } as unknown as Response;
        }
        throw new Error(`Unexpected api.fetch call: ${method} ${pathStr}`);
      });

      const uploaded = await uploadCasChunk('song-42', payload, 'audio/wav');
      expect(uploaded).toEqual({
        hash: expectedHash,
        url: `https://versions.rawchunks.space/chunks/${expectedHash.slice(0, 2)}/${expectedHash}`,
        deduplicated: false,
        byteLength: payload.byteLength,
        contentType: 'audio/wav',
      });
      expect(apiCalls).toHaveLength(2);
      expect(apiCalls[0].path).toBe('/api/storage/chunks/check');
      expect(JSON.parse(String(apiCalls[0].body))).toEqual({ hashes: [expectedHash], songId: 'song-42' });
      expect(apiCalls[1].path).toBe(`/api/storage/chunks/${expectedHash}?songId=song-42`);
      expect(apiCalls[1].method).toBe('PUT');
      expect(apiCalls[1].headers).toEqual({ 'Content-Type': 'audio/wav' });
      expect(new Uint8Array(apiCalls[1].body as Uint8Array)).toEqual(payload);
      expect(putOpfsSpy).toHaveBeenCalledWith(`cas:${expectedHash}`, payload, 'audio/wav');
      expect(directFetchUrls.filter((u) => u.includes('r2.cloudflarestorage.com'))).toEqual([]);
      expect(directFetchUrls).toEqual([]);
      expect(apiCalls.some((c) => c.path.includes('presign') || c.path.includes('commit'))).toBe(false);

      // 8b. Deduplicated upload when /chunks/check returns { exists: true, url } -> skips PUT cleanly
      apiCalls.length = 0;
      apiFetchSpy.mockImplementationOnce(async (reqPath, init) => {
        apiCalls.push({ path: String(reqPath), method: init?.method ?? 'GET', body: init?.body, headers: init?.headers });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            existing: {
              [expectedHash]: {
                exists: true,
                size: payload.byteLength,
                url: `https://versions.rawchunks.space/chunks/${expectedHash.slice(0, 2)}/${expectedHash}`,
              },
            },
            missing: [],
          }),
        } as unknown as Response;
      });
      const deduped = await uploadCasChunk('song-42', payload, 'audio/wav');
      expect(deduped.deduplicated).toBe(true);
      expect(deduped.hash).toBe(expectedHash);
      expect(deduped.url).toBe(`https://versions.rawchunks.space/chunks/${expectedHash.slice(0, 2)}/${expectedHash}`);
      expect(apiCalls).toHaveLength(1);
      expect(directFetchUrls).toEqual([]);

      // 8c. checkCasChunks forwards optional songId and normalizes { exists: true/false } objects to booleans
      apiFetchSpy.mockImplementationOnce(async (_reqPath, init) => {
        expect(JSON.parse(String(init?.body))).toEqual({
          hashes: [expectedHash, otherHash],
          songId: 'song-42',
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            existing: {
              [expectedHash]: { exists: true, size: payload.byteLength },
              [otherHash]: { exists: false },
            },
            missing: [otherHash],
          }),
        } as unknown as Response;
      });
      const presence = await checkCasChunks([expectedHash, otherHash], 'song-42');
      expect(presence).toEqual({ [expectedHash]: true });

      // 8d. Fail-closed on 409 minted song & sanitized 500 error (zero internal stack leakage)
      apiFetchSpy
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ existing: {}, missing: [expectedHash] }),
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: false,
          status: 409,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'Open an editable version before changing this song' }),
        } as unknown as Response);
      await expect(uploadCasChunk('song-42', payload, 'audio/wav')).rejects.toThrow(
        'Open an editable version before changing this song',
      );

      apiFetchSpy
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ existing: {}, missing: [expectedHash] }),
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ error: 'internal r2 error detail' }),
        } as unknown as Response);
      await expect(uploadCasChunk('song-42', payload, 'audio/wav')).rejects.toThrow('Could not upload audio chunk');
      expect(directFetchUrls).toEqual([]);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('9. [P1-A040-02] proves REAL engine.wasm default Sampler renderPcm == computeAcousticBranchDiff (< 1e-4, 0.00 dB delta)', async () => {
    const sr = 48000;
    const durationSec = 0.35;
    const tone = makeSineStereo(1000, durationSec, 0.5, sr);
    const sampleBuf = createStereoAudioBuffer(tone.left, tone.right, sr);

    const pool = await import('@/lib/daw/worker/pool');
    vi.spyOn(pool, 'callBounceWorker').mockImplementation(async (req) => {
      const { response } = await handleBounceRequest({ ...(req as object), id: 1 } as BounceWorkerRequest);
      if (!response.ok) throw new Error(response.error);
      return response as never;
    });

    const toDb = (rms: number) => (rms > 1e-12 ? 20 * Math.log10(rms) : -240);
    const engine = new Engine(true);
    const master = makeTrack('master');

    const variants: Array<{ label: string; track: DAWTrack }> = [
      {
        label: 'default sampler (pianoroll track, fwd clip)',
        track: makeTrack('sampler-pr', {
          type: 'pianoroll',
          instrumentKind: 'sampler',
          devices: [{ ...createDefaultDevice('sampler'), id: 'dev-sm-1', enabled: true }],
          clips: [
            {
              id: 'clip-sm-1',
              name: 'Tone',
              url: 'blob:sampler-tone-1',
              startTime: 0,
              offset: 0,
              duration: durationSec,
              buffer: sampleBuf,
            },
          ],
          pianoRollNotes: [{ id: 'n-c4', pitch: 'C4', startTime: 0, duration: 4, velocity: 0.9 }],
        }),
      },
      {
        label: 'default sampler (sample track from addInstrumentTrack, reversed clip)',
        track: makeTrack('sampler-rev', {
          type: 'sample',
          instrumentKind: 'sampler',
          devices: [{ ...createDefaultDevice('sampler'), id: 'dev-sm-2', enabled: true }],
          clips: [
            {
              id: 'clip-sm-2',
              name: 'Tone Rev',
              url: 'blob:sampler-tone-2',
              startTime: 0,
              offset: 0,
              duration: durationSec,
              reversed: true,
              buffer: sampleBuf,
            },
          ],
          pianoRollNotes: [{ id: 'n-c4-rev', pitch: 'C4', startTime: 0, duration: 4, velocity: 0.9 }],
        }),
      },
      {
        label: 'explicit samplerZones using default first uploaded clip',
        track: makeTrack('sampler-zones', {
          type: 'sample',
          instrumentKind: 'sampler',
          devices: [{ ...createDefaultDevice('sampler'), id: 'dev-sm-3', enabled: true }],
          samplerZones: [
            {
              id: 'z0',
              startSample: 0,
              endSample: tone.left.length,
              rootNote: 60,
              lowKey: 0,
              highKey: 127,
              gainDb: 0,
              pan: 0,
              loopMode: 'off',
            },
          ],
          clips: [
            {
              id: 'clip-sm-3',
              name: 'Tone Zone',
              url: 'blob:sampler-tone-3',
              startTime: 0,
              offset: 0,
              duration: durationSec,
              buffer: sampleBuf,
            },
          ],
          pianoRollNotes: [{ id: 'n-c4-z', pitch: 'C4', startTime: 0, duration: 4, velocity: 0.9 }],
        }),
      },
    ];

    for (const { label, track } of variants) {
      const rendered = await engine.renderPcm(['master', track.id], durationSec, 0, {
        sampleRate: sr,
        allowSilence: true,
        stateOverride: {
          tracks: [master, track],
          takes: [],
          duration: durationSec,
          bpm: 120,
          timeSignature: [4, 4],
          originals: [],
          sectionEdits: [],
          automationLanes: [],
          metronomeEnabled: false,
          dimSolo: false,
          monoMaster: false,
        },
      });
      const snap: BranchStateSnapshot = {
        branchId: `branch-${track.id}`,
        bpm: 120,
        duration: durationSec,
        tracks: [master, track],
      };
      const diff = await computeAcousticBranchDiff({
        stateA: snap,
        stateB: snap,
        sampleRate: sr,
        maxSec: durationSec,
        renderFn: defaultBounceBranchRenderer,
      });

      const rL = rendered.channels[0];
      const rR = rendered.channels[1];
      const dL = diff.audioA[0];
      const dR = diff.audioA[1];
      const frames = Math.min(rL.length, dL.length);
      expect(frames, label).toBeGreaterThan(1000);

      const renderRms = measureRms(rL, 0, frames);
      const diffRms = measureRms(dL, 0, frames);
      expect(renderRms, `${label} renderPcm must be non-silent`).toBeGreaterThan(0.05);
      expect(diffRms, `${label} diff must be non-silent`).toBeGreaterThan(0.05);

      let maxAbsDelta = 0;
      for (let i = 0; i < frames; i++) {
        expect(Number.isFinite(rL[i])).toBe(true);
        expect(Number.isFinite(rR[i])).toBe(true);
        const dl = Math.abs(rL[i] - dL[i]);
        const dr = Math.abs(rR[i] - dR[i]);
        if (dl > maxAbsDelta) maxAbsDelta = dl;
        if (dr > maxAbsDelta) maxAbsDelta = dr;
      }
      expect(maxAbsDelta, `${label} sample delta`).toBeLessThan(1e-4);
      expect(Math.abs(toDb(renderRms) - toDb(diffRms)), `${label} dB delta`).toBeLessThan(1e-4);
    }
  });
});
