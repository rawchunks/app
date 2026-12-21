// @vitest-environment jsdom
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MasterStage } from '@/components/daw/board/master';
import { linearToLogSlider, logSliderToLinear, TakeCompStrip } from '@/components/daw/board/overlays';
import { StageWave } from '@/components/daw/clip/clip';
import { clipCacheKey, setPhaseLockedGroupIds } from '@/components/daw/clip/stage';
import { buildCurrentBranchSnapshot, commitToBranchState } from '@/components/daw/editor/branch';
import { useCommands, useShortcuts } from '@/components/daw/editor/lifecycle';
import { computeBlobPitchCurve, extractBlobPitchContour } from '@/components/daw/toolbox/blobs';
import { ClipLauncher } from '@/components/daw/toolbox/clips';
import { Master } from '@/components/daw/toolbox/master';
import { Mixer } from '@/components/daw/toolbox/mixer';
import { resolveSlotLatencySamples } from '@/components/daw/toolbox/rack';
import { Toolbox, type ManualToolTab } from '@/components/daw/toolbox/toolbox';
import { fetchAudioArrayBuffer } from '@/lib/audio/fetch';
import { AudioDeck } from '@/lib/audio/deck';
import { dawEngine } from '@/lib/daw/engine';
import { computeReversedOffset, reverseAudioBuffer, subtractRegionsFromPlacement } from '@/lib/daw/engine/clips';
import { buildStrudelEvents } from '@/lib/daw/engine/synths';
import { DspHost, dspHost, shiftGainEnvelopeForSegment } from '@/lib/daw/host';
import { audioLogger } from '@/lib/daw/logger';
import { buildStockDeviceParamMaps, type MatchChainParams } from '@/lib/daw/match';
import { parseStrudelPattern } from '@/lib/daw/strudel/parse';
import { setModifier } from '@/lib/daw/strudel/modify';
import { buildWavePyramidFromPeaks } from '@/lib/daw/render/wave';
import {
  beginHistoryGesture,
  dawDoc,
  endHistoryGesture,
  roomSync,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import {
  createDefaultBus,
  createDefaultDevice,
  VOLUME_BOUNDS,
  type DAWTrack,
  type Device,
  type PitchBlob,
  type TrackType,
} from '@/lib/daw/types';
import { migrateRetiredDevice, migrateRetiredTrackDevices, wclapHost } from '@/lib/daw/wclap';
import { stretchWithSignalsmithWasm } from '@/lib/daw/worker/bounce';
import { runSpectralSurgerySync } from '@/lib/daw/worker/spectral';
import type { Commit, Task } from '@/lib/schema';

const APP_ROOT = path.resolve(__dirname, '../..');

function mockCanvasBox(canvas: HTMLCanvasElement, width = 400, height = 100) {
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

describe('Regression #1: StageWave smart click+hold/drag area selector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(dawEngine, 'seek').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-reg', 'Regression Song', 100, 'https://example.test/m.wav');
    useDawStore.setState({ bpm: 120, timeSignature: [4, 4], snapToGrid: true, gridSnap: 'bar' });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('creates selection on click+hold+drag across waveform (even when window handles move/up) and never triggers seek', () => {
    const onSeek = vi.fn();
    const onClearExtracted = vi.fn();
    const masterTrack = useDawStore.getState().tracks[0];
    const { container } = render(
      <StageWave
        songId="song-reg"
        track={masterTrack}
        trackId="master"
        totalDuration={100}
        viewStart={0}
        viewEnd={100}
        color="#4ef5b8"
        onSeek={onSeek}
        onClearActiveExtracted={onClearExtracted}
      />,
    );
    const canvas = container.querySelector('canvas.c1-stage-wave-canvas') as HTMLCanvasElement;
    expect(canvas).toBeTruthy();
    mockCanvasBox(canvas, 400, 100);

    // Press at x=80 (20s), hold 250ms -> drops initial 1-bar area selector cleanly
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 80, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    const heldSel = useDawStore.getState().selection;
    expect(heldSel).not.toBeNull();
    expect(heldSel!.start).toBeCloseTo(20, 1);
    expect(heldSel!.end).toBeCloseTo(22, 1);

    // Continue dragging via window (simulates <Range> overlay mounting over canvas!) to x=240 (60s)
    act(() => {
      window.dispatchEvent(
        Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 240, clientY: 50 }), {
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        Object.assign(new MouseEvent('pointerup', { bubbles: true, clientX: 240, clientY: 50 }), {
          pointerId: 1,
        }),
      );
    });

    const finalSel = useDawStore.getState().selection;
    expect(finalSel).not.toBeNull();
    expect(finalSel!.start).toBeCloseTo(20, 1);
    expect(finalSel!.end).toBeCloseTo(60, 1);
    expect(onSeek).not.toHaveBeenCalled();
    expect(onClearExtracted).toHaveBeenCalled();
  });

  it('falls back smoothly to unsnapped range when coarse bar grid would collapse a short drag', () => {
    const onSeek = vi.fn();
    const masterTrack = useDawStore.getState().tracks[0];
    const { container } = render(
      <StageWave
        songId="song-reg"
        track={masterTrack}
        trackId="master"
        totalDuration={10}
        viewStart={0}
        viewEnd={10}
        color="#4ef5b8"
        onSeek={onSeek}
      />,
    );
    const canvas = container.querySelector('canvas.c1-stage-wave-canvas') as HTMLCanvasElement;
    mockCanvasBox(canvas, 400, 100);

    // At 120 BPM 4/4, 1 bar = 2.0s. Dragging 0.25s -> 0.85s snaps both endpoints to 0s,
    // so fallback must preserve the unsnapped [0.25, 0.85] selection.
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 2, clientX: 10, clientY: 40 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 34, clientY: 40 });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 34, clientY: 40 });

    const sel = useDawStore.getState().selection;
    expect(sel).not.toBeNull();
    expect(sel!.end - sel!.start).toBeGreaterThanOrEqual(0.5);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it('seeks on quick tap and never seeks on aborted pointercancel', () => {
    const onSeek = vi.fn();
    const masterTrack = useDawStore.getState().tracks[0];
    const { container } = render(
      <StageWave
        songId="song-reg"
        track={masterTrack}
        trackId="master"
        totalDuration={100}
        viewStart={0}
        viewEnd={100}
        color="#4ef5b8"
        onSeek={onSeek}
      />,
    );
    const canvas = container.querySelector('canvas.c1-stage-wave-canvas') as HTMLCanvasElement;
    mockCanvasBox(canvas, 400, 100);

    // Aborted pointercancel must NOT seek
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 3, clientX: 100, clientY: 50 });
    fireEvent.pointerCancel(canvas, { pointerId: 3, clientX: 100, clientY: 50 });
    expect(onSeek).not.toHaveBeenCalled();
    expect(useDawStore.getState().selection).toBeNull();

    // Quick tap (< 220ms, < 4px move) seeks cleanly
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 4, clientX: 200, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(60);
    });
    fireEvent.pointerUp(canvas, { pointerId: 4, clientX: 201, clientY: 50 });
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek.mock.calls[0][0]).toBeCloseTo(50.25, 1);
  });

  it('preserves hold-only area selection on release without seeking', () => {
    const onSeek = vi.fn();
    const masterTrack = useDawStore.getState().tracks[0];
    const { container } = render(
      <StageWave
        songId="song-reg"
        track={masterTrack}
        trackId="master"
        totalDuration={100}
        viewStart={0}
        viewEnd={100}
        color="#4ef5b8"
        onSeek={onSeek}
      />,
    );
    const canvas = container.querySelector('canvas.c1-stage-wave-canvas') as HTMLCanvasElement;
    mockCanvasBox(canvas, 400, 100);

    fireEvent.pointerDown(canvas, { button: 0, pointerId: 5, clientX: 120, clientY: 50 });
    act(() => {
      vi.advanceTimersByTime(240);
    });
    fireEvent.pointerUp(canvas, { pointerId: 5, clientX: 120, clientY: 50 });

    const sel = useDawStore.getState().selection;
    expect(sel).not.toBeNull();
    expect(sel!.end).toBeGreaterThan(sel!.start);
    expect(onSeek).not.toHaveBeenCalled();
  });
});

describe('Regression #2: Lazy non-eager instrument track triggers (no eager stemming)', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-lazy', 'Lazy Check', 120, 'https://example.test/m.wav');
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('never adds empty instrument tracks on +SYNTH, +DRUMS, +SAMPLER, or +PATTERN clicks', () => {
    const activeTools: ManualToolTab[] = [];
    const mobileFocuses: Array<'toolbox' | 'studio'> = [];
    let latestAddTrack: ((type: TrackType) => void) | null = null;

    const Harness: React.FC = () => {
      const promptRef = useRef<HTMLTextAreaElement | null>(null);
      const cmds = useCommands({
        songDuration: 120,
        setActiveTool: (next) => {
          if (typeof next === 'string') activeTools.push(next);
        },
        setMobileFocus: (next) => {
          if (typeof next === 'string') mobileFocuses.push(next);
        },
        setTask: () => undefined as unknown as Task,
        promptInputRef: promptRef,
      });
      latestAddTrack = cmds.handleAddTrack;
      return null;
    };

    render(<Harness />);
    expect(useDawStore.getState().tracks).toHaveLength(1);

    for (const [trackType, expectedTool] of [
      ['pianoroll', 'keys'],
      ['sequencer', 'drums'],
      ['sample', 'sample'],
      ['strudel', 'strudel'],
    ] as const) {
      act(() => {
        latestAddTrack?.(trackType);
      });
      expect(useDawStore.getState().tracks).toHaveLength(1);
      expect(useDawStore.getState().activeWorkbenchTab).toBe('instruments');
      expect(activeTools[activeTools.length - 1]).toBe(expectedTool);
      expect(mobileFocuses[mobileFocuses.length - 1]).toBe('toolbox');
    }
  });

  it('preserves multi-instance focus cleanly when an instrument track already exists', () => {
    let latestAddTrack: ((type: TrackType) => void) | null = null;

    const Harness: React.FC = () => {
      const promptRef = useRef<HTMLTextAreaElement | null>(null);
      const cmds = useCommands({
        songDuration: 120,
        setActiveTool: () => {},
        setMobileFocus: () => {},
        setTask: () => {},
        promptInputRef: promptRef,
      });
      latestAddTrack = cmds.handleAddTrack;
      return null;
    };

    render(<Harness />);

    const keys1: DAWTrack = useDawStore.getState().addInstrumentTrack('keys', 'Lead Keys');
    const keys2: DAWTrack = useDawStore.getState().addInstrumentTrack('keys', 'Pad Keys');
    expect(useDawStore.getState().tracks).toHaveLength(3);

    // When Keys #2 is already selected, clicking +SYNTH keeps Keys #2 focused without adding a 3rd track
    useDawStore.getState().setSelectedTrackId(keys2.id);
    act(() => {
      latestAddTrack?.('pianoroll');
    });
    expect(useDawStore.getState().tracks).toHaveLength(3);
    expect(useDawStore.getState().selectedTrackId).toBe(keys2.id);

    // When Master is selected, clicking +SYNTH focuses existing Keys #1 without adding a new track
    useDawStore.getState().setSelectedTrackId('master');
    act(() => {
      latestAddTrack?.('pianoroll');
    });
    expect(useDawStore.getState().tracks).toHaveLength(3);
    expect(useDawStore.getState().selectedTrackId).toBe(keys1.id);
  });
});

