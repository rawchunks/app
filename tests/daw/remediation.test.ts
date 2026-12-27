import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { api, getSignedSessionPayload, setSignedSessionToken } from '../../src/lib/api/client';
import { setCachedDecodedAudioBuffer } from '../../src/lib/audio/fetch';
import { readPeaks } from '../../src/lib/audio/peaks';
import { computePhaseNullMetrics } from '../../src/lib/daw/doc/diff';
import { Engine } from '../../src/lib/daw/engine';
import { DITHER_SHAPE_MAP, DspHost, MONITOR_CHECK_MAP } from '../../src/lib/daw/host';
import {
  deflateRawBytes,
  exportDawProjectBytes,
  importDawProject,
  readZipArchive,
  renderAdmBwfOffThread,
} from '../../src/lib/daw/interchange';
import { parseHexOrRgba } from '../../src/lib/daw/render/gl';
import { parseColorRgba } from '../../src/lib/daw/render/gpu';
import { dawDoc, hydrateStoreFromLoro, syncStoreToLoro, useDawStore } from '../../src/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  type DAWTrack,
  type PitchBlob,
} from '../../src/lib/daw/types';
import { RCST_CHUNKS, allocClapHost, fetchPluginShelf } from '../../src/lib/daw/wclap';
import { handleBounceRequest } from '../../src/lib/daw/worker/bounce';
import { PackfileEngine } from '../../src/lib/daw/worker/opfs';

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
    copyToChannel: () => { },
  } as unknown as AudioBuffer;
}

function makeSine(freq: number, sr: number, frames: number, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  const w = (2 * Math.PI * freq) / sr;
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin(w * i);
  return out;
}

function decodeWavFloat(ab: ArrayBuffer): { sampleRate: number; channels: number; bitsPerSample: number; left: Float32Array; right: Float32Array } {
  const dv = new DataView(ab);
  let pos = 12;
  let fmtCode = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataStart = 0;
  let dataSize = 0;
  while (pos + 8 <= ab.byteLength) {
    const id = String.fromCharCode(dv.getUint8(pos), dv.getUint8(pos + 1), dv.getUint8(pos + 2), dv.getUint8(pos + 3));
    const size = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      fmtCode = dv.getUint16(pos + 8, true);
      channels = dv.getUint16(pos + 10, true);
      sampleRate = dv.getUint32(pos + 12, true);
      bitsPerSample = dv.getUint16(pos + 22, true);
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataSize = size;
      break;
    }
    pos += 8 + size + (size & 1);
  }
  const bytesPerSample = bitsPerSample / 8;
  const frames = Math.floor(dataSize / (channels * bytesPerSample));
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const readSample = (byteOff: number): number => {
    if (fmtCode === 3 && bitsPerSample === 32) return dv.getFloat32(byteOff, true);
    if (bitsPerSample === 24) {
      const b0 = dv.getUint8(byteOff);
      const b1 = dv.getUint8(byteOff + 1);
      const b2 = dv.getUint8(byteOff + 2);
      let v = b0 | (b1 << 8) | (b2 << 16);
      if (v & 0x800000) v |= ~0xffffff;
      return v / 8388608;
    }
    return dv.getInt16(byteOff, true) / 32768;
  };
  for (let i = 0; i < frames; i++) {
    const base = dataStart + i * channels * bytesPerSample;
    left[i] = readSample(base);
    right[i] = channels >= 2 ? readSample(base + bytesPerSample) : left[i];
  }
  return { sampleRate, channels, bitsPerSample, left, right };
}

function bandEnergyDft(signal: Float32Array, sr: number, fLow: number, fHigh: number): number {
  const n = Math.min(signal.length, 4096);
  const kMin = Math.max(1, Math.floor((fLow * n) / sr));
  const kMax = Math.min(Math.floor(n / 2) - 1, Math.ceil((fHigh * n) / sr));
  let energy = 0;
  for (let k = kMin; k <= kMax; k += 4) {
    let re = 0;
    let im = 0;
    const w = (-2 * Math.PI * k) / n;
    for (let i = 0; i < n; i++) {
      const a = w * i;
      re += signal[i] * Math.cos(a);
      im += signal[i] * Math.sin(a);
    }
    energy += (re * re + im * im) / (n * n);
  }
  return energy;
}

