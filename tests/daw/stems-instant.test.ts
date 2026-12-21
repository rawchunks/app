// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMemoryAudioCaches,
  getCachedDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '../../src/lib/audio/fetch';
import { encodeWavBuffer } from '../../src/lib/audio/decode';
import { clearPeakMemoryCaches, readPeaks, seedResolvedPeaks } from '../../src/lib/audio/peaks';
import { Engine, dawEngine } from '../../src/lib/daw/engine';
import { AuditionController } from '../../src/lib/daw/engine/audition';
import { EngineContext } from '../../src/lib/daw/engine/context';
import { TrackGraph } from '../../src/lib/daw/engine/graph';
import { DspHost } from '../../src/lib/daw/host';
import { useDawStore } from '../../src/lib/daw/store';
import { DEFAULT_FX, type DAWTrack } from '../../src/lib/daw/types';

function makeAudioBuffer(sampleRate = 48000, frames = 4800, channels = 2, amplitude = 0.5): AudioBuffer {
  const chData = Array.from({ length: channels }, (_, ch) => {
    const arr = new Float32Array(frames);
    const freq = 220 * (ch + 1);
    for (let i = 0; i < frames; i++) {
      arr[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude;
    }
    return arr;
  });
  return {
    sampleRate,
    length: frames,
    duration: frames / sampleRate,
    numberOfChannels: channels,
    getChannelData: (c: number) => chData[c] ?? chData[0],
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeStemTrack(id: string, name: string, url: string, muted = true): DAWTrack {
  return {
    id,
    name,
    layerName: name.toLowerCase(),
    stemType: name.toLowerCase(),
    type: 'stem',
    color: '#00f0ff',
    volume: 1,
    pan: 0,
    muted,
    solo: false,
    mixer: { volume: 1, pan: 0, muted, solo: false },
    fx: structuredClone(DEFAULT_FX),
    devices: [],
    hasOriginalStem: true,
    originalUrl: url,
    clips: [
      {
        id: `clip-${id}`,
        name,
        url,
        startTime: 0,
        offset: 0,
        duration: 4,
      },
    ],
  };
}

describe('Instant /editor Stem Playback (B1, B2, B4)', () => {
  const originalWindow = globalThis.window;
  const originalOfflineCtx = globalThis.OfflineAudioContext;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearMemoryAudioCaches();
    clearPeakMemoryCaches();
    dawEngine.resetProject(true);
    useDawStore.getState().resetDaw();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
    if (originalOfflineCtx === undefined) {
      delete (globalThis as Record<string, unknown>).OfflineAudioContext;
    } else {
      (globalThis as Record<string, unknown>).OfflineAudioContext = originalOfflineCtx;
    }
    globalThis.fetch = originalFetch;
  });

  it('B1: syncStems upgrades /api/editing/audio/stems/x.flac -> direct R2 URL, aliases AudioBuffer + peaks, and avoids teardown/re-fetch', async () => {
    const proxyUrl = 'https://api.rawchunks.space/api/editing/audio/stems/x.flac?songId=song-b1';
    const r2Url = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/x.flac';
    const vocalBuf = makeAudioBuffer(48000, 48000 * 2, 2, 0.45);

    useDawStore.getState().initProject('song-b1', 'B1 Upgrade Song', 30, 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/songs/master.wav');
    await dawEngine.init();

    // Seed decoded AudioBuffer and canonical 512-bin waveform peaks under the initial proxy URL
    setCachedDecodedAudioBuffer(proxyUrl, vocalBuf);
    const mins512 = Array.from({ length: 512 }, (_, i) => (i === 256 ? -0.8 : -0.25));
    const maxs512 = Array.from({ length: 512 }, (_, i) => (i === 256 ? 0.8 : 0.25));
    const rms512 = Array.from({ length: 512 }, (_, i) => (i === 256 ? 0.56 : 0.18));
    seedResolvedPeaks(proxyUrl, {
      mins: mins512,
      maxs: maxs512,
      rms: rms512,
      duration: 30,
    });

    // 1. Initial syncStems mounts the stem with the proxy URL
    useDawStore.getState().syncStems([
      {
        id: 'stem-vocals',
        name: 'vocals',
        url: proxyUrl,
        is_muted: false,
        is_solo: false,
        volume: 1,
        pan: 0,
      },
    ]);

    // Attach player under proxyUrl to simulate already-uploaded WASM PCM
    dawEngine.clips.attachClipPlayer('stem-vocals', 'clip-stem-vocals', vocalBuf, 0, 0, 30);
    expect(dawEngine.host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(true);
    expect(dawEngine.clips.clipLoads.get('stem-vocals:clip-stem-vocals')?.url).toBe(proxyUrl);

    const fetchSpy = vi.fn(() => {
      throw new Error('Upgrade must not re-fetch already decoded stem audio');
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const removeClipSpy = vi.spyOn(dawEngine.host, 'removeClip');
    const loadClipSpy = vi.spyOn(dawEngine, 'loadClip');

    // 2. Subsequent history/SSE syncStems returns canonical direct R2 URL for the same stem
    useDawStore.getState().syncStems([
      {
        id: 'stem-vocals',
        name: 'vocals',
        url: r2Url,
        is_muted: false,
        is_solo: false,
        volume: 1,
        pan: 0,
      },
    ]);

    const upgradedTrack = useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals');
    expect(upgradedTrack?.clips[0]?.url).toBe(r2Url);
    expect(upgradedTrack?.originalUrl).toBe(r2Url);

    // 0 ms RAM aliases for both AudioBuffer and BipolarPeaks
    expect(getCachedDecodedAudioBuffer(r2Url)).toBe(vocalBuf);
    const aliasedPeaks = readPeaks(r2Url, 512);
    expect(aliasedPeaks).not.toBeNull();
    expect(aliasedPeaks!.maxs[256]).toBeCloseTo(0.8, 5);

    // Engine metadata re-keyed cleanly with ZERO removeClip teardown, ZERO re-fetch, ZERO loadClip reload
    expect(removeClipSpy).not.toHaveBeenCalled();
    expect(loadClipSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dawEngine.clips.clipLoads.get('stem-vocals:clip-stem-vocals')?.url).toBe(r2Url);
    expect(dawEngine.host.uploadedClipMeta.get('stem-vocals:clip-stem-vocals')?.url).toBe(r2Url);
    expect(dawEngine.host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(true);

    // 3. Stale proxy URL arriving later must NOT regress back to /api/editing/audio/...
    useDawStore.getState().syncStems([
      {
        id: 'stem-vocals',
        name: 'vocals',
        url: proxyUrl,
        is_muted: false,
        is_solo: false,
        volume: 1,
        pan: 0,
      },
    ]);
    const postStaleTrack = useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals');
    expect(postStaleTrack?.clips[0]?.url).toBe(r2Url);
    expect(postStaleTrack?.originalUrl).toBe(r2Url);

    // 4. Also verify relative /api/editing/audio/stems/drums.flac -> direct R2 upgrade for a muted split stem
    const relProxyDrums = '/api/editing/audio/stems/drums.flac';
    const r2Drums = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/drums.flac';
    const drumsBuf = makeAudioBuffer(48000, 48000, 2, 0.7);
    setCachedDecodedAudioBuffer(relProxyDrums, drumsBuf);
    useDawStore.getState().syncStems([
      {
        id: 'stem-drums',
        name: 'drums',
        url: relProxyDrums,
        is_muted: true,
        is_solo: false,
        volume: 1,
        pan: 0,
      },
    ]);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-drums')?.clips[0]?.url).toBe(relProxyDrums);

    useDawStore.getState().syncStems([
      {
        id: 'stem-drums',
        name: 'drums',
        url: r2Drums,
        is_muted: true,
        is_solo: false,
        volume: 1,
        pan: 0,
      },
    ]);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-drums')?.clips[0]?.url).toBe(r2Drums);
    expect(getCachedDecodedAudioBuffer(r2Drums)).toBe(drumsBuf);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('B2: startBackgroundStemPreload fetches & decodes muted split stems BEFORE init() (isInitialized === false) and deduplicates mid-preload loadClip', async () => {
    const vocalsUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/vocals-b2.wav';
    const drumsUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/drums-b2.wav';
    const bassUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/bass-b2.wav';

    const decodedByUrl = new Map<string, AudioBuffer>([
      [vocalsUrl, makeAudioBuffer(48000, 4800, 2, 0.4)],
      [drumsUrl, makeAudioBuffer(48000, 4800, 2, 0.6)],
      [bassUrl, makeAudioBuffer(48000, 4800, 2, 0.5)],
    ]);
    const wavBytes = encodeWavBuffer([new Float32Array(256), new Float32Array(256)], 48000, 256, false);

    // Install minimal browser OfflineAudioContext so decodeAudioBuffer runs its real browser path
    class FakeOfflineAudioContext {
      public readonly sampleRate: number;
      constructor(_ch: number, _len: number, sr: number) {
        this.sampleRate = sr;
      }
      decodeAudioData(_raw: ArrayBuffer, onSuccess: (buf: AudioBuffer) => void) {
        onSuccess(makeAudioBuffer(this.sampleRate, 4800, 2, 0.5));
      }
    }
    (globalThis as Record<string, unknown>).OfflineAudioContext = FakeOfflineAudioContext;
    (globalThis as Record<string, unknown>).window = {
      OfflineAudioContext: FakeOfflineAudioContext,
      location: { href: 'https://rawchunks.space/editor' },
    };

    const fetchedUrls: string[] = [];
    let releaseBassFetch: (() => void) | null = null;
    const bassGate = new Promise<void>((resolve) => {
      releaseBassFetch = resolve;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchedUrls.push(url);
      if (url === bassUrl) {
        await bassGate;
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'audio/wav' }),
        arrayBuffer: async () => wavBytes.slice(0),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const vocalsTrack = makeStemTrack('stem-vocals', 'Vocals', vocalsUrl, true);
    const drumsTrack = makeStemTrack('stem-drums', 'Drums', drumsUrl, true);
    const bassTrack = makeStemTrack('stem-bass', 'Bass', bassUrl, true);

    const host = new DspHost();
    const engine = new Engine(
      false,
      false,
      {
        getState: () => ({
          tracks: [vocalsTrack, drumsTrack, bassTrack],
          takes: [],
          duration: 4,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'master',
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      },
      host,
    );

    // Explicitly verify pre-init state: NOT initialized and host NOT ready
    expect(engine.context.isInitialized).toBe(false);
    expect(engine.host.isReady).toBe(false);

    const uploadAsyncSpy = vi.spyOn(host, 'uploadClipAsync');
    const uploadSyncSpy = vi.spyOn(host, 'uploadClip');

    // Start background preload BEFORE first Play / init()
    const preloadPromise = engine.clips.startBackgroundStemPreload();

    // Wait for bass fetch to be in-flight and tracked in preloadingClips
    await vi.waitFor(() => {
      expect(engine.clips.preloadingClips.has('stem-bass:clip-stem-bass')).toBe(true);
    });

    // Clicking Lane Play / Solo mid-preload triggers loadClip for stem-bass -> must await in-flight preload
    // without spawning a duplicate network fetch!
    const urgentLoadPromise = engine.loadClip('stem-bass', 'clip-stem-bass', bassUrl, 0, 0, 4);
    releaseBassFetch!();

    await Promise.all([preloadPromise, urgentLoadPromise]);

    // Every muted split stem was fetched & decoded in RAM BEFORE init()
    expect(fetchedUrls.filter((u) => u === vocalsUrl)).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u === drumsUrl)).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u === bassUrl)).toHaveLength(1);

    expect(getCachedDecodedAudioBuffer(vocalsUrl)).not.toBeNull();
    expect(getCachedDecodedAudioBuffer(drumsUrl)).not.toBeNull();
    expect(getCachedDecodedAudioBuffer(bassUrl)).not.toBeNull();
    expect(engine.clips.preloadingClips.size).toBe(0);

    // Phase 2 must NOT run WASM uploadClipAsync while pre-init
    expect(uploadAsyncSpy).not.toHaveBeenCalled();

    // Now simulate init() completing -> Phase 2 uploads from RAM with 0 additional fetches!
    const countBeforeInit = fetchedUrls.length;
    await engine.init();
    await engine.clips.startBackgroundStemPreload();

    expect(fetchedUrls.length).toBe(countBeforeInit);
    expect(host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(true);
    expect(host.isClipUploaded('stem-drums:clip-stem-drums')).toBe(true);
    expect(host.isClipUploaded('stem-bass:clip-stem-bass')).toBe(true);
    // Keep decodedByUrl referenced cleanly
    expect(decodedByUrl.size).toBe(3);
    expect(uploadSyncSpy.mock.calls.length + uploadAsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('B4: flushDecodedClipToHost & auditionTrack promote an already-decoded stem synchronously into WASM for 1-quantum hot-switch without stalling behind throttled uploadClipAsync', async () => {
    const masterUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/songs/master-b4.wav';
    const vocalsUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/vocals-b4.wav';
    const masterBuf = makeAudioBuffer(48000, 48000 * 4, 2, 0.35);
    const vocalsBuf = makeAudioBuffer(48000, 48000 * 4, 2, 0.55);

    const masterTrack: DAWTrack = {
      id: 'master',
      name: 'Master',
      type: 'stem',
      color: '#00ff41',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      devices: [],
      clips: [{ id: 'clip-master', name: 'Master', url: masterUrl, startTime: 0, offset: 0, duration: 4 }],
    };
    const vocalsTrack = makeStemTrack('stem-vocals', 'Vocals', vocalsUrl, true);

    setCachedDecodedAudioBuffer(masterUrl, masterBuf);
    setCachedDecodedAudioBuffer(vocalsUrl, vocalsBuf);

    const host = new DspHost();
    const engine = new Engine(
      false,
      false,
      {
        getState: () => ({
          tracks: [masterTrack, vocalsTrack],
          takes: [],
          duration: 4,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'master',
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      },
      host,
    );

    await engine.init();
    engine.clips.attachClipPlayer('master', 'clip-master', masterBuf, 0, 0, 4);
    host.setTransport('play', 0);
    expect(host.isPlaying()).toBe(true);

    // Simulate vocals decoded in Phase 1 RAM cache, while throttled uploadClipAsync has NOT completed yet:
    expect(host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(false);
    expect(engine.clips.areTrackClipsResident('stem-vocals')).toBe(false);

    // Simulate an active throttled uploadClipAsync in-flight (e.g. pacing 8ms/chunk)
    let releaseThrottledUpload!: () => void;
    const throttledGate = new Promise<void>((resolve) => {
      releaseThrottledUpload = resolve;
    });
    vi.spyOn(host, 'uploadClipAsync').mockImplementation(async () => {
      await throttledGate;
      return {
        clipId: 99,
        clipKey: 'stem-vocals:clip-stem-vocals',
        url: vocalsUrl,
        signature: `${vocalsUrl}|48000|2|192000|flat|fwd`,
        sampleRate: 48000,
        channels: 2,
        frames: 192000,
        durationSec: 4,
      };
    });

    const flushSpy = vi.spyOn(engine.clips, 'flushDecodedClipToHost');
    const uploadSyncSpy = vi.spyOn(host, 'uploadClip');
    const startTransportSpy = vi.spyOn(engine, 'startTransport');
    const reuploadSpy = vi.spyOn(engine.clips, 'reuploadAllClipsToHost');

    // Click Lane Play on stem-vocals while Master is playing & vocals isn't uploaded yet
    await engine.auditionTrack('stem-vocals');

    // Must flush synchronously into WASM and enter the 1-quantum instant hot-switch fast path!
    expect(flushSpy).toHaveBeenCalledWith('stem-vocals', 'clip-stem-vocals');
    expect(flushSpy.mock.results[0]?.value).toBe(true);
    expect(uploadSyncSpy).toHaveBeenCalled();
    expect(host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(true);
    expect(engine.clips.areTrackClipsResident('stem-vocals')).toBe(true);
    expect(startTransportSpy).not.toHaveBeenCalled();
    expect(reuploadSpy).not.toHaveBeenCalled();

    releaseThrottledUpload();
  });

  it('B4: AuditionController invokes flushDecodedClipToHost hook BEFORE checking areTrackClipsResident', async () => {
    const vocalsUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/vocals-hook.wav';
    const vocalsTrack = makeStemTrack('stem-vocals', 'Vocals', vocalsUrl, true);
    const host = new DspHost();
    await host.init();
    host.setTransport('play', 0);

    const ctx = new EngineContext(
      false,
      false,
      {
        getState: () => ({
          tracks: [vocalsTrack],
          takes: [],
          duration: 4,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'master',
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      },
      host,
    );
    ctx.isInitialized = true;
    const graph = new TrackGraph(ctx);

    let resident = false;
    const callOrder: string[] = [];
    const startTransport = vi.fn(async () => {});
    const updateTrackMixer = vi.fn();
    const flushDecodedClipToHost = vi.fn((_trackId: string, _clipId: string) => {
      callOrder.push('flushDecodedClipToHost');
      resident = true;
      return true;
    });
    const areTrackClipsResident = vi.fn(() => {
      callOrder.push('areTrackClipsResident');
      return resident;
    });

    const controller = new AuditionController(ctx, graph, {
      init: async () => {},
      startTransport,
      pauseTransport: () => {},
      seek: () => {},
      setLoop: () => {},
      startTimeTracker: () => {},
      stopTimeTracker: () => {},
      updateTrackMixer,
      syncOriginals: () => {},
      loadClip: async () => {},
      isClipLoading: () => false,
      areTrackClipsResident,
      areAudibleClipsResident: () => true,
      ensureTrackClipsReady: () => {
        callOrder.push('ensureTrackClipsReady');
      },
      ensureAudibleClipsAttached: () => {},
      flushDecodedClipToHost,
    });

    await controller.auditionTrack('stem-vocals');

    expect(flushDecodedClipToHost).toHaveBeenCalledWith('stem-vocals', 'clip-stem-vocals');
    expect(callOrder.indexOf('flushDecodedClipToHost')).toBeLessThan(
      callOrder.indexOf('areTrackClipsResident'),
    );
    expect(startTransport).not.toHaveBeenCalled();
    expect(updateTrackMixer).toHaveBeenCalledWith(
      'stem-vocals',
      expect.objectContaining({ skipEnsureClips: true }),
    );
  });

  it('B5: pre-init hydrated stems emit track.placement.add after uploadClipAsync and hot-switch via real Engine', async () => {
    (globalThis as Record<string, unknown>).OfflineAudioContext = class {
      constructor() {}
    };
    const masterUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/songs/master-b5.wav';
    const bassUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/bass-b5.flac';
    const vocalsUrl = 'https://pub-fe479ba21234567890abcdef12345678.r2.dev/stems/vocals-b5.flac';
    const masterBuf = makeAudioBuffer(48000, 4800, 2, 0.5);
    const bassBuf = makeAudioBuffer(48000, 4800, 2, 0.4);
    const vocalsBuf = makeAudioBuffer(48000, 4800, 2, 0.45);
    setCachedDecodedAudioBuffer(masterUrl, masterBuf);
    setCachedDecodedAudioBuffer(bassUrl, bassBuf);
    setCachedDecodedAudioBuffer(vocalsUrl, vocalsBuf);

    const masterTrack = makeStemTrack('master', 'Master', masterUrl, false);
    const bassTrack = makeStemTrack('stem-bass', 'Bass', bassUrl, true);
    const vocalsTrack = makeStemTrack('stem-vocals', 'Vocals', vocalsUrl, true);
    const tracks = [masterTrack, bassTrack, vocalsTrack];

    const posted: Array<Record<string, unknown>> = [];
    const fakeWorkletNode = {
      port: {
        postMessage: (msg: Record<string, unknown>) => {
          posted.push(msg);
        },
      },
    };

    const host = new DspHost();
    // Simulate real browser AudioWorklet pre-init (!ready, workletNode present so hasWorklet === true)
    (host as unknown as Record<string, unknown>).workletNode = fakeWorkletNode;
    (host as unknown as Record<string, unknown>).ready = false;

    const engine = new Engine(
      false,
      false,
      {
        getState: () => ({
          tracks,
          takes: [],
          duration: 4,
          bpm: 120,
          originals: [],
          sectionEdits: [],
          selectedTrackId: 'master',
        }),
        setPlaying: () => {},
        setAuditionId: () => {},
        setSequencerStep: () => {},
      },
      host,
    );

    // 1. Pre-init hydration attaches clips before host.ready === true (leaves clipLoads/players loaded=true, 0 WASM placements)
    engine.clips.attachClipPlayer('master', 'clip-master', masterBuf, 0, 0, 4);
    engine.clips.attachClipPlayer('stem-bass', 'clip-stem-bass', bassBuf, 0, 0, 4);
    engine.clips.attachClipPlayer('stem-vocals', 'clip-stem-vocals', vocalsBuf, 0, 0, 4);
    expect(host.isClipUploaded('stem-bass:clip-stem-bass')).toBe(false);
    expect(host.hasTrackPlacement('stem-bass', 'clip-stem-bass')).toBe(false);
    expect(host.hasTrackPlacement('stem-vocals', 'clip-stem-vocals')).toBe(false);

    // 2. Worklet becomes ready on first Play: audible master uploads synchronously, stems upload via uploadClipAsync
    (host as unknown as Record<string, unknown>).ready = true;
    engine.context.isInitialized = true;
    host.setTransport('play', 0);
    engine.clips.reuploadAllClipsToHost();
    await engine.clips.startBackgroundStemPreload();

    // Every stem MUST have both uploaded PCM and registered track.placement.add in WASM
    expect(host.isClipUploaded('stem-bass:clip-stem-bass')).toBe(true);
    expect(host.isClipUploaded('stem-vocals:clip-stem-vocals')).toBe(true);
    expect(host.hasTrackPlacement('stem-bass', 'clip-stem-bass')).toBe(true);
    expect(host.hasTrackPlacement('stem-vocals', 'clip-stem-vocals')).toBe(true);

    const addedTrackIds = new Set<number>();
    for (const msg of posted) {
      const ops = msg.type === 'batch' && Array.isArray(msg.ops) ? msg.ops : [msg];
      for (const op of ops) {
        if (op && typeof op === 'object' && (op as { type?: string }).type === 'track.placement.add') {
          addedTrackIds.add(Number((op as { trackId?: number }).trackId));
        }
      }
    }
    expect(addedTrackIds.has(host.getNumericTrackId('stem-bass'))).toBe(true);
    expect(addedTrackIds.has(host.getNumericTrackId('stem-vocals'))).toBe(true);

    // 3. Swapping between stems hot-switches cleanly without restarting transport, and real Engine wires flushDecodedClipToHost
    const flushSpy = vi.spyOn(engine.clips, 'flushDecodedClipToHost');
    const startTransportSpy = vi.spyOn(engine, 'startTransport');
    await engine.auditionTrack('stem-bass');
    await engine.auditionTrack('stem-vocals');
    expect(flushSpy).toHaveBeenCalledWith('stem-bass', 'clip-stem-bass');
    expect(flushSpy).toHaveBeenCalledWith('stem-vocals', 'clip-stem-vocals');
    expect(startTransportSpy).not.toHaveBeenCalled();
  });
});