function makeFakeAudioBuffer(left: Float32Array, right: Float32Array, sampleRate = 48000): AudioBuffer {
  const chs = [left, right];
  return {
    sampleRate,
    length: left.length,
    duration: left.length / sampleRate,
    numberOfChannels: 2,
    getChannelData: (c: number) => chs[c] ?? left,
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

describe('Slice 1.6 P0 Engine Killers (E-R1..E-R6)', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-s16', 'Slice 1.6 Song', 60, 'https://example.test/m.wav');
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('E-R1: recycles capture.chunk ArrayBuffers via capture.recycle Transferables and scopes vercel.json DIP strictly to /editor(.*)', () => {
    const posted: Array<{ msg: unknown; transfer?: unknown[] }> = [];
    const hostAny = dspHost as unknown as {
      workletNode: { port: { postMessage: (m: unknown, t?: unknown[]) => void } } | null;
      transport: { mode: string; recycleCaptureBuffers: (l: ArrayBuffer, r: ArrayBuffer) => boolean };
      handleWorkletMessage: (msg: unknown) => void;
    };
    const origNode = hostAny.workletNode;
    const origRecycle = hostAny.transport.recycleCaptureBuffers;
    const seenSamples: number[] = [];
    const unsub = dspHost.subscribeCaptureChunks((l, r) => {
      seenSamples.push(l[0], r[0]);
    });
    try {
      hostAny.workletNode = {
        port: {
          postMessage: (msg: unknown, transfer?: unknown[]) => {
            posted.push({ msg, transfer });
          },
        },
      };
      hostAny.transport.recycleCaptureBuffers = (left: ArrayBuffer, right: ArrayBuffer) => {
        hostAny.workletNode?.port.postMessage({ type: 'capture.recycle', left, right }, [left, right]);
        return true;
      };

      const left = new Float32Array([0.25, -0.5, 0.75, 0.125]);
      const right = new Float32Array([-0.25, 0.5, -0.75, -0.125]);
      hostAny.handleWorkletMessage({ type: 'capture.chunk', left, right });

      expect(seenSamples).toEqual([0.25, -0.25]);
      expect(posted).toHaveLength(1);
      expect(posted[0].msg).toEqual({
        type: 'capture.recycle',
        left: left.buffer,
        right: right.buffer,
      });
      expect(posted[0].transfer).toEqual([left.buffer, right.buffer]);
    } finally {
      unsub();
      hostAny.workletNode = origNode;
      hostAny.transport.recycleCaptureBuffers = origRecycle;
    }

    const vercel = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'vercel.json'), 'utf8')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const editorRule = vercel.headers.find((h) => h.source === '/editor(.*)');
    const rootRule = vercel.headers.find((h) => h.source === '/(.*)');
    expect(editorRule?.headers).toContainEqual({
      key: 'Document-Isolation-Policy',
      value: 'isolate-and-credentialless',
    });
    expect(rootRule?.headers.some((h) => h.key === 'Document-Isolation-Policy')).toBe(false);
  });

  it('E-R2: resolves active songId (and explicit opts.songId) when fetching cas:// audio chunks', async () => {
    const casMod = await import('@/lib/daw/cas');
    const fetchCasSpy = vi
      .spyOn(casMod, 'fetchCasChunk')
      .mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);

    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);

    await fetchAudioArrayBuffer(`cas://${hashA}`, 'high');
    expect(fetchCasSpy).toHaveBeenCalledWith(hashA, 'song-s16', expect.any(Object));

    await fetchAudioArrayBuffer(`cas://${hashB}`, 'high', { songId: 'song-explicit' });
    expect(fetchCasSpy).toHaveBeenCalledWith(hashB, 'song-explicit', expect.any(Object));
  });

  it('E-R3: forwards resolved CSS theme palette in both mount and refresh OffscreenCanvas messages', () => {
    const workerPosts: Array<{ msg: Record<string, unknown>; transfer?: unknown[] }> = [];
    const hostAny = wclapHost as unknown as {
      uiWorker: { postMessage: (msg: Record<string, unknown>, transfer?: unknown[]) => void } | null;
      instances: Map<string, Record<string, unknown>>;
    };
    const origWorker = hostAny.uiWorker;
    const testId = 'test-wclap-er3';
    const canvas = document.createElement('canvas');
    const fakeOffscreen = { width: 320, height: 180 };
    (canvas as unknown as { transferControlToOffscreen: () => unknown }).transferControlToOffscreen = () =>
      fakeOffscreen;

    hostAny.uiWorker = {
      postMessage: (msg: Record<string, unknown>, transfer?: unknown[]) => {
        workerPosts.push({ msg, transfer });
      },
    };
    hostAny.instances.set(testId, {
      id: testId,
      pluginId: 'space.rawchunks.sculptor',
      name: 'Sculptor',
      manifest: { id: 'space.rawchunks.sculptor', name: 'Sculptor', uiKind: 'sculptor' },
      params: [],
      paramValues: new Map<number, number>(),
      state: 'ready',
    });

    try {
      const unmount1 = wclapHost.mountUiCanvas(testId, canvas, 2);
      const mountMsg = workerPosts.find((p) => p.msg.type === 'mount');
      expect(mountMsg).toBeDefined();
      expect(mountMsg?.msg.palette).toBeDefined();
      expect(typeof (mountMsg?.msg.palette as Record<string, unknown>).primary).toBe('string');

      // Re-mounting the same already-transferred canvas emits a refresh message carrying palette
      const unmount2 = wclapHost.mountUiCanvas(testId, canvas, 2);
      const refreshMsg = workerPosts.find((p) => p.msg.type === 'refresh');
      expect(refreshMsg).toBeDefined();
      expect(refreshMsg?.msg.palette).toBeDefined();
      expect(typeof (refreshMsg?.msg.palette as Record<string, unknown>).primary).toBe('string');

      unmount2();
      unmount1();
    } finally {
      hostAny.instances.delete(testId);
      hostAny.uiWorker = origWorker;
    }
  });

  it('E-R4: queues live pushNote / triggerSynthNote events while synth WASM is mounting and flushes FIFO once ready', () => {
    const hostAny = dspHost as unknown as {
      pendingBuiltinMounts: Map<string, Promise<boolean>>;
      instrumentWclapKeys: Set<string>;
      readyExternalSlots: Set<string>;
      pendingSynthNotes: Map<string, Array<Record<string, unknown>>>;
      flushPendingSynthNotes: (trackId: string) => void;
    };
    const posted: Array<Record<string, unknown>> = [];
    const postSpy = vi
      .spyOn(dspHost as unknown as { post: (m: Record<string, unknown>) => void }, 'post')
      .mockImplementation((m) => posted.push(m));

    const tid = 'track-er4-keys';
    const slotKey = `${tid}:0`;
    hostAny.readyExternalSlots.delete(slotKey);
    hostAny.instrumentWclapKeys.add(slotKey);
    hostAny.pendingBuiltinMounts.set(slotKey, new Promise<boolean>(() => {}));

    try {
      dspHost.pushNote(tid, { pitch: 60, velocity: 0.9, isOn: true, kind: 'synth' });
      dspHost.triggerSynthNote(tid, { midi: 64, velocity: 0.8 });
      dspHost.releaseSynthNote(tid, 64);

      const notePostsBefore = posted.filter(
        (m) => m.type === 'event.note' || m.type === 'synth.noteOn' || m.type === 'synth.noteOff',
      );
      expect(notePostsBefore).toHaveLength(0);
      expect(hostAny.pendingSynthNotes.get(tid)?.length).toBe(3);

      // Simulate synth WASM mount finishing
      hostAny.pendingBuiltinMounts.delete(slotKey);
      hostAny.readyExternalSlots.add(slotKey);
      hostAny.flushPendingSynthNotes(tid);

      expect(hostAny.pendingSynthNotes.has(tid)).toBe(false);
      const notePostsAfter = posted.filter(
        (m) => m.type === 'event.note' || m.type === 'synth.noteOn' || m.type === 'synth.noteOff',
      );
      expect(notePostsAfter.map((m) => `${m.type}:${m.pitch ?? m.midi}`)).toEqual([
        'event.note:60',
        'synth.noteOn:64',
        'synth.noteOff:64',
      ]);
    } finally {
      postSpy.mockRestore();
      hostAny.pendingBuiltinMounts.delete(slotKey);
      hostAny.instrumentWclapKeys.delete(slotKey);
      hostAny.readyExternalSlots.delete(slotKey);
      hostAny.pendingSynthNotes.delete(tid);
    }
  });

  it('E-R5: reverses PCM buffers accurately, computes reversed subclip offsets, invalidates clipSig on envelope/reversed, and pushes gainEnvelope to host', () => {
    const buf = makeFakeAudioBuffer(
      new Float32Array([1, 2, 3, 4]),
      new Float32Array([10, 20, 30, 40]),
      48000,
    );
    const rev = reverseAudioBuffer(buf);
    expect(Array.from(rev.getChannelData(0))).toEqual([4, 3, 2, 1]);
    expect(Array.from(rev.getChannelData(1))).toEqual([40, 30, 20, 10]);

    // Subclip [offset=2s, duration=3s] inside a 10s source reverses to offset = 10 - (2 + 3) = 5s
    expect(computeReversedOffset(10, 2, 3)).toBeCloseTo(5, 6);
    expect(computeReversedOffset(10, 0, 10)).toBeCloseTo(0, 6);

    // Restore syncTrackClips on dawEngine to verify real ClipController clipSig + atomic gainEnvelope placement
    vi.restoreAllMocks();
    const setPlaceSpy = vi.spyOn(dspHost, 'setTrackPlacements').mockImplementation(() => {});
    const uploadSpy = vi.spyOn(dspHost, 'uploadClip').mockImplementation(() => {});
    const track: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      id: 't-er5',
      name: 'Lead',
      clips: [
        {
          id: 'c-er5',
          name: 'Lead Clip',
          url: 'https://example.test/er5.wav',
          buffer: makeFakeAudioBuffer(new Float32Array([0.1, 0.2, 0.3, 0.4]), new Float32Array([0.1, 0.2, 0.3, 0.4]), 48000),
          startTime: 0,
          offset: 0,
          duration: 4 / 48000,
          gainEnvelope: [
            { relSec: 0, gainDb: 0 },
            { relSec: 0.00005, gainDb: -6 },
          ],
          fadeInShape: 's-curve',
          reversed: false,
        },
      ],
    };
    useDawStore.setState({ tracks: [useDawStore.getState().tracks[0], track] });
    dawEngine.syncTrackClips(track);
    expect(setPlaceSpy).toHaveBeenCalled();
    const firstSyncCall = setPlaceSpy.mock.calls.find((c) => c[0] === 't-er5');
    expect(firstSyncCall?.[1]?.[0]?.gainEnvelope).toEqual([
      { relSec: 0, gainDb: 0, curve: 0 },
      { relSec: 0.00005, gainDb: -6, curve: 0 },
    ]);

    // Changing only gainEnvelope or reversed must bust clipSig and re-sync
    const callsBefore = setPlaceSpy.mock.calls.length;
    const reversedTrack: DAWTrack = {
      ...track,
      clips: [{ ...track.clips[0], reversed: true, gainEnvelope: [] }],
    };
    useDawStore.setState({ tracks: [useDawStore.getState().tracks[0], reversedTrack] });
    dawEngine.syncTrackClips(reversedTrack);
    expect(setPlaceSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    const latestSyncCall = setPlaceSpy.mock.calls[setPlaceSpy.mock.calls.length - 1];
    expect(latestSyncCall?.[0]).toBe('t-er5');
    expect(latestSyncCall?.[1]?.[0]?.gainEnvelope).toBeUndefined();
    expect(uploadSpy).toHaveBeenCalled();
  });

  it('E-R6: Signalsmith WASM streams continuously without 5.3ms _seek resets and preserves Strudel waves 0..5', () => {
    const sr = 48000;
    const inFrames = sr; // 1.0s 440 Hz stereo sine
    const srcL = new Float32Array(inFrames);
    const srcR = new Float32Array(inFrames);
    for (let i = 0; i < inFrames; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / sr);
      srcL[i] = s;
      srcR[i] = s;
    }

    const stretched = stretchWithSignalsmithWasm(
      srcL,
      srcR,
      sr,
      [{ sourceStartSec: 0, sourceEndSec: 1.0, timelineStartSec: 0, timelineEndSec: 2.0, rate: 0.5 }],
      { semitones: 0, mode: 'elastic' },
    );

    expect(stretched.left.length).toBe(sr * 2);
    // Measure steady-state region [0.3s..1.7s]: phase-coherent 440 Hz sine has RMS ~0.707, zero-crossing freq ~440 Hz, smooth derivative
    const start = Math.floor(0.3 * sr);
    const end = Math.floor(1.7 * sr);
    let sumSq = 0;
    let zeroCrossings = 0;
    let maxJump = 0;
    for (let i = start; i < end; i++) {
      const v = stretched.left[i];
      sumSq += v * v;
      if (i > start) {
        const prev = stretched.left[i - 1];
        if (prev <= 0 && v > 0) zeroCrossings++;
        const jump = Math.abs(v - prev);
        if (jump > maxJump) maxJump = jump;
      }
    }
    const rms = Math.sqrt(sumSq / (end - start));
    const estHz = zeroCrossings / ((end - start) / sr);
    expect(rms).toBeGreaterThan(0.55);
    expect(Math.abs(estHz - 440)).toBeLessThan(15);
    expect(maxJump).toBeLessThan(0.14);

    // Strudel wave clamp allows waves 0..5 (Sine..SuperSaw)
    const bounceSrc = fs.readFileSync(path.join(APP_ROOT, 'src/lib/daw/worker/bounce.ts'), 'utf8');
    expect(bounceSrc).toContain('Math.min(5, Math.round(mpe.wave))');
  });
});

