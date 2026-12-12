// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySelectedHunks,
  computeAcousticBranchDiff,
  computeStateHunks,
  measureKWeightedLufs,
  type BranchStateSnapshot,
} from '@/lib/daw/doc/diff';
import { DEFAULT_FX, createDefaultDevice, type DAWTrack } from '@/lib/daw/types';
import * as opfsMod from '@/lib/daw/worker/opfs';
import {
  OPFS_CHANNEL_NAME,
  OPFS_LOCK_NAME,
  PACK_COUNT,
  PACK_INDEX_FILE,
  PackfileEngine,
  packShardFileName,
  type DirectoryHandleLike,
  type SyncAccessHandleLike,
} from '@/lib/daw/worker/opfs';

afterEach(() => {
  vi.restoreAllMocks();
});

function createSimulatedOpfsRoot() {
  const files = new Map<string, Uint8Array>();
  let openNow = 0;
  let maxConcurrentOpen = 0;
  const createdNames = new Set<string>();

  const truncateCalls: Array<{ name: string; newSize: number }> = [];

  const makeHandle = (name: string): SyncAccessHandleLike => {
    openNow += 1;
    if (openNow > maxConcurrentOpen) maxConcurrentOpen = openNow;
    let closed = false;
    return {
      getSize: () => files.get(name)?.byteLength ?? 0,
      read: (buf, opts) => {
        if (closed) throw new Error('handle closed');
        const src = files.get(name) ?? new Uint8Array(0);
        const at = opts?.at ?? 0;
        const dst = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const take = Math.max(0, Math.min(dst.byteLength, src.byteLength - at));
        dst.set(src.subarray(at, at + take), 0);
        return take;
      },
      write: (buf, opts) => {
        if (closed) throw new Error('handle closed');
        const src = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const at = opts?.at ?? 0;
        const cur = files.get(name) ?? new Uint8Array(0);
        const nextLen = Math.max(cur.byteLength, at + src.byteLength);
        const next = new Uint8Array(nextLen);
        next.set(cur, 0);
        next.set(src, at);
        files.set(name, next);
        return src.byteLength;
      },
      truncate: (newSize) => {
        if (closed) throw new Error('handle closed');
        truncateCalls.push({ name, newSize });
        const cur = files.get(name) ?? new Uint8Array(0);
        const next = new Uint8Array(newSize);
        next.set(cur.subarray(0, Math.min(cur.byteLength, newSize)), 0);
        files.set(name, next);
      },
      flush: () => {},
      close: () => {
        if (closed) return;
        closed = true;
        openNow = Math.max(0, openNow - 1);
      },
    };
  };

  const dir: DirectoryHandleLike = {
    getDirectoryHandle: async () => dir,
    getFileHandle: async (name) => {
      createdNames.add(name);
      if (!files.has(name)) files.set(name, new Uint8Array(0));
      return {
        createSyncAccessHandle: async () => makeHandle(name),
      };
    },
  };

  return {
    root: dir,
    files,
    truncateCalls,
    getOpenNow: () => openNow,
    getMaxConcurrentOpen: () => maxConcurrentOpen,
    createdNames,
    totalPackBytes: () => {
      let sum = 0;
      for (const [k, v] of files.entries()) {
        if (k.startsWith('rc-pack-') && k.endsWith('.bin')) sum += v.byteLength;
      }
      return sum;
    },
  };
}