beforeAll(() => {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.includes('engine.wasm')) {
      const bytes = fs.readFileSync(path.join(DSP_DIST, 'engine.wasm'));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
    }
    if (urlStr.includes('shelf.json')) {
      const bytes = fs.readFileSync(path.join(DSP_DIST, 'shelf.json'));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const assetIdx = urlStr.indexOf('/assets/');
    if (assetIdx >= 0 && urlStr.endsWith('.bin')) {
      const name = urlStr.slice(assetIdx + '/assets/'.length);
      const bytes = fs.readFileSync(path.join(DSP_DIST, 'assets', name));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (urlStr.includes('hrir.bin')) {
      const bytes = fs.readFileSync(path.join(DSP_DIST, 'assets', 'hrir.bin'));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    const plugIdx = urlStr.indexOf('/plugins/');
    if (plugIdx >= 0 && urlStr.endsWith('.wasm')) {
      const name = urlStr.slice(plugIdx + '/plugins/'.length);
      const bytes = fs.readFileSync(path.join(DSP_DIST, 'plugins', name));
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
    }
    return realFetch(input, init);
  });
});

describe('Pass 1 App Core Remediation Proof Suite (Items #1–#13)', () => {
  it('#1 [P0 Auth] api.getSignedSessionPayload decodes valid tokens and rejects expired/mismatched addresses', () => {
    const addr = `0x${'a'.repeat(40)}`;
    const other = `0x${'f'.repeat(40)}`;
    const b64url = (obj: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');

    const nowSec = Math.floor(Date.now() / 1000);
    const validToken = `${b64url({ sub: addr, evm: addr, exp: nowSec + 600 })}.sig`;
    setSignedSessionToken(validToken);
    expect(typeof api.getSignedSessionPayload).toBe('function');
    const decoded = api.getSignedSessionPayload(addr);
    expect(decoded?.sub).toBe(addr);
    expect(decoded?.evm).toBe(addr);
    expect(getSignedSessionPayload(other)).toBeNull();

    const expiredToken = `${b64url({ sub: addr, evm: addr, exp: nowSec - 60 })}.sig`;
    setSignedSessionToken(expiredToken);
    expect(api.getSignedSessionPayload(addr)).toBeNull();
    setSignedSessionToken(null);
  });

  it('#2 [P0 OPFS Multi-Tab] two concurrent PackfileEngines share strict exclusive SyncAccessHandles with 0 lock collisions and 0 handles open at rest', async () => {
    const files = new Map<string, Uint8Array>();
    const openByFile = new Map<string, number>();
    let maxConcurrentPerFile = 0;
    const lockQueues = new Map<string, Promise<unknown>>();

    vi.stubGlobal('navigator', {
      locks: {
        request: async <T,>(
          name: string,
          optsOrCb: Record<string, unknown> | (() => Promise<T>),
          maybeCb?: () => Promise<T>,
        ): Promise<T> => {
          const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
          const prev = lockQueues.get(name) ?? Promise.resolve();
          let release!: () => void;
          const next = new Promise<void>((r) => {
            release = r;
          });
          lockQueues.set(name, prev.then(() => next));
          await prev;
          try {
            return await cb();
          } finally {
            release();
          }
        },
      },
    });

    const createHandle = (name: string) => ({
      createSyncAccessHandle: async () => {
        const cur = openByFile.get(name) ?? 0;
        if (cur > 0) {
          throw new Error(
            'Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file',
          );
        }
        openByFile.set(name, cur + 1);
        maxConcurrentPerFile = Math.max(maxConcurrentPerFile, cur + 1);
        let closed = false;
        return {
          getSize: () => files.get(name)?.byteLength ?? 0,
          read: (buf: ArrayBufferView, opts?: { at?: number }) => {
            if (closed) throw new Error('Handle closed');
            const src = files.get(name) ?? new Uint8Array(0);
            const at = opts?.at ?? 0;
            const dst = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const slice = src.subarray(at, at + dst.byteLength);
            dst.set(slice);
            return slice.byteLength;
          },
          write: (buf: ArrayBufferView | ArrayBuffer, opts?: { at?: number }) => {
            if (closed) throw new Error('Handle closed');
            const src =
              buf instanceof ArrayBuffer
                ? new Uint8Array(buf)
                : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            const at = opts?.at ?? 0;
            const curBuf = files.get(name) ?? new Uint8Array(0);
            const nextLen = Math.max(curBuf.byteLength, at + src.byteLength);
            const merged = new Uint8Array(nextLen);
            merged.set(curBuf);
            merged.set(src, at);
            files.set(name, merged);
            return src.byteLength;
          },
          truncate: (size: number) => {
            const curBuf = files.get(name) ?? new Uint8Array(0);
            const next = new Uint8Array(size);
            next.set(curBuf.subarray(0, Math.min(size, curBuf.byteLength)));
            files.set(name, next);
          },
          flush: () => { },
          close: () => {
            if (!closed) {
              closed = true;
              openByFile.set(name, Math.max(0, (openByFile.get(name) ?? 1) - 1));
            }
          },
        };
      },
    });

    const fakeRoot = {
      getDirectoryHandle: async () => fakeRoot,
      getFileHandle: async (name: string) => createHandle(name),
    };

    const tabA = new PackfileEngine({ getRootDirectory: async () => fakeRoot, tabId: 'tab-a' });
    const tabB = new PackfileEngine({ getRootDirectory: async () => fakeRoot, tabId: 'tab-b' });

    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      const payloadA = new Uint8Array(128).fill(i & 0xff);
      const payloadB = new Uint8Array(128).fill((i + 100) & 0xff);
      ops.push(tabA.put(`shared-key-${i % 8}`, payloadA.buffer.slice(0), 'audio/wav'));
      ops.push(tabB.put(`shared-key-${(i + 1) % 8}`, payloadB.buffer.slice(0), 'audio/wav'));
      ops.push(tabA.get(`shared-key-${i % 8}`));
      ops.push(tabB.readRange(`shared-key-${(i + 1) % 8}`, 0, 64));
    }
    await Promise.all(ops);

    const statA = await tabA.stat();
    const statB = await tabB.stat();
    expect(maxConcurrentPerFile).toBe(1);
    expect(statA.openHandles).toBe(0);
    expect(statB.openHandles).toBe(0);
    for (const openCount of openByFile.values()) {
      expect(openCount).toBe(0);
    }
    await tabA.dispose();
    await tabB.dispose();
  });

  it('#3 [P0 Single-Source Master Chain] honors -0.2 dBTP master.devices limiter ceiling without phantom -1.0 dBFS crush', async () => {
    const sr = 48000;
    const hot = makeSine(440, sr, sr / 2, 0.99);
    const clipUrl = 'blob:remediation-hot-ceiling';
    setCachedDecodedAudioBuffer(clipUrl, makeFakeAudioBuffer(hot, hot, sr));

    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'audio',
      color: '#00ff41',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        {
          id: 'master-lim-only',
          kind: 'limiter',
          name: 'Master Limiter',
          enabled: true,
          params: { ceilDb: -0.2, driveDb: 6.0, releaseMs: 80, lookaheadMs: 2.0 },
        },
      ],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [{ id: 'c-hot', name: 'Hot', url: clipUrl, startTime: 0, offset: 0, duration: 0.5 }],
    };

    const engine = new Engine(true, false, {
      getState: () => ({
        tracks: [masterTrack],
        takes: [],
        duration: 0.5,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => { },
      setAuditionId: () => { },
      setSequencerStep: () => { },
    });

    const pcm = await engine.renderPcm(['master'], 0.5, 0, { sampleRate: sr });
    let peak = 0;
    for (let i = 0; i < pcm.channels[0].length; i++) {
      peak = Math.max(peak, Math.abs(pcm.channels[0][i]));
    }
    const peakDb = 20 * Math.log10(Math.max(1e-9, peak));
    // Must honor -0.2 dBTP (NEVER crushed to -1.00 dBFS by a legacy second limiter!)
    expect(peakDb).toBeGreaterThan(-0.55);
    expect(peakDb).toBeLessThanOrEqual(-0.05);

    const host = new DspHost();
    expect(host.getMasterSlotOrder()).not.toContain('__master_eq__');
    expect(host.getMasterSlotOrder()).not.toContain('__master_limiter__');
  });

  it('#4 [P0 Dither & Tail Ringout] aligns enum, proves F-weighted WAV noise shaping in Rust WASM, and captures >1s reverb tail ringout', async () => {
    expect(DITHER_SHAPE_MAP).toEqual({ none: 0, tpdf: 1, shaped: 2 });
    expect(MONITOR_CHECK_MAP).toEqual({ stereo: 0, mono: 1, sides: 2, phone: 3, small: 4, sub: 5 });

    const sr = 48000;
    const frames = 8192;
    const quiet = makeSine(997, sr, frames, 0.0005);

    const resTpdf = await handleBounceRequest({
      id: 1,
      kind: 'encodeWav',
      left: quiet.slice(),
      right: quiet.slice(),
      sampleRate: sr,
      bitDepth: 16,
      ditherShape: 'tpdf',
    });
    const resShaped = await handleBounceRequest({
      id: 2,
      kind: 'encodeWav',
      left: quiet.slice(),
      right: quiet.slice(),
      sampleRate: sr,
      bitDepth: 16,
      ditherShape: 'shaped',
    });
    expect(resTpdf.response.ok).toBe(true);
    expect(resShaped.response.ok).toBe(true);
    if (!resTpdf.response.ok || resTpdf.response.kind !== 'encodeWav') throw new Error('encodeWav tpdf failed');
    if (!resShaped.response.ok || resShaped.response.kind !== 'encodeWav') throw new Error('encodeWav shaped failed');

    const decTpdf = decodeWavFloat(resTpdf.response.bytes.buffer as ArrayBuffer);
    const decShaped = decodeWavFloat(resShaped.response.bytes.buffer as ArrayBuffer);
    const errTpdf = new Float32Array(frames);
    const errShaped = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      errTpdf[i] = decTpdf.left[i] - quiet[i];
      errShaped[i] = decShaped.left[i] - quiet[i];
    }
    const ratioTpdfDb = 10 * Math.log10(bandEnergyDft(errTpdf, sr, 14000, 22000) / Math.max(1e-18, bandEnergyDft(errTpdf, sr, 1000, 4000)));
    const ratioShapedDb = 10 * Math.log10(bandEnergyDft(errShaped, sr, 14000, 22000) / Math.max(1e-18, bandEnergyDft(errShaped, sr, 1000, 4000)));
    expect(ratioShapedDb - ratioTpdfDb).toBeGreaterThan(8.0);

    // Full Reverb tail ringout (> 1.0 s beyond 0.25 s region, smooth fadeout)
    const burst = new Float32Array(Math.round(sr * 0.25));
    for (let i = 0; i < Math.round(sr * 0.1); i++) {
      burst[i] = 0.7 * Math.sin((2 * Math.PI * 523.25 * i) / sr);
    }
    const burstUrl = 'blob:remediation-reverb-tail';
    setCachedDecodedAudioBuffer(burstUrl, makeFakeAudioBuffer(burst, burst, sr));

    const revTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'audio',
      color: '#38bdf8',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        {
          id: 'rev-tail',
          kind: 'reverb',
          name: 'Reverb',
          enabled: true,
          params: { decay: 3.2, size: 0.9, damping: 0.2, wet: 0.85, preDelay: 10 },
        },
      ],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [{ id: 'c-burst', name: 'Burst', url: burstUrl, startTime: 0, offset: 0, duration: 0.25 }],
    };

    const tailEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [revTrack],
        takes: [],
        duration: 0.25,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => { },
      setAuditionId: () => { },
      setSequencerStep: () => { },
    });

    const tailPcm = await tailEngine.renderPcm(['master'], 0.25, 0, {
      sampleRate: sr,
      maxTailSec: 2.5,
    });
    const renderedSec = tailPcm.channels[0].length / sr;
    expect(renderedSec).toBeGreaterThan(1.25);
    const tailEndSample = Math.abs(tailPcm.channels[0][tailPcm.channels[0].length - 1]);
    expect(tailEndSample).toBeLessThan(1e-3);
  });

  it('#5 [P1 Offline WCLAP Automation] drains get_ext_param_count() offline so automated amp.wasm param renders dynamically', async () => {
    const sr = 48000;
    const dur = 1.0;
    const tone = makeSine(220, sr, sr * dur, 0.45);
    const toneUrl = 'blob:remediation-wclap-auto';
    setCachedDecodedAudioBuffer(toneUrl, makeFakeAudioBuffer(tone, tone, sr));

    const foldTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'audio',
      color: '#fb923c',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [
        {
          id: 'wclap-amp-auto',
          kind: 'wclap',
          name: 'Amp',
          pluginId: 'space.rawchunks.amp',
          enabled: true,
          params: { 0: -18.0, 2: 0.0, 6: 3.0 },
        },
      ],
      bus: { ...DEFAULT_BUS },
      spatial: { ...DEFAULT_SPATIAL },
      clips: [{ id: 'c-amp', name: 'Tone', url: toneUrl, startTime: 0, offset: 0, duration: dur }],
    };

    const autoEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [foldTrack],
        takes: [],
        duration: dur,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [
          {
            id: 'auto-amp-gain',
            trackId: 'master',
            param: 'device:wclap-amp-auto:0',
            deviceId: 'wclap-amp-auto',
            paramKey: '0',
            mode: 'read',
            points: [
              { time: 0.0, value: -18.0 },
              { time: 0.25, value: -18.0 },
              { time: 0.5, value: 24.0 },
              { time: 1.0, value: 24.0 },
            ],
          },
          {
            id: 'auto-amp-model',
            trackId: 'master',
            param: 'device:wclap-amp-auto:2',
            deviceId: 'wclap-amp-auto',
            paramKey: '2',
            mode: 'read',
            points: [
              { time: 0.0, value: 0.0 },
              { time: 0.25, value: 0.0 },
              { time: 0.5, value: 2.0 },
              { time: 1.0, value: 2.0 },
            ],
          },
        ],
        modRoutes: [],
      }),
      setPlaying: () => { },
      setAuditionId: () => { },
      setSequencerStep: () => { },
    });

    const pcm = await autoEngine.renderPcm(['master'], dur, 0, { sampleRate: sr });
    const early = pcm.channels[0].subarray(Math.round(sr * 0.05), Math.round(sr * 0.2));
    const late = pcm.channels[0].subarray(Math.round(sr * 0.65), Math.round(sr * 0.85));
    // Early (clean -18 dB) is pure 220 Hz sine; late (lead +24 dB) has strong harmonic overdrive!
    const earlyHf = bandEnergyDft(early, sr, 600, 6000);
    const lateHf = bandEnergyDft(late, sr, 600, 6000);
    expect(lateHf).toBeGreaterThan(earlyHf * 10);
  });

  it('#6 [P1 Pitch-Blobs & DTW Warp Persistence] survives store -> Loro CRDT reload and renders audibly offline', async () => {
    const store = useDawStore.getState();
    store.initProject('song-blobs', 'Blobs Persist', 4, 'blob:remediation-vocal');

    const blobs: PitchBlob[] = [
      {
        id: 1,
        startSec: 0,
        endSec: 0.5,
        origMidi: 60,
        targetMidi: 67, // +7 semitones (perfect fifth)
        driftAmt: 0.2,
        vibScale: 0.8,
        formantSt: 0,
        gainDb: 0,
        timeShiftS: 0,
        unpitched: false,
      },
    ];
    const clipId = useDawStore.getState().tracks[0].clips[0].id;
    useDawStore.getState().setClipPitchBlobs('master', clipId, blobs);
    useDawStore.getState().setClipWarpMarkers('master', clipId, [
      { id: 'w1', sourceSec: 0, timelineSec: 0 },
      { id: 'w2', sourceSec: 0.25, timelineSec: 0.3 },
    ]);

    syncStoreToLoro('local:test-blobs', true);
    const snapshot = dawDoc.exportLoroSnapshot();

    // Clear store & re-hydrate from Loro CRDT snapshot (proves full persistence across reloads!)
    useDawStore.getState().initProject('song-blobs', 'Blobs Persist', 4, 'blob:remediation-vocal');
    dawDoc.importLoroBytes(snapshot);
    hydrateStoreFromLoro(dawDoc, { recordHistory: false });

    const reloadedMaster = useDawStore.getState().tracks.find((t) => t.id === 'master')!;
    expect(reloadedMaster.clips[0].pitchBlobs).toHaveLength(1);
    expect(reloadedMaster.clips[0].pitchBlobs?.[0].targetMidi).toBe(67);
    expect(reloadedMaster.clips[0].warpMarkers).toHaveLength(2);
    expect(reloadedMaster.clips[0].warpMarkers?.[1].timelineSec).toBeCloseTo(0.3, 4);

    // Offline bounce with persisted pitchBlob shifts output relative to dry!
    const sr = 48000;
    const tone = makeSine(261.63, sr, Math.round(sr * 0.5), 0.5);
    setCachedDecodedAudioBuffer('blob:remediation-vocal', makeFakeAudioBuffer(tone, tone, sr));
    const blobEngine = new Engine(true, false, {
      getState: () => ({
        tracks: [reloadedMaster],
        takes: [],
        duration: 0.5,
        bpm: 120,
        timeSignature: [4, 4],
        originals: [],
        sectionEdits: [],
        selectedTrackId: 'master',
        automationLanes: [],
        modRoutes: [],
      }),
      setPlaying: () => { },
      setAuditionId: () => { },
      setSequencerStep: () => { },
    });

    const dry = await blobEngine.renderPcm(['master'], 0.5, 0, { dry: true, sampleRate: sr });
    const wet = await blobEngine.renderPcm(['master'], 0.5, 0, { sampleRate: sr });
    let diffEnergy = 0;
    for (let i = 0; i < dry.channels[0].length; i++) {
      const d = wet.channels[0][i] - dry.channels[0][i];
      diffEnergy += d * d;
    }
    expect(Math.sqrt(diffEnergy / dry.channels[0].length)).toBeGreaterThan(0.05);
  });

  it('#7 [P1 Multitrack ADM BWF] serializes stereo bed + discrete 3D objects + orbit & automation keyframes into RF64 ADM BWF', async () => {
    const sr = 48000;
    const frames = sr / 2;
    const bedL = makeSine(220, sr, frames, 0.25);
    const bedR = makeSine(220, sr, frames, 0.25);
    const obj1 = makeSine(440, sr, frames, 0.35);
    const obj2 = makeSine(660, sr, frames, 0.3);

    const tracks: DAWTrack[] = [
      {
        id: 'master',
        name: 'Master Bed',
        type: 'audio',
        color: '#00ff41',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL },
        clips: [],
      },
      {
        id: 'vox-3d',
        name: 'Lead Vocal 3D',
        type: 'audio',
        color: '#38bdf8',
        volume: 0.9,
        pan: 0,
        muted: false,
        solo: false,
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: {
          ...DEFAULT_SPATIAL,
          enabled: true,
          mode: 'object',
          azimuth: -45,
          elevation: 20,
          distance: 1.2,
          orbitKeyframes: [
            { time: 0, azimuth: -45, elevation: 20, distance: 1.2 },
            { time: 0.25, azimuth: 45, elevation: 35, distance: 1.8 },
          ],
        },
        clips: [],
      },
      {
        id: 'synth-3d',
        name: 'Orbit Synth',
        type: 'audio',
        color: '#a855f7',
        volume: 0.85,
        pan: 0,
        muted: false,
        solo: false,
        fx: structuredClone(DEFAULT_FX),
        devices: [],
        bus: { ...DEFAULT_BUS },
        spatial: { ...DEFAULT_SPATIAL, enabled: true, mode: 'object', azimuth: 60, elevation: 10, distance: 1.5 },
        clips: [],
      },
    ];

    // Mock worker pool to execute handleBounceWorkerMessage directly in Node Vitest
    const poolMod = await import('../../src/lib/daw/worker/pool');
    const poolSpy = vi.spyOn(poolMod, 'callBounceWorker').mockImplementation(async (req: any) => {
      const { response } = await handleBounceRequest({ id: 99, ...req });
      if (!response.ok) throw new Error(response.error);
      return response as any;
    });

    try {
      const admBytes = await renderAdmBwfOffThread({
        tracks,
        targetIds: ['master', 'vox-3d', 'synth-3d'],
        startSec: 0,
        endSec: 0.5,
        sampleRate: sr,
        title: 'Spatial Atmos Test',
        bpm: 128,
        ditherShape: 'shaped',
        automationLanes: [
          {
            id: 'auto-az',
            trackId: 'synth-3d',
            param: 'spatial.azimuth',
            mode: 'read',
            points: [
              { time: 0, value: 0.25 },
              { time: 0.5, value: 0.75 },
            ],
          },
        ],
        renderTrackPcm: async (ids) => {
          if (ids.includes('vox-3d')) return { channels: [obj1, obj1], sampleRate: sr };
          if (ids.includes('synth-3d')) return { channels: [obj2, obj2], sampleRate: sr };
          return { channels: [bedL, bedR], sampleRate: sr };
        },
      });

      const dv = new DataView(admBytes.buffer, admBytes.byteOffset, admBytes.byteLength);
      const riff = String.fromCharCode(admBytes[0], admBytes[1], admBytes[2], admBytes[3]);
      expect(riff).toBe('RF64');

      // Walk RIFF/RF64 chunks
      const found = new Map<string, { offset: number; size: number }>();
      let pos = 12;
      while (pos + 8 <= admBytes.byteLength) {
        const id = String.fromCharCode(admBytes[pos], admBytes[pos + 1], admBytes[pos + 2], admBytes[pos + 3]);
        const size = dv.getUint32(pos + 4, true);
        found.set(id, { offset: pos + 8, size });
        pos += 8 + size + (size & 1);
      }
      for (const reqChunk of ['ds64', 'bext', 'fmt ', 'data', 'chna', 'axml', 'iXML']) {
        expect(found.has(reqChunk)).toBe(true);
      }

      // fmt must declare 4 channels (2 Bed + 2 Objects)
      const fmtOff = found.get('fmt ')!.offset;
      expect(dv.getUint16(fmtOff + 2, true)).toBe(4);
      // chna must map all 4 tracks/UIDs
      const chnaOff = found.get('chna')!.offset;
      expect(dv.getUint16(chnaOff + 0, true)).toBe(4);
      expect(dv.getUint16(chnaOff + 2, true)).toBe(4);

      const axml = new TextDecoder().decode(
        admBytes.subarray(found.get('axml')!.offset, found.get('axml')!.offset + found.get('axml')!.size),
      );
      expect(axml).toContain('ITU-R_BS.2076-2');
      expect(axml).toContain('Lead Vocal 3D');
      expect(axml).toContain('Orbit Synth');
      expect(axml).toContain('rtime="00:00:00.25000"');
      expect(axml).toContain('<position coordinate="azimuth">45.000</position>');
    } finally {
      poolSpy.mockRestore();
    }
  });

  it('#8 [P1 Acoustic Git Polarity Flip] computes rmsDeltaDb from actual deltaNull waveform (-4.95 dBFS for -A, -120 dBFS for identical)', () => {
    const sr = 48000;
    const sigA = makeSine(440, sr, sr, 0.4);
    const sigNegA = new Float32Array(sigA.length);
    for (let i = 0; i < sigA.length; i++) sigNegA[i] = -sigA[i];

    const flip = computePhaseNullMetrics([sigA, sigA], [sigNegA, sigNegA], sr);
    expect(flip.nullCorrelation).toBeCloseTo(-1, 5);
    // deltaNull = -2*A -> rms = 0.8 / sqrt(2) = 0.565685 -> -4.949 dBFS (NEVER 0.0 dB!)
    expect(flip.rmsDeltaDb).toBeCloseTo(-4.949, 2);
    expect(flip.audibleDiffSegments.length).toBe(1);

    const same = computePhaseNullMetrics([sigA, sigA], [sigA, sigA], sr);
    expect(same.nullCorrelation).toBeCloseTo(1, 5);
    expect(same.rmsDeltaDb).toBe(-120);
  });

  it('#9 [P1 .dawproject DEFLATE & v0.12.0] emits true RFC 1951 DEFLATE method=8 verified by node:zlib and round-trips v0.12.0', async () => {
    const sampleText = new TextEncoder().encode('<Project version="0.12.0">' + 'RawchunksDAW'.repeat(200) + '</Project>');
    const rawDeflated = deflateRawBytes(sampleText);
    expect(rawDeflated.byteLength).toBeLessThan(sampleText.byteLength * 0.25);
    expect(Array.from(zlib.inflateRawSync(rawDeflated))).toEqual(Array.from(sampleText));

    const zipBytes = exportDawProjectBytes({
      title: 'Deflate Proof',
      bpm: 120,
      timeSignature: [4, 4],
      duration: 8,
      tracks: [
        {
          id: 'master',
          name: 'Master',
          type: 'audio',
          color: '#00ff41',
          volume: 1,
          pan: 0,
          muted: false,
          solo: false,
          fx: structuredClone(DEFAULT_FX),
          devices: [],
          bus: { ...DEFAULT_BUS },
          spatial: { ...DEFAULT_SPATIAL },
          clips: [],
        },
      ],
    });

    // Verify EVERY Local File Header & Central Directory entry declares compression method === 8 (DEFLATE)
    const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    let eocdOff = -1;
    for (let i = zipBytes.byteLength - 22; i >= 0; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdOff = i;
        break;
      }
    }
    expect(eocdOff).toBeGreaterThan(0);
    const entryCount = dv.getUint16(eocdOff + 10, true);
    let cdPos = dv.getUint32(eocdOff + 16, true);
    for (let i = 0; i < entryCount; i++) {
      expect(dv.getUint32(cdPos, true)).toBe(0x02014b50);
      const cdMethod = dv.getUint16(cdPos + 10, true);
      const compSize = dv.getUint32(cdPos + 20, true);
      const uncompSize = dv.getUint32(cdPos + 24, true);
      const nameLen = dv.getUint16(cdPos + 28, true);
      const extraLen = dv.getUint16(cdPos + 30, true);
      const commentLen = dv.getUint16(cdPos + 32, true);
      const localOff = dv.getUint32(cdPos + 42, true);
      expect(cdMethod).toBe(8);
      expect(dv.getUint16(localOff + 8, true)).toBe(8);
      expect(compSize).toBeLessThan(uncompSize);

      const localNameLen = dv.getUint16(localOff + 26, true);
      const localExtraLen = dv.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + localNameLen + localExtraLen;
      const inflated = zlib.inflateRawSync(zipBytes.subarray(dataStart, dataStart + compSize));
      expect(inflated.byteLength).toBe(uncompSize);
      cdPos += 46 + nameLen + extraLen + commentLen;
    }

    const entries = await readZipArchive(zipBytes);
    expect(entries.has('project.xml')).toBe(true);
    const imported = await importDawProject(zipBytes);
    expect(imported.version).toBe('0.12.0');
    expect(imported.title).toBe('Deflate Proof');
  });

  it('#10 [P1 wclap.ts DFN3 & 23 CLAP 1.2.11 Plugins] aligns denoise chunk ID and 23 studio plugins', async () => {
    expect(RCST_CHUNKS.DFN3).toBe('DFN3');
    const shelf = await fetchPluginShelf();
    expect(shelf).toHaveLength(23);
    const mem = new WebAssembly.Memory({ initial: 1 });
    let off = 128;
    const hostPtr = allocClapHost(mem, (sz) => {
      const p = off;
      off += (sz + 7) & ~7;
      return p;
    });
    const dv = new DataView(mem.buffer);
    expect([dv.getUint32(hostPtr, true), dv.getUint32(hostPtr + 4, true), dv.getUint32(hostPtr + 8, true)]).toEqual([
      1, 2, 11,
    ]);
  });

  it('#11 [P1 Security & DIP] vite.config.ts preserves HTTPS API target and scopes Document-Isolation-Policy to /editor matching vercel.json', () => {
    const viteCfg = fs.readFileSync(path.join(APP_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteCfg).not.toContain(".replace('https://', 'http://')");
    expect(viteCfg).toContain('secure: true');
    expect(viteCfg).toContain("'Document-Isolation-Policy', 'isolate-and-credentialless'");
    expect(viteCfg).toContain("pathname === '/editor' || pathname.startsWith('/editor/')");

    const vercel = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'vercel.json'), 'utf8')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const editorRule = vercel.headers.find((h) => h.source === '/editor(.*)');
    const rootRule = vercel.headers.find((h) => h.source === '/(.*)');
    expect(editorRule?.headers).toContainEqual({
      key: 'Document-Isolation-Policy',
      value: 'isolate-and-credentialless',
    });
    expect(rootRule?.headers.some((x) => x.key === 'Document-Isolation-Policy')).toBe(false);
    const csp = rootRule?.headers.find((x) => x.key === 'Content-Security-Policy')?.value ?? '';
    expect(csp).not.toContain('paypal.com');
  });

  it('#12 [User-Reported color-mix] gpu.ts and gl.ts parse color-mix(in srgb, ...) and #rrggbbaa without neon-green fallback', () => {
    const gpuMix = parseColorRgba('color-mix(in srgb, #38bdf8 52%, transparent)');
    const glMix = parseHexOrRgba('color-mix(in srgb, #38bdf8 52%, transparent)');
    for (const rgba of [gpuMix, glMix]) {
      expect(rgba[0]).toBeCloseTo(0x38 / 255, 3);
      expect(rgba[1]).toBeCloseTo(0xbd / 255, 3);
      expect(rgba[2]).toBeCloseTo(0xf8 / 255, 3);
      expect(rgba[3]).toBeCloseTo(0.52, 3);
    }

    const hex8 = parseColorRgba('#fb923c80');
    expect(hex8[0]).toBeCloseTo(0xfb / 255, 3);
    expect(hex8[1]).toBeCloseTo(0x92 / 255, 3);
    expect(hex8[2]).toBeCloseTo(0x3c / 255, 3);
    expect(hex8[3]).toBeCloseTo(0x80 / 255, 3);

    const mixWhite = parseHexOrRgba('color-mix(in srgb, #a855f7 60%, #ffffff)');
    expect(mixWhite[0]).toBeCloseTo((0xa8 / 255) * 0.6 + 0.4, 3);
    expect(mixWhite[3]).toBeCloseTo(1.0, 3);
  });

  it('#13 [User-Reported Fast Stem Load] uses concurrency 6 and seeds inline stem.peaks synchronously on syncStems', () => {
    const fetchSrc = fs.readFileSync(path.join(APP_ROOT, 'src/lib/audio/fetch.ts'), 'utf8');
    expect(fetchSrc).toContain('MAX_BACKGROUND_CONCURRENCY = 6');

    useDawStore.getState().initProject('song-fast-stems', 'Fast Stems', 10, 'https://cdn.test/m.wav');
    const inlinePeaks = {
      mins: [-0.1, -0.4, -0.8, -0.5, -0.2],
      maxs: [0.1, 0.4, 0.8, 0.5, 0.2],
      rms: [0.07, 0.28, 0.56, 0.35, 0.14],
      duration: 10,
    };
    const stemUrl = 'https://cdn.test/stems/vocals.flac';
    useDawStore.getState().syncStems([
      {
        id: 'stem-v1',
        name: 'vocals',
        url: stemUrl,
        duration: 10,
        peaks: inlinePeaks,
      } as any,
    ]);

    const cachedPeaks = readPeaks(stemUrl, inlinePeaks.maxs.length);
    expect(cachedPeaks).not.toBeNull();
    expect(cachedPeaks!.maxs.length).toBe(inlinePeaks.maxs.length);
    expect(cachedPeaks!.maxs[2]).toBeCloseTo(0.8, 3);
  });
});