describe('Slice 1.6 UI Regressions (U-R1..U-R7 & spectral.ts:311)', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-ui', 'UI Regressions', 60, 'https://example.test/m.wav');
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('U-R1: volume fader smoothly reaches +6 dB at 100% with zero snap-back at 84.5%', () => {
    expect(VOLUME_BOUNDS.max).toBeGreaterThanOrEqual(2.0);
    const maxLin = logSliderToLinear(1.0);
    expect(maxLin).toBeCloseTo(Math.pow(10, 6 / 20), 4);
    expect(linearToLogSlider(maxLin)).toBeCloseTo(1.0, 4);
    expect(logSliderToLinear(0.75)).toBeCloseTo(1.0, 4);
    expect(linearToLogSlider(1.0)).toBeCloseTo(0.75, 4);
  });

  it('U-R2: cycling Send Tap keeps SEND A/B synced with bus.sends[0..1] and host keeps sendA/sendB authoritative', () => {
    const sendSpy = vi.spyOn(dspHost, 'setTrackSend').mockImplementation(() => {});
    const stemTrack: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      id: 'stem-u2',
      name: 'Vocals',
      type: 'stem',
      bus: { ...createDefaultBus(), sendA: 0.4, sendB: 0.25 },
    };
    useDawStore.setState({
      tracks: [useDawStore.getState().tracks[0], stemTrack],
      selectedTrackId: 'stem-u2',
      mixerRoutingOpen: true,
    });

    const { container } = render(<Mixer />);
    // Cycle Send Tap button on Vocals strip
    const tapBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.toLowerCase().includes('send tap'),
    );
    expect(tapBtn).toBeTruthy();
    fireEvent.click(tapBtn!);

    const afterTap = useDawStore.getState().tracks.find((t) => t.id === 'stem-u2')!;
    expect(afterTap.bus?.sends?.find((s) => s.auxIdx === 0)?.gain).toBeCloseTo(0.4, 4);
    expect(afterTap.bus?.sends?.find((s) => s.auxIdx === 1)?.gain).toBeCloseTo(0.25, 4);

    // Drag SEND A slider -> both bus.sendA and bus.sends[auxIdx=0].gain update together
    const sendASlider = Array.from(container.querySelectorAll('input[type="range"]')).find((el) =>
      el.getAttribute('aria-label')?.includes('Send A'),
    ) as HTMLInputElement | undefined;
    expect(sendASlider).toBeTruthy();
    fireEvent.change(sendASlider!, { target: { value: '0.82' } });
    const afterDrag = useDawStore.getState().tracks.find((t) => t.id === 'stem-u2')!;
    expect(afterDrag.bus?.sendA).toBeCloseTo(0.82, 4);
    expect(afterDrag.bus?.sends?.find((s) => s.auxIdx === 0)?.gain).toBeCloseTo(0.82, 4);

    // Host enforces sendA/sendB authority for auxIdx 0/1 even if bus.sends carries a stale gain
    sendSpy.mockClear();
    dspHost.setTrackBus('stem-u2', {
      ...createDefaultBus(),
      sendA: 0.77,
      sendB: 0.33,
      sends: [
        { auxIdx: 0, gain: 0.1, tap: 'preFader' },
        { auxIdx: 1, gain: 0.05, tap: 'preFx' },
      ],
    });
    expect(sendSpy).toHaveBeenCalledWith('stem-u2', { auxIdx: 0, gain: 0.77, tap: 'preFader' });
    expect(sendSpy).toHaveBeenCalledWith('stem-u2', { auxIdx: 1, gain: 0.33, tap: 'preFx' });
  });

  it('U-R3: renders QUANT pill in ClipLauncher header and NOT in MST -> SPATIAL header', () => {
    const onCycleQuant = vi.fn();
    const { container: clipsContainer, unmount } = render(
      <ClipLauncher quantBars={2} onCycleQuant={onCycleQuant} />,
    );
    const quantBtn = Array.from(clipsContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('QUANT 2 BAR'),
    );
    expect(quantBtn).toBeTruthy();
    fireEvent.click(quantBtn!);
    expect(onCycleQuant).toHaveBeenCalledTimes(1);
    unmount();

    useDawStore.setState({ activeWorkbenchTab: 'stage' });
    const { container: tbContainer } = render(<Toolbox />);
    const quantButtons = Array.from(tbContainer.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('QUANT'),
    );
    // QUANT pill lives strictly inside ClipLauncher (.wb-clips-panel), never in MST -> SPATIAL header
    expect(quantButtons).toHaveLength(1);
    expect(quantButtons[0].closest('.wb-clips-panel')).toBeTruthy();
    expect(quantButtons[0].closest('.wb-spatial-panel')).toBeNull();
  });

  it('U-R4: keyboard shortcuts A seeds volume auto lane, S splits phase-locked drum tracks, and Esc exits tool/spectral cleanly', () => {
    const drum1: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      id: 'drum-kick',
      name: 'Kick',
      type: 'stem',
      stemType: 'kick',
      phaseLocked: true,
      clips: [{ id: 'ck1', name: 'Kick', url: 'https://example.test/k.wav', startTime: 0, offset: 0, duration: 20 }],
    };
    const drum2: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      id: 'drum-snare',
      name: 'Snare',
      type: 'stem',
      stemType: 'snare',
      phaseLocked: true,
      clips: [{ id: 'cs1', name: 'Snare', url: 'https://example.test/s.wav', startTime: 0, offset: 0, duration: 20 }],
    };
    useDawStore.setState({
      tracks: [useDawStore.getState().tracks[0], drum1, drum2],
      selectedTrackId: 'drum-kick',
      playhead: 8,
      automationVisible: false,
      stageTool: 'split',
      spectralMode: 'spec',
    });
    setPhaseLockedGroupIds(['drum-kick', 'drum-snare']);

    const Harness: React.FC = () => {
      useShortcuts({
        songDuration: 60,
        onPlayPause: () => {},
        onSeek: () => {},
        onStop: () => {},
        onOpenCommandPalette: () => {},
      });
      return null;
    };
    render(<Harness />);

    try {
      // Esc exits stageTool & spectralMode cleanly
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useDawStore.getState().stageTool).toBe('select');
      expect(useDawStore.getState().spectralMode).toBe('wave');

      // A seeds default volume automation lane for selected track
      fireEvent.keyDown(window, { key: 'a' });
      expect(useDawStore.getState().automationVisible).toBe(true);
      expect(
        useDawStore.getState().automationLanes.some((l) => l.trackId === 'drum-kick' && l.param === 'volume'),
      ).toBe(true);

      // S splits BOTH phase-locked drum tracks at playhead=8
      fireEvent.keyDown(window, { key: 's' });
      const tracksAfter = useDawStore.getState().tracks;
      expect(tracksAfter.find((t) => t.id === 'drum-kick')!.clips.length).toBe(2);
      expect(tracksAfter.find((t) => t.id === 'drum-snare')!.clips.length).toBe(2);
    } finally {
      setPhaseLockedGroupIds([]);
    }
  });

  it('U-R5: MasterStage exposes 1-click ORIG button calling selectMasterVersion(null) and TakeCompLanes highlights ORG/MST', () => {
    const selectVer = vi.fn().mockResolvedValue(undefined);
    const startSpy = vi.spyOn(dawEngine, 'startTransport').mockResolvedValue(undefined);
    const masterTrack: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      activeVersionTakeId: 'take-remix-1',
    };
    useDawStore.setState({
      tracks: [masterTrack],
      selectMasterVersion: selectVer,
    });
    const fakeSong = {
      id: 'song-ui',
      title: 'UI Regressions',
      audioUrl: 'https://example.test/m.wav',
      duration: 60,
    } as Parameters<typeof MasterStage>[0]['song'];
    const remixTake = {
      id: 'take-remix-1',
      songId: 'song-ui',
      task: 'remix' as const,
      audioUrl: 'https://example.test/remix.wav',
      prompt: 'Club Remix',
      status: 'completed' as const,
      createdAt: new Date().toISOString(),
    };
    const { container, unmount } = render(
      <MasterStage
        song={fakeSong}
        masterTrack={masterTrack}
        liveMasterClips={masterTrack.clips}
        masterSegments={[]}
        masterLanes={[]}
        mountableLanes={[]}
        masterRemixTakes={[remixTake]}
        allExtractedTakes={[]}
        activeExtractedTake={null}
        overlays={[]}
        highlighted={[]}
        selectedTrackId="master"
        duration={60}
        totalDuration={60}
        viewStart={0}
        viewEnd={60}
        laneWidth={800}
        laneViewport={{ start: 0, end: 60 }}
        isSingleTrack={true}
        isMasterFocused={true}
        spectralMode="wave"
        automationLane={null}
        masterExpanded={true}
        hasExtractedStems={false}
        isSeparating={false}
        isMasterPlaying={false}
        isManualSelection={false}
        selectionMatchesTake={false}
        hasMasterLocalEdits={false}
        hasNonOriginalActiveTake={true}
        canRevertMaster={false}
        mergeableMountedIds={[]}
        drag={null}
        clipDrag={null}
        onToggleMasterExpanded={vi.fn()}
        onExpandMaster={vi.fn()}
        onViewportChange={vi.fn()}
        onDragChange={vi.fn()}
        onClipDragChange={vi.fn()}
        onFocusDent={vi.fn()}
        onSelectActiveExtracted={vi.fn()}
      />,
    );
    const origBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'ORIG');
    expect(origBtn).toBeTruthy();
    fireEvent.click(origBtn!);
    expect(selectVer).toHaveBeenCalledWith(null);
    startSpy.mockRestore();
    unmount();

    // TakeCompStrip highlights ORIGINAL when activeVersionTakeId === 'MST' or 'ORG'
    const compTrack: DAWTrack = {
      ...useDawStore.getState().tracks[0],
      id: 'stem-comp',
      activeVersionTakeId: 'MST',
      compRegions: [],
    };
    const { container: compContainer } = render(
      <TakeCompStrip
        track={compTrack}
        layerTakes={[
          {
            id: 'take-alt-1',
            songId: 'song-ui',
            task: 'edit',
            audioUrl: 'https://example.test/alt.wav',
            prompt: 'Alt',
            status: 'completed',
            createdAt: new Date().toISOString(),
          },
        ]}
        totalDuration={60}
        viewStart={0}
        viewEnd={60}
        laneColor="var(--primary)"
      />,
    );
    const activePromoteBtn = Array.from(compContainer.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-pressed') === 'true' && b.textContent?.trim() === 'ACTIVE',
    );
    expect(activePromoteBtn).toBeTruthy();
    expect(activePromoteBtn?.getAttribute('aria-label')).toContain('Orig');
  });

  it('U-R6 & spectral.ts:311: combines all active non-empty draft shapes (box + brush) regardless of active tool', () => {
    const sr = 16000;
    const len = sr; // 1.0s
    const sig = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      // 1000 Hz tone throughout the full 1s clip
      sig[i] = 0.6 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    }

    // Active tool is 'brush' (with strokes at 0.72..0.85s), while box covers 0.15..0.35s around 1000 Hz.
    // Both regions MUST be attenuated when gainDb = -36!
    const res = runSpectralSurgerySync({
      channels: [sig],
      sampleRate: sr,
      tool: 'brush',
      gainDb: -36,
      box: { startSec: 0.15, endSec: 0.35, lowHz: 700, highHz: 1300 },
      brushStrokes: [
        { timeSec: 0.75, freqHz: 1000, radiusSec: 0.08, radiusHz: 300 },
        { timeSec: 0.80, freqHz: 1000, radiusSec: 0.08, radiusHz: 300 },
      ],
    });

    const rmsRange = (buf: Float32Array, t0: number, t1: number) => {
      const a = Math.floor(t0 * sr);
      const b = Math.floor(t1 * sr);
      let s = 0;
      for (let i = a; i < b; i++) s += buf[i] * buf[i];
      return Math.sqrt(s / Math.max(1, b - a));
    };

    const origBoxRms = rmsRange(sig, 0.2, 0.3);
    const editedBoxRms = rmsRange(res.edited[0], 0.2, 0.3);
    const editedBrushRms = rmsRange(res.edited[0], 0.75, 0.82);
    const editedUntouchedRms = rmsRange(res.edited[0], 0.45, 0.58);

    expect(editedBoxRms).toBeLessThan(origBoxRms * 0.2);
    expect(editedBrushRms).toBeLessThan(origBoxRms * 0.35);
    expect(editedUntouchedRms).toBeGreaterThan(origBoxRms * 0.85);
  });

  it('U-R7: exposes all 5 SCULPT_PRESETS including GRIT and FLAT reset without .slice(0, 3) truncation', () => {
    const { container } = render(<Master />);
    const sculptTabBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'SCULPT',
    );
    expect(sculptTabBtn).toBeTruthy();
    fireEvent.click(sculptTabBtn!);

    const presetLabels = Array.from(container.querySelectorAll('[aria-label="Wave Sculpt presets"] button')).map(
      (b) => b.textContent?.trim(),
    );
    expect(presetLabels).toEqual(['PUNCH', 'WARM', 'CRISP', 'GRIT', 'FLAT']);
  });
});