describe('Track 5-CAS-Diff — 1. Safari-Safe 16-Shard OPFS Packfile Pool, Compaction & Truncation', () => {
  it('stores 240 takes across strictly <= 16 concurrent SyncAccessHandles (rc-pack-00..15.bin + rc-pack-index.json) and coordinates locks', async () => {
    const sim = createSimulatedOpfsRoot();
    const lockCalls: string[] = [];
    const prevLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async <T>(name: string, _opts: unknown, cb: () => Promise<T>): Promise<T> => {
          lockCalls.push(name);
          return cb();
        },
      },
    });

    const engine = new PackfileEngine({ getRootDirectory: async () => sim.root, tabId: 'tab-a' });
    try {
      const payloads: Uint8Array[] = [];
      for (let i = 0; i < 240; i++) {
        const buf = new Uint8Array(256);
        buf[0] = i & 0xff;
        buf[1] = (i >> 8) & 0xff;
        buf[127] = (i * 37) & 0xff;
        buf[255] = (i * 73) & 0xff;
        payloads.push(buf);
        await engine.put(`take-${i}`, buf.buffer.slice(0), 'audio/wav');
      }

      const stat = await engine.stat();
      expect(stat.backend).toBe('opfs');
      expect(stat.entryCount).toBe(240);
      expect(stat.packCount).toBe(PACK_COUNT);
      expect(stat.peakOpenHandles).toBeLessThanOrEqual(PACK_COUNT);
      expect(stat.openHandles).toBe(0);
      expect(sim.getMaxConcurrentOpen()).toBeLessThanOrEqual(PACK_COUNT);
      expect(lockCalls.length).toBeGreaterThanOrEqual(240);
      expect(
        lockCalls.every((n) => n === OPFS_LOCK_NAME || n.startsWith('rawchunks-opfs:')),
      ).toBe(true);
      expect(OPFS_CHANNEL_NAME).toBe('rawchunks-opfs-events');
      expect('openVirtualSampleStream' in opfsMod).toBe(false);

      // Verify ONLY canonical 16 shard files + rc-pack-index.json exist
      const allowedNames = new Set<string>([
        PACK_INDEX_FILE,
        ...Array.from({ length: PACK_COUNT }, (_, id) => packShardFileName(id)),
      ]);
      for (const name of sim.createdNames) {
        expect(allowedNames.has(name)).toBe(true);
      }

      // Spot-check random reads across shards
      for (const idx of [0, 42, 137, 239]) {
        const res = await engine.get(`take-${idx}`);
        expect(res.bytes).not.toBeNull();
        expect(new Uint8Array(res.bytes!)).toEqual(payloads[idx]);
      }

      engine.dispose();
      expect(sim.getOpenNow()).toBe(0);
    } finally {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: prevLocks,
      });
    }
  });

  it('compacts live records and truncates rc-pack-XX.bin files on delete() and gc() without corrupting surviving entries', async () => {
    const sim = createSimulatedOpfsRoot();
    const engine = new PackfileEngine({ getRootDirectory: async () => sim.root, tabId: 'tab-compact' });

    const blobs = new Map<string, Uint8Array>();
    for (let i = 0; i < 64; i++) {
      const data = new Uint8Array(2048);
      for (let b = 0; b < data.length; b++) {
        data[b] = (i * 41 + b * 17) & 0xff;
      }
      blobs.set(`stem-${i}`, data);
      await engine.put(`stem-${i}`, data.buffer.slice(0), 'audio/wav');
    }

    // Add a deduplicated alias sharing stem-0's hash to verify ref-counting during delete + compaction
    const sharedData = blobs.get('stem-0')!;
    await engine.put('stem-0-alias', sharedData.buffer.slice(0), 'audio/wav');

    const initialPhysical = sim.totalPackBytes();
    expect(initialPhysical).toBe(64 * 2048);

    // Deleting stem-0 while stem-0-alias still references it MUST keep data intact
    expect(await engine.delete('stem-0')).toBe(true);
    const aliasRead = await engine.get('stem-0-alias');
    expect(new Uint8Array(aliasRead.bytes!)).toEqual(sharedData);

    // Delete half of the stems (1..32) -> dead bytes trigger shard compaction + handle.truncate(newOffset)
    for (let i = 1; i <= 32; i++) {
      expect(await engine.delete(`stem-${i}`)).toBe(true);
      blobs.delete(`stem-${i}`);
    }

    const packTruncates = sim.truncateCalls.filter(
      (c) => c.name.startsWith('rc-pack-') && c.name.endsWith('.bin'),
    );
    expect(packTruncates.length).toBeGreaterThan(0);
    expect(sim.totalPackBytes()).toBeLessThan(initialPhysical);

    // Every surviving entry MUST read back bit-for-bit identically after in-place compaction
    for (let i = 33; i < 64; i++) {
      const got = await engine.get(`stem-${i}`);
      expect(got.bytes).not.toBeNull();
      expect(new Uint8Array(got.bytes!)).toEqual(blobs.get(`stem-${i}`)!);
    }

    // gc(16 * 2048) evicts older entries AND compacts/truncates ALL remaining dead bytes across every shard
    const gcRes = await engine.gc(16 * 2048);
    expect(gcRes.evicted).toBeGreaterThan(0);
    expect(gcRes.totalBytes).toBeLessThanOrEqual(16 * 2048);
    expect(sim.totalPackBytes()).toBe(gcRes.totalBytes);

    // Verify compacted offsets survive full reload from rc-pack-index.json in a fresh PackfileEngine instance
    const liveList = await engine.list();
    engine.dispose();

    const reloaded = new PackfileEngine({ getRootDirectory: async () => sim.root, tabId: 'tab-reload' });
    for (const entry of liveList) {
      const expected = entry.key === 'stem-0-alias' ? sharedData : blobs.get(entry.key)!;
      const got = await reloaded.get(entry.key);
      expect(got.bytes).not.toBeNull();
      expect(new Uint8Array(got.bytes!)).toEqual(expected);
    }

    // Deleting all remaining entries truncates every packfile shard down to 0 bytes
    for (const entry of liveList) {
      await reloaded.delete(entry.key);
    }
    expect(sim.totalPackBytes()).toBe(0);
    expect((await reloaded.stat()).peakOpenHandles).toBeLessThanOrEqual(PACK_COUNT);
    reloaded.dispose();
  });
});