describe('Slice 1.6 Audit-2 State, Migration & Mock Fixes (A2-1..A2-5)', () => {
  beforeEach(() => {
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateClipTransport').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    useDawStore.getState().initProject('song-a2', 'Audit 2', 60, 'https://example.test/m.wav');
  });

  afterEach(() => {
    cleanup();
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('A2-1: migrateRetiredDevice uses exact stock param keys and migrateRetiredTrackDevices migrates auxBuses[2..15]', () => {
    const glue = migrateRetiredDevice({
      id: 'g1',
      kind: 'wclap',
      pluginId: 'space.rawchunks.glue',
      name: 'Glue',
      enabled: true,
      params: { '0': -20, '1': 4, '5': 0.85 },
    });
    expect(glue.kind).toBe('comp');
    expect(glue.params.threshold).toBeCloseTo(-20, 4);
    expect(glue.params.thresholdDb).toBeUndefined();

    const hall = migrateRetiredDevice({
      id: 'h1',
      kind: 'wclap',
      pluginId: 'space.rawchunks.hall',
      name: 'Hall',
      enabled: true,
      params: { '0': 4.2, '1': 1.0, '2': 6500, '3': 35, '5': 0.5 },
    });
    expect(hall.kind).toBe('reverb');
    expect(hall.params.mode).toBe(0);
    expect(hall.params.predelayMs).toBeCloseTo(35, 4);
    expect(typeof hall.params.damping).toBe('number');
    expect(Number(hall.params.damping)).toBeGreaterThanOrEqual(0);
    expect(Number(hall.params.damping)).toBeLessThanOrEqual(1);

    const tape = migrateRetiredDevice({
      id: 't1',
      kind: 'wclap',
      pluginId: 'space.rawchunks.tape',
      name: 'Tape',
      enabled: true,
      params: { '0': 0.7, '1': 0.3, '2': 0.6, '4': 0.8 },
    });
    expect(tape.kind).toBe('saturator');
    expect(tape.params.toneHz).toBeUndefined();
    expect(Number(tape.params.tone)).toBeGreaterThanOrEqual(0);
    expect(Number(tape.params.tone)).toBeLessThanOrEqual(1);

    const res = migrateRetiredTrackDevices(
      useDawStore.getState().tracks,
      undefined,
      {
        2: {
          id: 'aux-2',
          devices: [
            {
              id: 'aux-glue',
              kind: 'wclap',
              pluginId: 'space.rawchunks.glue',
              name: 'Glue',
              enabled: true,
              params: { '0': -14 },
            },
          ],
        },
      } as Record<number, { id?: string; devices?: Device[] }>,
    );
    expect(res.changed).toBe(true);
    const aux2 = res.auxBuses?.[2] as { devices?: Device[] } | undefined;
    expect(aux2?.devices?.[0].kind).toBe('comp');
    expect(aux2?.devices?.[0].params.threshold).toBeCloseTo(-14, 4);
  });

  it('A2-2: Blobs pitch contour follows real analyzed audio pitch and supports driftAmt in [0, 2] without synthetic sine decoration', () => {
    const sr = 24000;
    const len = sr; // 1s note starting at A4 (440 Hz = MIDI 69) gliding up +1 semitone
    const pcm = new Float32Array(len);
    let phase = 0;
    for (let i = 0; i < len; i++) {
      const tNorm = i / len;
      const midi = 69 + tNorm; // real upward pitch drift of +1 semitone
      const hz = 440 * Math.pow(2, (midi - 69) / 12);
      phase += (2 * Math.PI * hz) / sr;
      pcm[i] = 0.7 * Math.sin(phase);
    }
    const buf = makeFakeAudioBuffer(pcm, pcm, sr);
    const blob: PitchBlob = {
      id: 1,
      startSec: 0.05,
      endSec: 0.95,
      origMidi: 69.5,
      targetMidi: 70,
      driftAmt: 1.0,
      vibScale: 1.0,
      formantSt: 0,
      gainDb: 0,
      timeShiftS: 0,
      unpitched: false,
    };

    const contour = extractBlobPitchContour(buf, blob);
    expect(contour).not.toBeNull();
    expect(contour!.length).toBeGreaterThanOrEqual(6);
    // Contour must rise monotonically from negative deviation to positive deviation
    expect(contour![contour!.length - 1]).toBeGreaterThan(contour![0] + 0.4);

    // Flattening driftAmt=0, vibScale=0 flattens the curve strictly onto targetMidi
    const flatCurve = computeBlobPitchCurve({ ...blob, driftAmt: 0, vibScale: 0 }, null, null, contour);
    for (const pt of flatCurve) {
      expect(pt.midi).toBeCloseTo(70, 5);
    }

    // Exaggerating driftAmt=2 doubles the analyzed slope over driftAmt=1
    const c1 = computeBlobPitchCurve({ ...blob, driftAmt: 1, vibScale: 0 }, null, null, contour);
    const c2 = computeBlobPitchCurve({ ...blob, driftAmt: 2, vibScale: 0 }, null, null, contour);
    const span1 = c1[c1.length - 1].midi - c1[0].midi;
    const span2 = c2[c2.length - 1].midi - c2[0].midi;
    expect(span2).toBeCloseTo(span1 * 2, 3);

    const blobsSrc = fs.readFileSync(path.join(APP_ROOT, 'src/components/daw/toolbox/blobs.tsx'), 'utf8');
    expect(blobsSrc).not.toContain('Math.sin(tNorm * Math.PI * 5)');
    expect(blobsSrc).toContain('clamp(drag.orig.driftAmt + dy / 80, 0, 2)');
  });

  it('A2-3: buildCurrentBranchSnapshot and commitToBranchState round-trip auxBuses, vcaGroups, tempoMap, meterMap, markers, and modRoutes', () => {
    useDawStore.setState({
      auxBuses: { 2: 'aux-2', 3: 'aux-3' },
      vcaGroups: [{ id: 'vca-1', name: 'Drums VCA', gain: 0.85, muted: false, memberTrackIds: ['master'] }],
      tempoMap: [{ timeSec: 0, bpm: 120 }, { timeSec: 16, bpm: 132 }],
      meterMap: [{ timeSec: 0, numerator: 4, denominator: 4 }, { timeSec: 16, numerator: 3, denominator: 4 }],
      markers: [{ id: 'mk-1', timeSec: 8, name: 'Chorus' }],
      modRoutes: [
        {
          id: 'mr-1',
          sourceTrackId: 'master',
          sourceKind: 'lfo',
          targetTrackId: 'master',
          targetParam: 'pan',
          depth: 0.4,
          rateHz: 2,
          enabled: true,
        },
      ],
    });

    const snap = buildCurrentBranchSnapshot('feat-mix');
    expect(snap.auxBuses).toEqual({ 2: 'aux-2', 3: 'aux-3' });
    expect(snap.vcaGroups).toHaveLength(1);
    expect(snap.tempoMap).toHaveLength(2);
    expect(snap.meterMap).toHaveLength(2);
    expect(snap.markers).toHaveLength(1);
    expect(snap.modRoutes).toHaveLength(1);

    const fakeCommit: Commit = {
      id: 'c-1',
      song_id: 'song-a2',
      message: 'Mix snapshot',
      created_at: new Date().toISOString(),
      timeline_snapshot: snap as unknown as Record<string, unknown>,
    };
    const restored = commitToBranchState(fakeCommit, 'feat-mix');
    expect(restored?.auxBuses).toEqual({ 2: 'aux-2', 3: 'aux-3' });
    expect(restored?.vcaGroups?.[0].id).toBe('vca-1');
    expect(restored?.tempoMap?.[1].bpm).toBe(132);
    expect(restored?.meterMap?.[1].numerator).toBe(3);
    expect(restored?.markers?.[0].name).toBe('Chorus');
    expect(restored?.modRoutes?.[0].id).toBe('mr-1');
  });

  it('A2-4: resolveSlotLatencySamples computes exact DSP latencies and prefers live dspHost slot latency', () => {
    const eqLin: Device = { ...createDefaultDevice('eq'), params: { linearPhase: true } };
    const eqMin: Device = { ...createDefaultDevice('eq'), params: { linearPhase: false } };
    const limNoClip: Device = {
      ...createDefaultDevice('limiter'),
      params: { lookaheadMs: 2.0, clipEnable: false, clipKnee: 0 },
    };
    const limWithClip: Device = {
      ...createDefaultDevice('limiter'),
      params: { lookaheadMs: 2.0, clipEnable: true, clipKnee: 0 },
    };
    const satOs: Device = { ...createDefaultDevice('saturator'), params: { oversample: '4x', mode: 'tube' } };
    const filterOs: Device = { ...createDefaultDevice('filter'), params: { drive: 0.5, oversample: '4x' } };
    const pitchDev: Device = createDefaultDevice('pitch');

    expect(resolveSlotLatencySamples(eqLin, 48000)).toBe(256);
    expect(resolveSlotLatencySamples(eqMin, 48000)).toBe(0);
    expect(resolveSlotLatencySamples(limNoClip, 48000)).toBe(96);
    expect(resolveSlotLatencySamples(limWithClip, 48000)).toBe(124);
    expect(resolveSlotLatencySamples(satOs, 48000)).toBe(28);
    expect(resolveSlotLatencySamples(filterOs, 48000)).toBe(28);
    expect(resolveSlotLatencySamples(pitchDev, 48000)).toBe(2048);

    const liveSpy = vi.spyOn(dspHost, 'getSlotLatencySamples').mockReturnValue(512);
    expect(resolveSlotLatencySamples(pitchDev, 48000, 'master')).toBe(512);
    liveSpy.mockRestore();
  });

  it('A2-5: stores autoPassByTrack in Zustand store (clearing on song switch) and removes dead selectedStems/extractDrumMidi placebos', () => {
    useDawStore.getState().setTrackAutoPassMode('master', 'latch');
    expect(useDawStore.getState().autoPassByTrack['master']).toBe('latch');

    useDawStore.getState().initProject('song-new', 'Next Song', 45, 'https://example.test/next.wav');
    expect(useDawStore.getState().autoPassByTrack).toEqual({});

    const deckSrc = fs.readFileSync(path.join(APP_ROOT, 'src/components/daw/deck/deck.tsx'), 'utf8');
    const paramsSrc = fs.readFileSync(path.join(APP_ROOT, 'src/components/daw/deck/params.tsx'), 'utf8');
    expect(deckSrc).not.toContain('selectedStems');
    expect(deckSrc).not.toContain('extractDrumMidi');
    expect(paramsSrc).not.toContain('selectedStems');
    expect(paramsSrc).not.toContain('extractDrumMidi');
  });

  it('P1-A040-01: Master Track 0 emits placement.gain.set (split-shifted) & placement.fx.add atomically in syncAllTracks/syncOriginals and matches offline renderPcm', async () => {
    vi.restoreAllMocks();
    const sr = 48000;
    const durSec = 1.0;
    const frames = Math.round(sr * durSec);
    const toneL = new Float32Array(frames);
    const toneR = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const s = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
      toneL[i] = s;
      toneR[i] = s;
    }
    const masterBuf = makeFakeAudioBuffer(toneL, toneR, sr);
    const clipEq: Device = {
      ...createDefaultDevice('eq'),
      id: 'clip-eq-mst',
      enabled: true,
      bypassed: false,
      params: { b4Gain: -6, b4Freq: 1000, b4Q: 1.0, b4Enabled: true },
    };
    const gainEnv = [
      { relSec: 0, gainDb: 0, curve: 0 },
      { relSec: 1.0, gainDb: -24, curve: 0 },
    ];

    // 1. Verify exact mathematical split-relative envelope shift (linear + curved)
    const shiftedHalf = shiftGainEnvelopeForSegment(gainEnv, 0.5);
    expect(shiftedHalf).toEqual([
      { relSec: 0, gainDb: -12, curve: 0 },
      { relSec: 0.5, gainDb: -24, curve: 0 },
    ]);
    const curvedEnv = [
      { relSec: 0, gainDb: 0, curve: 0.6 },
      { relSec: 10, gainDb: -20, curve: 0 },
    ];
    const shiftedCurved = shiftGainEnvelopeForSegment(curvedEnv, 4);
    expect(shiftedCurved[0].relSec).toBe(0);
    expect(shiftedCurved[0].gainDb).toBeCloseTo(-10.88, 6);
    expect(shiftedCurved[0].curve).toBeCloseTo(0.36 / 0.76, 6);
    expect(shiftedCurved[1]).toEqual({ relSec: 6, gainDb: -20, curve: 0 });

    // 2. Verify subtractRegionsFromPlacement splits placement and shifts gainEnvelope on segment 2
    const splitPls = subtractRegionsFromPlacement(
      {
        clipKey: 'master:c-mst-env',
        clipId: 'c-mst-env',
        startSec: 0,
        offsetSec: 0,
        durationSec: 1.0,
        gain: 1,
        gainEnvelope: gainEnv,
        devices: [clipEq],
      },
      [{ start: 0.2, end: 0.5 }],
    );
    expect(splitPls).toHaveLength(2);
    expect(splitPls[0].startSec).toBeCloseTo(0, 6);
    expect(splitPls[0].durationSec).toBeCloseTo(0.2, 6);
    expect(splitPls[0].gainEnvelope?.[0]).toEqual({ relSec: 0, gainDb: 0, curve: 0 });
    expect(splitPls[1].startSec).toBeCloseTo(0.5, 6);
    expect(splitPls[1].durationSec).toBeCloseTo(0.5, 6);
    expect(splitPls[1].envShiftSec).toBeCloseTo(0.5, 6);
    expect(splitPls[1].gainEnvelope).toEqual([
      { relSec: 0, gainDb: -12, curve: 0 },
      { relSec: 0.5, gainDb: -24, curve: 0 },
    ]);
    expect(splitPls[1].devices).toEqual([clipEq]);

    // 3. Verify live Track 0 syncAllTracks & syncOriginals emit placement.gain.set & placement.fx.add atomically
    const postedOps: Record<string, unknown>[] = [];
    const hostAny = dspHost as unknown as {
      ready: boolean;
      post: (msg: Record<string, unknown>) => void;
    };
    const prevReady = hostAny.ready;
    hostAny.ready = true;
    const postSpy = vi.spyOn(hostAny, 'post').mockImplementation((msg: Record<string, unknown>) => {
      if (msg.type === 'batch' && Array.isArray(msg.ops)) {
        for (const op of msg.ops as Record<string, unknown>[]) postedOps.push(op);
      } else {
        postedOps.push(msg);
      }
    });
    const uploadSpy = vi.spyOn(dspHost, 'uploadClip').mockImplementation((clipKey: string, buf: AudioBuffer) => {
      dspHost.uploadedClipMeta.set(clipKey, {
        clipId: 101,
        sampleRate: buf.sampleRate,
        frames: buf.length,
        durationSec: buf.duration,
      });
    });

    try {
      const masterTrack: DAWTrack = {
        ...useDawStore.getState().tracks[0],
        id: 'master',
        name: 'Master',
        muted: false,
        mixer: { volume: 1, pan: 0, muted: false, solo: false },
        clips: [
          {
            id: 'c-mst-env',
            name: 'Master Clip',
            url: 'https://example.test/mst-env.wav',
            buffer: masterBuf,
            startTime: 0,
            offset: 0,
            duration: durSec,
            gainEnvelope: gainEnv,
            devices: [clipEq],
          },
        ],
      };
      useDawStore.setState({
        duration: durSec,
        tracks: [masterTrack],
        originals: [{ start: 0.2, end: 0.5 }],
      });

      dawEngine.syncAllTracks([masterTrack], 120);
      const gainOps = postedOps.filter((op) => op.type === 'placement.gain.set' && op.trackId === 0);
      const fxAddOps = postedOps.filter((op) => op.type === 'placement.fx.add' && op.trackId === 0);
      const fxParamOps = postedOps.filter((op) => op.type === 'placement.fx.param' && op.trackId === 0);
      expect(gainOps.length).toBeGreaterThanOrEqual(2);
      expect(fxAddOps.length).toBeGreaterThanOrEqual(2);
      expect(fxParamOps.length).toBeGreaterThan(0);

      // Verify segment 0 (idx 0) and segment 1 (idx 1) got exact split-shifted envelopes
      const lastGainSeg0 = [...gainOps].reverse().find((op) => op.placementIdx === 0) as {
        points?: Array<{ relSec: number; gainDb: number }>;
      };
      const lastGainSeg1 = [...gainOps].reverse().find((op) => op.placementIdx === 1) as {
        points?: Array<{ relSec: number; gainDb: number }>;
      };
      expect(lastGainSeg0?.points?.[0]?.gainDb).toBeCloseTo(0, 4);
      expect(lastGainSeg1?.points?.[0]?.relSec).toBeCloseTo(0, 6);
      expect(lastGainSeg1?.points?.[0]?.gainDb).toBeCloseTo(-12, 4);
      expect(lastGainSeg1?.points?.[1]?.relSec).toBeCloseTo(0.5, 6);
      expect(lastGainSeg1?.points?.[1]?.gainDb).toBeCloseTo(-24, 4);

      // Subsequent syncOriginals after forcing recompute MUST re-emit placement.gain.set & placement.fx.add
      const opsBeforeOriginals = postedOps.length;
      (dawEngine as unknown as { clips: { lastMasterSegmentsKey: string } }).clips.lastMasterSegmentsKey = '';
      dawEngine.syncOriginals();
      const origOps = postedOps.slice(opsBeforeOriginals);
      expect(origOps.filter((op) => op.type === 'placement.gain.set' && op.trackId === 0)).toHaveLength(2);
      expect(origOps.filter((op) => op.type === 'placement.fx.add' && op.trackId === 0)).toHaveLength(2);

      // 4. Verify real offline renderPcm applies the exact split-shifted gainEnvelope on Track 0 segment 1
      const nodeReq = createRequire(import.meta.url);
      const wasmBytes = fs.readFileSync(nodeReq.resolve('@rawchunks/dsp/engine.wasm'));
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.includes('engine.wasm')) {
          return new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      try {
        const stateSnapshot = {
          ...useDawStore.getState(),
          duration: durSec,
          tracks: [
            {
              ...masterTrack,
              clips: [
                {
                  ...masterTrack.clips[0],
                  devices: [],
                },
              ],
            },
          ],
          originals: [{ start: 0.2, end: 0.5 }],
        };
        const rendered = await dawEngine.renderPcm(['master'], durSec, 0, {
          stateOverride: stateSnapshot as never,
          sampleRate: sr,
          allowSilence: false,
          hydratedBuffers: new Map([['https://example.test/mst-env.wav', masterBuf]]),
        });
        // Segment 1 covers [0.5..1.0s] where linear ramp goes -12 dB (0.5s) -> -24 dB (1.0s).
        // Around t = 0.75s (midpoint of seg 1), true envelope is -18.0 dB vs raw 0.5 sine (-9.03 dBFS) -> ~ -27.03 dBFS!
        // (Without the split shift, unshifted pt.relSec would evaluate -6 dB at local t=0.25s -> -15.03 dBFS = 12 dB wrong!)
        const leftCh = rendered.channels[0];
        const s0 = Math.floor(0.7 * sr);
        const s1 = Math.floor(0.8 * sr);
        let sumSq = 0;
        for (let i = s0; i < s1; i++) {
          sumSq += leftCh[i] * leftCh[i];
        }
        const rmsDb = 20 * Math.log10(Math.sqrt(sumSq / (s1 - s0)) + 1e-12);
        // Raw 0.5-amp sine RMS = -9.031 dBFS; RMS over linear-in-dB ramp [-16.8..-19.2 dB] on [0.7..0.8s] = -26.976 dBFS
        expect(rmsDb).toBeCloseTo(-26.976, 1);

        // Compare split segment 1 [0.55..0.95s] directly against unsplit render over the exact same window (0.000 dB parity!)
        const unsplitRendered = await dawEngine.renderPcm(['master'], durSec, 0, {
          stateOverride: { ...stateSnapshot, originals: [] } as never,
          sampleRate: sr,
          allowSilence: false,
          hydratedBuffers: new Map([['https://example.test/mst-env.wav', masterBuf]]),
        });
        const unsplitLeft = unsplitRendered.channels[0];
        let maxDiff = 0;
        for (let i = Math.floor(0.55 * sr); i < Math.floor(0.95 * sr); i++) {
          const d = Math.abs(leftCh[i] - unsplitLeft[i]);
          if (d > maxDiff) maxDiff = d;
        }
        expect(maxDiff).toBeLessThan(1e-5);

        // Also verify carved-out originals region [0.25..0.45s] is silent
        let gapSq = 0;
        for (let i = Math.floor(0.25 * sr); i < Math.floor(0.45 * sr); i++) {
          gapSq += leftCh[i] * leftCh[i];
        }
        expect(Math.sqrt(gapSq)).toBeLessThan(1e-5);
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      hostAny.ready = prevReady;
      postSpy.mockRestore();
      uploadSpy.mockRestore();
    }
  });
});

describe('Regression #16: Layer 2 (@rawchunks/dsp@0.4.1 Host, WCLAP, Match, Strudel & AudioDeck)', () => {
  afterEach(() => {
    useDawStore.getState().resetDaw();
    vi.restoreAllMocks();
  });

  it('buildStockDeviceParamMaps emits strictly canonical comp/saturator keys without alias keys', () => {
    const sample: MatchChainParams = {
      eqBands: Array.from({ length: 8 }, (_, idx) => ({
        enabled: true,
        type: 'bell' as const,
        freq: 80 * Math.pow(2, idx),
        gainDb: idx % 2 === 0 ? 1.5 : -1.0,
        q: 1.2,
      })),
      comp: {
        thresholdDb: -16.5,
        ratio: 3.5,
        attackMs: 12,
        releaseMs: 140,
        kneeDb: 5,
        makeupDb: 2,
        mix: 0.85,
      },
      saturator: {
        mode: 'tape',
        drive: 0.4,
        mix: 0.65,
        tone: 0.55,
      },
      limiter: {
        ceilingDb: -0.5,
        gainDb: 2.5,
        liftDb: 1.0,
        releaseMs: 80,
        clipKnee: 0.25,
      },
      stereoWidth: 1.05,
    };

    const maps = buildStockDeviceParamMaps(sample);
    expect(maps.comp.threshold).toBe(-16.5);
    expect(maps.comp.knee).toBe(5);
    expect('thresholdDb' in maps.comp).toBe(false);
    expect('kneeDb' in maps.comp).toBe(false);

    expect(maps.saturator.wet).toBe(0.65);
    expect('mix' in maps.saturator).toBe(false);
  });

  it('migrates retired Tape (param 3 -> flutter, widened bias), Fold (widened bias), Transient (15: 1-Band), and frozen.devices', () => {
    const tapeDev: Device = {
      id: 'dev-tape',
      kind: 'wclap',
      pluginId: 'space.rawchunks.tape',
      name: 'Tape',
      enabled: true,
      bypassed: false,
      params: { '0': 0.5, '1': -0.85, '2': 9600, '3': 0.72, '4': 0.9, '5': -2, headBump: 0.33 },
    };
    const migTape = migrateRetiredDevice(tapeDev);
    expect(migTape.kind).toBe('saturator');
    expect(migTape.params.flutter).toBeCloseTo(0.72, 4);
    expect(migTape.params.bump).toBeCloseTo(0.33, 4);
    expect(migTape.params.bias).toBeCloseTo(-0.85, 4);

    const foldDev: Device = {
      id: 'dev-fold',
      kind: 'wclap',
      pluginId: 'space.rawchunks.fold',
      name: 'Fold',
      enabled: true,
      bypassed: false,
      params: { '0': 3.5, '1': 0.9, '2': 0.2, '3': 3, '4': 0.8, '5': 0 },
    };
    const migFold = migrateRetiredDevice(foldDev);
    expect(migFold.kind).toBe('saturator');
    expect(migFold.params.bias).toBeCloseTo(0.9, 4);

    const transDev: Device = {
      id: 'dev-trans',
      kind: 'wclap',
      pluginId: 'space.rawchunks.transient',
      name: 'Transient',
      enabled: true,
      bypassed: false,
      params: { '0': 0.4, '1': -0.2, '2': -1, '5': 0.85 },
    };
    const migTrans = migrateRetiredDevice(transDev);
    expect(migTrans.pluginId).toBe('space.rawchunks.mtrans');
    expect(migTrans.params['15']).toBe(1);

    const frozenTrack: DAWTrack = {
      id: 'trk-frz',
      name: 'Frozen',
      type: 'stem',
      color: '#4ef5b8',
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fx: { reverb: 0, delay: 0, eqLow: 0, eqMid: 0, eqHigh: 0, filter: 1 },
      clips: [],
      devices: [],
      frozen: {
        opfsKey: 'frz:1',
        clips: [],
        devices: [transDev],
      },
    };
    const trackRes = migrateRetiredTrackDevices([frozenTrack]);
    expect(trackRes.changed).toBe(true);
    expect(trackRes.tracks[0].frozen?.opfsKey).toBe('frz:1');
    expect(trackRes.tracks[0].frozen?.devices[0].pluginId).toBe('space.rawchunks.mtrans');
    expect(trackRes.tracks[0].frozen?.devices[0].params['15']).toBe(1);
  });

  it('WclapHost.destroy calls dspHost.detachExternalPlugin unless skipHostRemove is set', () => {
    const detachSpy = vi.spyOn(dspHost, 'detachExternalPlugin').mockImplementation(() => {});
    const instancesMap = (wclapHost as unknown as { instances: Map<string, unknown> }).instances;
    instancesMap.set('slot-detach-a', {
      instanceId: 'slot-detach-a',
      trackId: 'trk-a',
      slotId: 'slot-detach-a',
      manifest: { id: 'space.rawchunks.sculptor', params: [] },
      params: new Map(),
      latencySamples: 512,
      tailSamples: 0,
      sidechain: false,
      capabilities: {},
      notePorts: {},
      ready: true,
    });
    instancesMap.set('slot-detach-b', {
      instanceId: 'slot-detach-b',
      trackId: 'trk-b',
      slotId: 'slot-detach-b',
      manifest: { id: 'space.rawchunks.denoise', params: [] },
      params: new Map(),
      latencySamples: 960,
      tailSamples: 0,
      sidechain: false,
      capabilities: {},
      notePorts: {},
      ready: true,
    });

    wclapHost.destroy('slot-detach-a');
    expect(detachSpy).toHaveBeenCalledTimes(1);
    expect(detachSpy).toHaveBeenCalledWith('trk-a', 'slot-detach-a');

    detachSpy.mockClear();
    wclapHost.destroyAll({ skipHostRemove: true });
    expect(detachSpy).not.toHaveBeenCalled();
    expect(instancesMap.has('slot-detach-b')).toBe(false);
  });

  it('DspHost.setLowLatencyMonitor rehydrates graph, setRecordArm preserves lowLatencyHint, audioLogger arms opt-in, wclap.state.loaded updates latency listeners, and loadReverbIr resamples', async () => {
    const host = new DspHost();
    const hostAny = host as unknown as Record<string, unknown>;
    const posted: Array<Record<string, unknown>> = [];
    hostAny.ready = true;
    hostAny.audioCtx = {
      state: 'running',
      sampleRate: 48000,
      close: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      suspend: vi.fn().mockResolvedValue(undefined),
    };
    const postSpy = vi.spyOn(hostAny as { post: (m: Record<string, unknown>) => void }, 'post').mockImplementation((msg) => {
      posted.push(msg);
    });
    let loggerRunning = false;
    const stateSpy = vi.spyOn(audioLogger, 'getState').mockImplementation(() => ({
      active: loggerRunning,
      sampleRate: 48000,
      bufferedSeconds: 0,
      maxSeconds: 60,
      level: 0,
      clipping: false,
      deviceLabel: null,
    }));
    const startSpy = vi.spyOn(audioLogger, 'start').mockImplementation(() => {
      loggerRunning = true;
    });
    const stopSpy = vi.spyOn(audioLogger, 'stop').mockImplementation(() => {
      loggerRunning = false;
    });

    // 1. setRecordArm must NOT mutate lowLatencyHint, and must start/stop audioLogger cleanly
    expect(host.isLowLatencyMonitor()).toBe(false);
    host.setRecordArm('trk-arm', true);
    expect(host.isLowLatencyMonitor()).toBe(false);
    expect(startSpy).toHaveBeenCalledWith(48000);
    host.setRecordArm('trk-arm', false);
    expect(stopSpy).toHaveBeenCalled();

    // Retrospective capture opt-in arm/disarm
    startSpy.mockClear();
    stopSpy.mockClear();
    host.setRetrospectiveCaptureArmed(true);
    expect(host.isRetrospectiveCaptureArmed()).toBe(true);
    expect(startSpy).toHaveBeenCalledWith(48000);
    host.setRetrospectiveCaptureArmed(false);
    expect(host.isRetrospectiveCaptureArmed()).toBe(false);
    expect(stopSpy).toHaveBeenCalled();

    // 2. wclap.state.loaded updates slot latency, tail, pdcSamples, and notifies subscribeSlotLatency
    const latencyListener = vi.fn();
    const unsubLat = host.subscribeSlotLatency(latencyListener);
    const pendingStateLoadResolvers = hostAny.pendingStateLoadResolvers as Map<
      string,
      { resolve: (p: Record<string, number> | null) => void; trackId: string; deviceId: string }
    >;
    const resolveLoad = vi.fn();
    pendingStateLoadResolvers.set('req-77', {
      resolve: resolveLoad,
      trackId: 'trk-w',
      deviceId: 'dev-sculptor',
    });
    (hostAny as { handleWorkletMessage: (m: Record<string, unknown>) => void }).handleWorkletMessage({
      type: 'wclap.state.loaded',
      reqId: 'req-77',
      params: { '6': 1 },
      latencySamples: 64,
      tailSamples: 256,
      pdcSamples: 64,
    });
    expect(resolveLoad).toHaveBeenCalledWith({ '6': 1 });
    expect(host.getSlotLatencySamples('trk-w', 'dev-sculptor')).toBe(64);
    expect(host.getSlotTailSamples('trk-w', 'dev-sculptor')).toBe(256);
    expect(host.getTelemetry().pdcSamples).toBe(64);
    expect(latencyListener).toHaveBeenCalledTimes(1);
    unsubLat();

    // 3. loadReverbIr resamples 44.1 kHz IR to 48 kHz target rate
    posted.length = 0;
    const ir441 = new Float32Array(441);
    for (let i = 0; i < ir441.length; i++) ir441[i] = Math.exp(-i / 100);
    host.loadReverbIr('trk-rev', 'dev-rev', {
      sampleRate: 44100,
      length: 441,
      duration: 441 / 44100,
      numberOfChannels: 1,
      getChannelData: () => ir441,
    } as unknown as AudioBuffer);
    const irMsg = posted.find((m) => m.type === 'reverb.loadIr') as
      | { channels?: number; samples?: Float32Array }
      | undefined;
    expect(irMsg).toBeDefined();
    expect(irMsg!.channels).toBe(1);
    expect(irMsg!.samples!.length).toBe(480);

    // 4. setLowLatencyMonitor runs beforeRebuild, clears mirrors, rebuilds via init(), and runs afterRebuild
    host.uploadedClipMeta.set('trk-w:c1', { clipId: 1, sampleRate: 48000, frames: 100, durationSec: 0.01 });
    const order: string[] = [];
    const unreg = host.registerRebuildHooks({
      beforeRebuild: () => {
        order.push('before');
      },
      afterRebuild: async () => {
        order.push('after');
      },
    });
    const initSpy = vi.spyOn(host, 'init').mockImplementation(async () => {
      order.push('init');
      hostAny.ready = true;
    });
    await host.setLowLatencyMonitor(true);
    expect(order).toEqual(['before', 'init', 'after']);
    expect(host.uploadedClipMeta.size).toBe(0);
    expect(host.getSlotLatencySamples('trk-w', 'dev-sculptor')).toBeUndefined();
    unreg();
    initSpy.mockRestore();
    postSpy.mockRestore();
    stateSpy.mockRestore();
    startSpy.mockRestore();
    stopSpy.mockRestore();
  });

  it('Strudel supports chained s().lpf().fast().note(), top-level |, [bd|sd]*4 alternation, multi-line setModifier, and .speed(-1) reverse across synths.ts', async () => {
    // 1. Chained s().lpf().fast().note() preserves all target modifiers
    const chained = parseStrudelPattern('s("sawtooth").lpf(1200).fast(2).note("c3 e3 g3")');
    expect(chained.effectiveBarRate).toBe(2);
    expect(chained.events).toHaveLength(3);
    expect(chained.events.every((e) => e.synthSound === 'sawtooth' && e.lpf === 1200)).toBe(true);
    expect(chained.events.map((e) => e.value)).toEqual(['C3', 'E3', 'G3']);

    // 2. Outer-wins precedence across chained modifiers
    const outerWins = parseStrudelPattern('s("sine").lpf(900).speed(0.5).note("c3").s("rhodes").lpf(2200).speed(-1)');
    expect(outerWins.events[0].synthSound).toBe('rhodes');
    expect(outerWins.events[0].lpf).toBe(2200);
    expect(outerWins.events[0].speed).toBe(-1);

    // 3. Top-level `|` before whitespace AND deterministic per-hit alternation for `[bd|sd]*4`
    const topChoice = parseStrudelPattern('s("bd sd | cp hh")');
    expect(topChoice.cycleCount).toBe(2);
    expect(topChoice.cycles[0].map((e) => e.value)).toEqual(['bd', 'sd']);
    expect(topChoice.cycles[1].map((e) => e.value)).toEqual(['cp', 'hh']);

    const fastChoice = parseStrudelPattern('s("[bd|sd]*4")');
    expect(fastChoice.cycles[0].map((e) => e.value)).toEqual(['bd', 'sd', 'bd', 'sd']);
    expect(fastChoice.cycles[1].map((e) => e.value)).toEqual(['sd', 'bd', 'sd', 'bd']);

    // 4. Multi-line setModifier handles trailing comments and multi-expression programs cleanly
    expect(setModifier('s("bd*4") // main kick', 'lpf', 1200)).toBe('s("bd*4").lpf(1200) // main kick');
    const multiMod = setModifier('s("bd*4")\nnote("c3 e3")', 'speed', -1);
    expect(multiMod).toContain('stack(');
    expect(multiMod).toContain(').speed(-1)');
    const multiParsed = parseStrudelPattern(multiMod);
    expect(multiParsed.events.length).toBe(6);
    expect(multiParsed.events.every((e) => e.reversed === true && e.speed === -1)).toBe(true);

    // 5. buildStrudelEvents keeps onset order for .speed(<0) (reversed audio), reverses order for .rev(), and combines both for .rev().speed(<0)
    const speedNegBuilt = buildStrudelEvents('note("c3 e3 g3").speed(-2)', 120, 2);
    expect(speedNegBuilt.synthNotes.length).toBeGreaterThanOrEqual(3);
    // Original onset order C3 -> E3 -> G3, shifted +12 st by Math.abs(-2), with native reversed flag
    expect(speedNegBuilt.synthNotes.slice(0, 3).map((n) => n.midi)).toEqual([60, 64, 67]);
    expect(speedNegBuilt.synthNotes.slice(0, 3).every((n) => n.reversed === true)).toBe(true);

    const revOnlyBuilt = buildStrudelEvents('note("c3 e3 g3").rev()', 120, 2);
    expect(revOnlyBuilt.synthNotes.slice(0, 3).map((n) => n.midi)).toEqual([55, 52, 48]);
    expect(revOnlyBuilt.synthNotes.slice(0, 3).every((n) => !n.reversed)).toBe(true);

    const revAndSpeedBuilt = buildStrudelEvents('note("c3 e3 g3").rev().speed(-2)', 120, 2);
    expect(revAndSpeedBuilt.synthNotes.slice(0, 3).map((n) => n.midi)).toEqual([67, 64, 60]);
    expect(revAndSpeedBuilt.synthNotes.slice(0, 3).every((n) => n.reversed === true)).toBe(true);

    const revDrums = buildStrudelEvents('s("bd sd").speed(-2)', 120, 2);
    expect(revDrums.drumHits.slice(0, 2).map((h) => h.voice)).toEqual(['bd', 'sd']);
    expect(revDrums.drumHits[0].tuneSemi).toBeCloseTo(12, 3);
    expect(revDrums.drumHits[0].reversed).toBe(true);
    expect(revDrums.drumHits[0].durationSec).toBeGreaterThan(0);

    // 6. triggerSampler({ reversed: true }) uploads forward PCM once (zero JS RAM doubling) and sets native zone.reversed
    const rampL = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
    const rampBuf = {
      sampleRate: 8000,
      length: 8,
      duration: 8 / 8000,
      numberOfChannels: 2,
      getChannelData: () => rampL,
    } as unknown as AudioBuffer;
    let uploadedBuf: AudioBuffer | null = null;
    let uploadedKey = '';
    let capturedZone: { startSample?: number; endSample?: number; reversed?: boolean } | null = null;
    const engineAny = dawEngine as unknown as {
      context: { resumeAudioContext: () => Promise<void> };
    };
    const initSpy = vi.spyOn(dawEngine, 'init').mockResolvedValue(undefined);
    const resumeCtxSpy = vi.spyOn(engineAny.context, 'resumeAudioContext').mockResolvedValue(undefined);
    const uploadSpy = vi
      .spyOn(dawEngine.host, 'uploadClip')
      .mockImplementation((key: string, _url: string, buf: AudioBuffer) => {
        uploadedKey = key;
        uploadedBuf = buf;
        return { clipId: 55, sampleRate: buf.sampleRate, frames: buf.length, durationSec: buf.duration };
      });
    const clearZonesSpy = vi.spyOn(dawEngine.host, 'clearSamplerZones').mockImplementation(() => {});
    const zoneSpy = vi.spyOn(dawEngine.host, 'setSamplerZone').mockImplementation((_tid, _idx, zone) => {
      capturedZone = zone;
    });
    const trigSpy = vi.spyOn(dawEngine.host, 'triggerSamplerNote').mockImplementation(() => {});

    await dawEngine.triggerSampler(rampBuf, {
      clipKey: 'test-ramp',
      reversed: true,
      startSec: 0.000125,
      endSec: 0.00075,
    });
    expect(uploadedKey).toBe('test-ramp');
    expect(uploadedBuf).toBe(rampBuf);
    expect(clearZonesSpy).toHaveBeenCalledTimes(1);
    expect(capturedZone).not.toBeNull();
    expect(capturedZone!.startSample).toBe(1);
    expect(capturedZone!.endSample).toBe(6);
    expect(capturedZone!.reversed).toBe(true);
    initSpy.mockRestore();
    resumeCtxSpy.mockRestore();
    uploadSpy.mockRestore();
    clearZonesSpy.mockRestore();
    zoneSpy.mockRestore();
    trigSpy.mockRestore();
  });

  it('AudioDeck.reset clears src on both deckA and deckB plus pendingSeek and fadeOutDeck', () => {
    const deck = new AudioDeck();
    const deckAny = deck as unknown as {
      deckA: HTMLAudioElement;
      deckB: HTMLAudioElement;
      pendingSeek: number | null;
      fadeOutDeck: HTMLAudioElement | null;
    };
    const loadSpyA = vi.spyOn(deckAny.deckA, 'load').mockImplementation(() => {});
    const loadSpyB = vi.spyOn(deckAny.deckB, 'load').mockImplementation(() => {});
    vi.spyOn(deckAny.deckA, 'pause').mockImplementation(() => {});
    vi.spyOn(deckAny.deckB, 'pause').mockImplementation(() => {});

    deckAny.deckA.src = 'https://example.test/song-a.mp3';
    deckAny.deckB.src = 'https://example.test/song-b.mp3';
    deckAny.pendingSeek = 12.5;
    deckAny.fadeOutDeck = deckAny.deckB;
    expect(deck.hasSource()).toBe(true);

    deck.reset();
    expect(deck.hasSource()).toBe(false);
    expect(deckAny.deckA.getAttribute('src')).toBeNull();
    expect(deckAny.deckB.getAttribute('src')).toBeNull();
    expect(deckAny.pendingSeek).toBeNull();
    expect(deckAny.fadeOutDeck).toBeNull();
    expect(loadSpyA).toHaveBeenCalled();
    expect(loadSpyB).toHaveBeenCalled();
  });

  it('Smart-Touch on 65px waveform lane: immediate horizontal drag creates region, 150ms hold sculpts/warps, existing anchor drag warps without selecting', () => {
    vi.useFakeTimers();
    const applySpy = vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'seek').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});

    useDawStore.getState().initProject('song-smart', 'Smart Touch Song', 100, 'https://example.test/smart.wav');
    useDawStore.setState({ bpm: 120, timeSignature: [4, 4], snapToGrid: false });
    const masterTrack = useDawStore.getState().tracks[0];
    const masterClip = masterTrack.clips[0];

    // Seed high-amplitude waveform pyramid (peakMag = 0.85 -> upperPeakY ~ 7px, lowerPeakY ~ 58px on 65px lane)
    const bins = 256;
    const mins = new Float32Array(bins).fill(-0.85);
    const maxs = new Float32Array(bins).fill(0.85);
    const rms = new Float32Array(bins).fill(0.55);
    buildWavePyramidFromPeaks(clipCacheKey('master', masterClip, false, 0), mins, maxs, rms, 100);

    const view = render(
      <StageWave
        songId="song-smart"
        track={useDawStore.getState().tracks[0]}
        trackId="master"
        totalDuration={100}
        viewStart={0}
        viewEnd={100}
        color="#4ef5b8"
        stageTool="select"
      />,
    );
    const canvas = view.container.querySelector('canvas.c1-stage-wave-canvas') as HTMLCanvasElement;
    mockCanvasBox(canvas, 400, 65);

    // 1. Immediate horizontal drag right over the upper peak (y=15 on 65px lane) MUST create a region selection (NOT sculpt!)
    act(() => {
      fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: 80, clientY: 15, pointerType: 'mouse' });
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 160, clientY: 18, pointerType: 'mouse' });
      fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 160, clientY: 18, pointerType: 'mouse' });
    });
    expect(useDawStore.getState().selection).toEqual({ start: 20, end: 40 });
    expect(useDawStore.getState().tracks[0].sculpt?.anchors ?? []).toHaveLength(0);

    // Clear selection, then 2. Click & HOLD >= 150ms + horizontal drag MUST lock into wave-sculpt/warp (NOT select!)
    useDawStore.getState().setSelection(null);
    act(() => {
      fireEvent.pointerDown(canvas, { pointerId: 2, button: 0, clientX: 200, clientY: 15, pointerType: 'mouse' });
      vi.advanceTimersByTime(170);
      fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 240, clientY: 15, pointerType: 'mouse' });
      fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 240, clientY: 15, pointerType: 'mouse' });
    });
    expect(useDawStore.getState().selection).toBeNull();
    const afterHoldAnchors = useDawStore.getState().tracks[0].sculpt?.anchors ?? [];
    expect(afterHoldAnchors).toHaveLength(1);
    expect(Math.abs(afterHoldAnchors[0].timeShift)).toBeGreaterThan(0.01);

    // Re-render with updated track so placed anchor is in props
    view.rerender(
      <StageWave
        songId="song-smart"
        track={useDawStore.getState().tracks[0]}
        trackId="master"
        totalDuration={100}
        viewStart={0}
        viewEnd={100}
        color="#4ef5b8"
        stageTool="select"
      />,
    );
    mockCanvasBox(canvas, 400, 65);

    // 3. Direct click on the ALREADY-PLACED anchor dot + horizontal drag MUST warp it directly (zero region selected)
    const placed = useDawStore.getState().tracks[0].sculpt!.anchors![0];
    const ax = placed.position * 400;
    const ay = Math.max(5, Math.min(60, 32.5 - Math.min(0.44, Math.max(0.12, 0.24 + (placed.gainDb / 36) * 0.2)) * 65));
    const prevShift = placed.timeShift;
    act(() => {
      fireEvent.pointerDown(canvas, { pointerId: 3, button: 0, clientX: ax, clientY: ay, pointerType: 'mouse' });
      fireEvent.pointerMove(canvas, { pointerId: 3, clientX: ax - 24, clientY: ay, pointerType: 'mouse' });
      fireEvent.pointerUp(canvas, { pointerId: 3, clientX: ax - 24, clientY: ay, pointerType: 'mouse' });
    });
    expect(useDawStore.getState().selection).toBeNull();
    expect(useDawStore.getState().tracks[0].sculpt!.anchors![0].timeShift).not.toBeCloseTo(prevShift, 2);

    applySpy.mockRestore();
    view.unmount();
    vi.useRealTimers();
    useDawStore.getState().resetDaw();
  });

  it('Atomic Cmd+Z / Ctrl+Z undo reverts multi-frame wave-sculpt & warp-pin drags in 1 step across Master & Stem (both local Zustand and Loro)', () => {
    const applySpy = vi.spyOn(dawEngine, 'applyTrackSculpt').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAllTracks').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setTempoMap').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMeterMap').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncVcaGroups').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncAuxBuses').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMetronome').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setDimSolo').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncGraph').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncOriginals').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'clearAutomation').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncGlobalMods').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setAbCompare').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'setMonitorState').mockImplementation(() => {});

    useDawStore.getState().initProject('song-undo-sculpt', 'Undo Sculpt', 60, 'https://example.test/m.wav');
    const stemTrack: DAWTrack = {
      ...structuredClone(useDawStore.getState().tracks[0]),
      id: 'stem-vocals',
      name: 'VOCALS',
      type: 'stem',
      clips: [
        {
          id: 'clip-vocals',
          name: 'VOCALS',
          url: 'https://example.test/voc.wav',
          startTime: 0,
          offset: 0,
          duration: 60,
        },
      ],
    };
    useDawStore.setState((s) => ({ tracks: [...s.tracks, stemTrack], past: [], future: [] }));
    dawDoc.reset();
    syncStoreToLoro('sync:init', false);

    // 1. Multi-frame stem sculpt gesture (simulating a >400ms drag with passive-history attempts mid-drag)
    beginHistoryGesture();
    useDawStore.getState().pushHistory();
    for (let step = 1; step <= 8; step++) {
      const prev = useDawStore.getState();
      useDawStore.getState().updateTrackSculpt('stem-vocals', {
        mode: 'granular',
        anchors: [
          {
            id: 'pk-stem-1',
            position: 0.4,
            radius: 0.05,
            gainDb: step * 1.5,
            timeShift: step * 0.04,
            bend: step * 0.05,
            smash: 0,
            smooth: 0,
            sharpen: 0.3,
            polarity: 'upper',
          },
        ],
      });
      // Passive history MUST be suppressed while gesture is active
      useDawStore.getState().recordPassiveHistory(prev);
    }
    endHistoryGesture('local:sculpt');

    expect(useDawStore.getState().past).toHaveLength(1);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals')?.sculpt?.anchors).toHaveLength(1);

    // 1 single local undo MUST clear stem sculpt AND invoke dawEngine.applyTrackSculpt('stem-vocals')
    applySpy.mockClear();
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals')?.sculpt?.anchors ?? []).toHaveLength(0);
    expect(applySpy).toHaveBeenCalledWith('stem-vocals');

    // 2. Multi-frame warp-pin gesture (10 upsertClipWarpMarker calls) collapses into 1 single undo step
    useDawStore.getState().clearHistory();
    beginHistoryGesture();
    for (let i = 1; i <= 10; i++) {
      useDawStore.getState().upsertClipWarpMarker('master', 'clip-master', {
        id: 'wp-1',
        sourceSec: 10,
        timelineSec: 10 + i * 0.15,
      });
    }
    endHistoryGesture('local:warp');
    expect(useDawStore.getState().past).toHaveLength(1);
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().tracks[0].clips[0].warpMarkers ?? []).toHaveLength(0);

    // 3. Connected Loro collaborative room mode: 1 single undo reverts sculpt back to flat AND calls applyTrackSculpt
    useDawStore.getState().clearHistory();
    dawDoc.reset();
    syncStoreToLoro('sync:init', false);
    const statusSpy = vi.spyOn(roomSync, 'getStatus').mockReturnValue('connected');
    const roleSpy = vi.spyOn(roomSync, 'getRole').mockReturnValue('editor');

    beginHistoryGesture();
    useDawStore.getState().pushHistory();
    useDawStore.getState().updateTrackSculpt('stem-vocals', {
      mode: 'granular',
      anchors: [
        {
          id: 'pk-loro-1',
          position: 0.5,
          radius: 0.04,
          gainDb: 9,
          timeShift: 0.2,
          bend: 0.15,
          smash: 0,
          smooth: 0,
          sharpen: 0.4,
          polarity: 'upper',
        },
      ],
    });
    endHistoryGesture('local:sculpt');

    expect(dawDoc.canUndo()).toBe(true);
    applySpy.mockClear();
    expect(useDawStore.getState().undo()).toBe(true);
    const undoneStem = useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals');
    expect(undoneStem?.sculpt?.anchors ?? []).toHaveLength(0);
    expect(undoneStem?.clips[0].sculpt?.anchors ?? []).toHaveLength(0);
    expect(applySpy).toHaveBeenCalledWith('stem-vocals');

    // Redo restores it cleanly in 1 step
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'stem-vocals')?.sculpt?.anchors).toHaveLength(1);

    statusSpy.mockRestore();
    roleSpy.mockRestore();
    applySpy.mockRestore();
    useDawStore.getState().resetDaw();
  });
});