describe('Track 5-CAS-Diff — 3. Acoustic Git A − B Δ Audio Diff & Cherry-Pick Merge', () => {
  const makeBaseState = (): BranchStateSnapshot => {
    const voxTrack: DAWTrack = {
      id: 'vox',
      name: 'Lead Vocal',
      type: 'stem',
      color: '#00ff41',
      volume: 0.85,
      pan: 0,
      muted: false,
      solo: false,
      fx: { ...DEFAULT_FX },
      clips: [{ id: 'c1', name: 'Verse', url: 'blob:v1', startTime: 0, duration: 8, offset: 0 }],
      devices: [
        { id: 'eq-1', kind: 'eq', name: 'EQ', enabled: true, params: { b3Gain: 0, hpfHz: 80 } },
        { id: 'comp-1', kind: 'comp', name: 'Compressor', enabled: true, params: { threshold: -16 } },
      ],
      spatial: {
        enabled: false,
        azimuth: 0,
        elevation: 0,
        distance: 1,
        roomSize: 0.2,
        roomPreset: 'studio',
        spread: 0.2,
        mode: 'binaural',
        binaural: true,
        orbitKeyframes: [],
      },
    };
    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#22c55e',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: { ...DEFAULT_FX },
      clips: [],
      devices: [
        { ...createDefaultDevice('eq'), id: 'master-eq' },
        { ...createDefaultDevice('limiter'), id: 'master-limiter' },
      ],
    };
    return {
      branchId: 'main',
      bpm: 120,
      timeSignature: [4, 4],
      duration: 8,
      markers: [{ name: 'Intro', time: 0 }],
      tracks: [voxTrack, masterTrack],
      automationLanes: [],
    };
  };

  it('computes structured hunks across all categories and cherry-picks ONLY selected hunks immutably', () => {
    const stateA = makeBaseState();
    const stateB = makeBaseState();
    stateB.branchId = 'experiment-bright';
    stateB.bpm = 126;
    stateB.markers = [{ name: 'Intro', time: 0 }, { name: 'Hook', time: 4 }];
    const masterB = stateB.tracks!.find((t) => t.id === 'master')!;
    const masterEqB = masterB.devices!.find((d) => d.kind === 'eq')!;
    const masterLimB = masterB.devices!.find((d) => d.kind === 'limiter')!;
    masterLimB.params.ceilingDb = -2.0;
    masterLimB.params.driveDb = 2.5;
    masterEqB.params.b8Gain = 2.5; // Master Air boost
    stateB.tracks![0].volume = 0.95;
    stateB.tracks![0].clips[0].gainDb = 1.5;
    stateB.tracks![0].devices![0].params.b3Gain = -3.0; // Vocal EQ cut
    stateB.tracks![0].devices!.push({ id: 'dly-1', kind: 'delay', name: 'Delay', enabled: true, params: { wet: 0.25 } });
    stateB.tracks![0].spatial!.enabled = true;
    stateB.tracks![0].spatial!.azimuth = 35;
    stateB.tracks!.push({
      id: 'synth',
      name: 'Pad',
      type: 'pianoroll',
      color: '#00ccff',
      volume: 0.7,
      pan: 0,
      muted: false,
      solo: false,
      fx: { ...DEFAULT_FX },
      clips: [],
    });
    stateB.automationLanes = [
      {
        id: 'lane-vox-vol',
        trackId: 'vox',
        param: 'volume',
        mode: 'read',
        visible: true,
        trimOffset: 0,
        points: [{ id: 'p1', time: 2, value: 0.9 }],
      },
    ];

    const hunks = computeStateHunks(stateA, stateB);
    const kinds = new Set(hunks.map((h) => h.kind));
    expect(kinds).toEqual(new Set(['tempo', 'eq', 'master', 'track', 'clip', 'device', 'spatial', 'automation']));

    // Cherry-pick ONLY tempo:bpm, eq:vox:eq-1, and spatial:vox (leave master limiter, Pad track, Delay, automation OUT!)
    const merged = applySelectedHunks(stateA, stateB, ['tempo:bpm', 'eq:vox:eq-1', 'spatial:vox']);
    expect(merged.bpm).toBe(126);
    expect(merged.tracks).toHaveLength(2); // Pad track NOT merged (vox + master)
    const mergedVox = merged.tracks!.find((t) => t.id === 'vox')!;
    const mergedMasterLim = merged.tracks!
      .find((t) => t.id === 'master')!
      .devices!.find((d) => d.kind === 'limiter')!;
    expect(mergedVox.volume).toBe(0.85); // Mix change NOT merged
    expect(mergedVox.devices).toHaveLength(2); // Delay NOT merged
    expect(mergedVox.devices![0].params.b3Gain).toBe(-3.0); // Vocal EQ cut MERGED
    expect(mergedVox.spatial?.enabled).toBe(true); // Spatial MERGED
    expect(mergedVox.spatial?.azimuth).toBe(35);
    expect(mergedMasterLim.params.ceilingDb).toBe(-1.0); // Master limiter NOT merged
    expect(merged.automationLanes).toHaveLength(0); // Automation NOT merged

    // Immutability check: original stateA must be untouched!
    expect(stateA.bpm).toBe(120);
    expect(stateA.tracks![0].devices![0].params.b3Gain).toBe(0);
    expect(stateA.tracks![0].spatial?.enabled).toBe(false);
  });

  it('renders Branch A & B concurrently, computes exact sample-accurate A − B null, LUFS delta & audible diff segments', async () => {
    const sr = 48000;
    const totalSec = 1.5;
    const frames = Math.round(sr * totalSec);

    const makeWave = (boostMidWindow: boolean): Float32Array[] => {
      const l = new Float32Array(frames);
      const r = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const t = i / sr;
        const base = Math.sin(2 * Math.PI * 440 * t) * 0.25;
        const gain = boostMidWindow && t >= 0.5 && t < 1.0 ? 2.0 : 1.0;
        l[i] = base * gain;
        r[i] = base * gain;
      }
      return [l, r];
    };

    // 1. Identical branches -> exact 0.0 delta null & 1.0 correlation
    const stateA = makeBaseState();
    const identical = await computeAcousticBranchDiff({
      stateA,
      stateB: makeBaseState(),
      sampleRate: sr,
      maxSec: 2,
      renderFn: async () => ({ channels: makeWave(false), sampleRate: sr }),
    });
    expect(identical.hunks).toHaveLength(0);
    expect(identical.nullCorrelation).toBe(1);
    expect(identical.rmsDeltaDb).toBe(-120);
    expect(identical.lufsDelta).toBe(0);
    expect(identical.audibleDiffSegments).toEqual([]);
    expect(identical.deltaNull[0].every((v) => v === 0)).toBe(true);

    // 2. Divergent branches (boost strictly inside [0.5s .. 1.0s]) + concurrency proof
    const stateB = makeBaseState();
    stateB.branchId = 'boosted';
    stateB.tracks![0].volume = 1.2;

    let inFlight = 0;
    let peakInFlight = 0;
    const diff = await computeAcousticBranchDiff({
      stateA,
      stateB,
      sampleRate: sr,
      maxSec: 2,
      renderFn: async (st) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { channels: makeWave(st.branchId === 'boosted'), sampleRate: sr };
      },
    });

    expect(peakInFlight).toBe(2); // Rendered concurrently!
    expect(diff.branchAId).toBe('main');
    expect(diff.branchBId).toBe('boosted');
    expect(diff.hunks.length).toBeGreaterThan(0);
    // rmsDeltaDb is true rms(deltaNull) in dBFS: 2x boost over [0.5s..1.0s] yields ~ -19.5 dBFS (vs -120 dBFS for null)
    expect(diff.rmsDeltaDb).toBeGreaterThan(-25);
    expect(diff.rmsDeltaDb).toBeLessThan(-10);
    expect(diff.peakDeltaDb).toBeCloseTo(6.02, 1);
    expect(diff.lufsDelta).toBeGreaterThan(1.5);
    expect(measureKWeightedLufs(diff.audioB, sr)).toBeGreaterThan(measureKWeightedLufs(diff.audioA, sr));

    // Exact sample-accurate deltaNull = B - A
    expect(diff.deltaNull[0][1000]).toBe(0); // t ~ 0.02s (identical)
    const midIdx = Math.round(0.75 * sr) + 12;
    expect(diff.deltaNull[0][midIdx]).toBeCloseTo(diff.audioB[0][midIdx] - diff.audioA[0][midIdx], 6);
    expect(Math.abs(diff.deltaNull[0][midIdx])).toBeGreaterThan(0.05);

    // Audible diff segment pinpoints [0.5s .. 1.0s] strictly!
    expect(diff.audibleDiffSegments).toHaveLength(1);
    expect(diff.audibleDiffSegments[0].startSec).toBeCloseTo(0.5, 1);
    expect(diff.audibleDiffSegments[0].endSec).toBeCloseTo(1.0, 1);
    expect(diff.audibleDiffSegments[0].peakDb).toBeGreaterThan(-15);
  });
});
