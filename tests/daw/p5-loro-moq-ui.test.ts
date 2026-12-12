// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createDawDoc,
  decodeLengthPrefixedMoqFrames,
  decodeMoqFrame,
  encodeLengthPrefixedMoqFrame,
  encodeMoqFrame,
  MOQ_FLAG_RELIABLE,
  MOQ_FRAME_CONTROL,
  MOQ_FRAME_LORO,
  MOQ_FRAME_OPUS,
  RoomSync,
} from '@/lib/daw/doc';
import { exportDawProjectBytes } from '@/lib/daw/interchange';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  bindLoroStoreSync,
  dawDoc,
  hydrateStoreFromLoro,
  roomSync,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import {
  createDefaultAuxReturns,
  createDefaultBus,
  createDefaultSpatial,
  DEFAULT_FX,
  type DAWTrack,
} from '@/lib/daw/types';
import { editingClient, roomsClient } from '@/lib/daw/client';
import * as editorJobs from '@/components/daw/editor/jobs';
import { Branch } from '@/components/daw/editor/branch';
import { Export } from '@/components/daw/editor/export';
import { createInMemoryMoqRelay, stubChromeUserAgent } from './relay';

const FORBIDDEN_UI_JARGON = [
  /\bloro\b/i,
  /\bcrdt\b/i,
  /\bmoq\b/i,
  /\bwebtransport\b/i,
  /\bwasm\b/i,
  /\bc2pa\b/i,
  /\bddex\b/i,
  /\biamf\b/i,
  /\bopfs\b/i,
  /\bblake3\b/i,
];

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

function seedStoreTracks(tracks: DAWTrack[], bpm = 120): void {
  useDawStore.setState({
    songId: 'song-p5',
    songTitle: 'Midnight Velvet',
    bpm,
    duration: 48,
    timeSignature: [4, 4],
    tracks,
    selectedTrackId: tracks[0]?.id ?? 'master',
    auxReturns: createDefaultAuxReturns(),
    automationLanes: [],
    modRoutes: [],
    sectionEdits: [],
    commits: [],
    past: [],
    future: [],
  });
}

function assertNoInternalJargon(text: string): void {
  for (const rx of FORBIDDEN_UI_JARGON) {
    expect(text, `Forbidden jargon matched ${rx}`).not.toMatch(rx);
  }
}

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  public url: string;
  public binaryType = 'blob';
  public readyState = MockWebSocket.OPEN;
  public sent: Array<string | Uint8Array> = [];
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === MockWebSocket.OPEN) {
        this.onopen?.(new Event('open'));
      }
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data));
    } else {
      this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }

  emitText(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitBinary(bytes: Uint8Array): void {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: buf } as MessageEvent);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

beforeEach(() => {
  MockWebSocket.instances = [];
  roomSync.disconnect();
  dawDoc.reset();
});

afterEach(() => {
  cleanup();
  roomSync.disconnect();
  dawDoc.reset();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).WebTransport;
});

describe('Track 5-Loro-MoQ-UI: Real Loro CRDT v1.18.0 + Scoped UndoManager + Zero Echo', () => {
  it('deletes dead doc/merkle.ts cleanly with zero remaining exports', () => {
    const merklePath = path.resolve(import.meta.dirname, '../../src/lib/daw/doc/merkle.ts');
    expect(fs.existsSync(merklePath)).toBe(false);
  });

  it('converges two peers via real binary Loro deltas, isolates local UndoManager, and never echoes remote imports', () => {
    const peerA = createDawDoc('studio-alpha');
    const peerB = createDawDoc('studio-beta');

    const localUpdatesA: Uint8Array[] = [];
    const originsA: Array<'local' | 'import' | 'checkout'> = [];
    peerA.subscribeLocalUpdates((bytes) => localUpdatesA.push(bytes));
    peerA.subscribe((evt) => originsA.push(evt.by));

    // Peer A sets BPM and adds Master track
    peerA.setMap('project', 'bpm', 126);
    peerA.upsertTreeNode('master', 'tracks', 0, { name: 'Master', volume: 0.9 });
    expect(localUpdatesA.length).toBe(2);
    expect(originsA).toEqual(['local', 'local']);

    // Peer B concurrently adds Vocals track
    peerB.upsertTreeNode('vocals', 'tracks', 1, { name: 'Vocals', volume: 0.85 });

    // Exchange real binary Loro updates
    const deltaA = peerA.exportLoroUpdates();
    const deltaB = peerB.exportLoroUpdates();
    expect(deltaA.byteLength).toBeGreaterThan(0);
    expect(deltaB.byteLength).toBeGreaterThan(0);

    const localCountBeforeImport = localUpdatesA.length;
    peerA.importLoroBytes(deltaB);
    peerB.importLoroBytes(deltaA);

    // Zero-echo invariant: importing Peer B's bytes emitted `by: 'import'` and ZERO `subscribeLocalUpdates`!
    expect(localUpdatesA.length).toBe(localCountBeforeImport);
    expect(originsA[originsA.length - 1]).toBe('import');

    // Both peers converged identically
    expect(peerA.getMap('project', 'bpm')).toBe(126);
    expect(peerB.getMap('project', 'bpm')).toBe(126);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);
    expect(peerB.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);

    // Scoped local UndoManager: Peer A undoes its own track creation WITHOUT touching Peer B's 'vocals'!
    expect(peerA.canUndo()).toBe(true);
    expect(peerA.undo()).toBe(true);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['vocals']);

    // Redo restores Peer A's 'master' track cleanly
    expect(peerA.canRedo()).toBe(true);
    expect(peerA.redo()).toBe(true);
    expect(peerA.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);

    // Real binary snapshot export + re-import into fresh peer C
    const snap = peerA.exportLoroSnapshot();
    const peerC = createDawDoc('studio-gamma');
    peerC.importLoroBytes(snap);
    expect(peerC.getMap('project', 'bpm')).toBe(126);
    expect(peerC.getChildren('tracks').map((n) => n.id)).toEqual(['master', 'vocals']);

    peerA.dispose();
    peerB.dispose();
    peerC.dispose();
  });

  it('hydrates Zustand store & audio engine on remote Loro import without bouncing back into DawDoc', () => {
    seedStoreTracks([makeTrack('master', 'Master', { volume: 1 })], 120);
    const unsub = bindLoroStoreSync(dawDoc);
    const setBpmSpy = vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
    const hostBpmSpy = vi.spyOn(dspHost, 'setBpm').mockImplementation(() => {});
    const mixerSpy = vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});

    const outboundLocal: Uint8Array[] = [];
    const unsubLocal = dawDoc.subscribeLocalUpdates((b) => outboundLocal.push(b));

    // Remote peer edits BPM to 132 and adjusts master volume to 0.72
    const remotePeer = createDawDoc('remote-mix');
    remotePeer.syncFromProjectState({
      songId: 'song-p5',
      bpm: 132,
      tracks: [makeTrack('master', 'Master', { volume: 0.72 }), makeTrack('vocals', 'Vocals', { volume: 0.88 })],
    });
    const remoteBytes = remotePeer.exportLoroSnapshot();

    dawDoc.importLoroBytes(remoteBytes);

    // Store & DSP synced from remote import
    expect(useDawStore.getState().bpm).toBe(132);
    expect(useDawStore.getState().tracks.map((t) => t.id)).toEqual(['master', 'vocals']);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.72, 2);
    expect(setBpmSpy).toHaveBeenCalledWith(132);
    expect(hostBpmSpy).toHaveBeenCalledWith(132);
    expect(mixerSpy).toHaveBeenCalled();

    // ZERO outbound local updates fired during remote import!
    expect(outboundLocal.length).toBe(0);

    unsubLocal();
    unsub();
    remotePeer.dispose();
  });

  it('excludes room-join hydration (!recordUndo) from UndoManager while keeping subsequent local edits undoable', () => {
    seedStoreTracks([makeTrack('master', 'Master', { volume: 1 }), makeTrack('vocals', 'Vocals', { volume: 0.8 })], 120);

    const committedOrigins: Array<string | undefined> = [];
    const unsubDoc = dawDoc.subscribe((evt) => {
      if (evt.by === 'local') {
        committedOrigins.push(evt.origin);
      }
    });

    // 1. Room-join hydration with 'sync:join' (as called in pages/editor.tsx) is NEVER undoable
    expect(syncStoreToLoro('sync:join')).toBe(true);
    expect(dawDoc.getMap('project', 'bpm')).toBe(120);
    expect(dawDoc.canUndo()).toBe(false);
    expect(committedOrigins[committedOrigins.length - 1]).toBe('sync:join');

    // 2. Even if a caller passes a non-prefixed origin (e.g. 'local:join') with recordUndo=false,
    //    DawDoc.commitTx enforces 'sync:' prefix so !recordUndo ALWAYS excludes from UndoManager
    useDawStore.setState({ bpm: 124 });
    expect(syncStoreToLoro('local:join', false)).toBe(true);
    expect(dawDoc.getMap('project', 'bpm')).toBe(124);
    expect(dawDoc.canUndo()).toBe(false);
    expect(committedOrigins[committedOrigins.length - 1]).toBe('sync:local:join');

    // 3. 'hydrate:' prefix stays intact (no double-prefix) and remains non-undoable
    useDawStore.setState({ bpm: 126 });
    expect(syncStoreToLoro('hydrate:branch', false)).toBe(true);
    expect(dawDoc.canUndo()).toBe(false);
    expect(committedOrigins[committedOrigins.length - 1]).toBe('hydrate:branch');

    // 4. Direct DawDoc.setMap with recordUndo=false & unprefixed origin is also non-undoable
    dawDoc.setMap('project', 'bpm', 128, false, 'local:internal-hydrate');
    expect(dawDoc.getMap('project', 'bpm')).toBe(128);
    expect(dawDoc.canUndo()).toBe(false);
    expect(committedOrigins[committedOrigins.length - 1]).toBe('sync:local:internal-hydrate');

    // 5. Subsequent local edit with recordUndo=true IS undoable and reverts ONLY to the hydrated baseline
    useDawStore.setState({ bpm: 140 });
    expect(syncStoreToLoro('local:commit', true)).toBe(true);
    expect(dawDoc.getMap('project', 'bpm')).toBe(140);
    expect(dawDoc.canUndo()).toBe(true);
    expect(committedOrigins[committedOrigins.length - 1]).toBe('local:commit');

    expect(dawDoc.undo()).toBe(true);
    expect(dawDoc.getMap('project', 'bpm')).toBe(128);
    expect(dawDoc.canUndo()).toBe(false);

    // Redo restores the local edit cleanly
    expect(dawDoc.redo()).toBe(true);
    expect(dawDoc.getMap('project', 'bpm')).toBe(140);

    unsubDoc();
  });
});

describe('Track 5-Loro-MoQ-UI: MoQ-over-WebTransport & Binary WebSocket RoomSync', () => {
  it('encodes & decodes exact 12-byte BE MoQ binary frames and length-prefixed stream frames', () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const raw = encodeMoqFrame({
      kind: MOQ_FRAME_LORO,
      flags: MOQ_FLAG_RELIABLE,
      seq: 42,
      timestampMs: 123456,
      payload,
    });
    expect(raw.byteLength).toBe(12 + 5);
    const decoded = decodeMoqFrame(raw);
    expect(decoded).not.toBeNull();
    expect(decoded?.kind).toBe(MOQ_FRAME_LORO);
    expect(decoded?.flags).toBe(MOQ_FLAG_RELIABLE);
    expect(decoded?.seq).toBe(42);
    expect(decoded?.timestampMs).toBe(123456);
    expect(Array.from(decoded!.payload)).toEqual([10, 20, 30, 40, 50]);

    const f1 = encodeLengthPrefixedMoqFrame({
      kind: MOQ_FRAME_LORO,
      flags: MOQ_FLAG_RELIABLE,
      seq: 1,
      timestampMs: 10,
      payload: new Uint8Array([1, 2]),
    });
    const f2 = encodeLengthPrefixedMoqFrame({
      kind: MOQ_FRAME_CONTROL,
      flags: MOQ_FLAG_RELIABLE,
      seq: 2,
      timestampMs: 20,
      payload: new TextEncoder().encode('{"type":"pong"}'),
    });
    const merged = new Uint8Array(f1.byteLength + f2.byteLength);
    merged.set(f1, 0);
    merged.set(f2, f1.byteLength);

    // Split mid-frame to prove incremental reassembly
    const part1 = decodeLengthPrefixedMoqFrames(merged.subarray(0, 10));
    expect(part1.frames).toHaveLength(0);
    const part2 = decodeLengthPrefixedMoqFrames(merged.subarray(10), part1.remainder);
    expect(part2.frames).toHaveLength(2);
    expect(part2.frames[0].seq).toBe(1);
    expect(part2.frames[1].kind).toBe(MOQ_FRAME_CONTROL);
  });

  it('prefers WebTransport with low-latency congestionControl, streams MOQ_FRAME_LORO + MOQ_FRAME_OPUS, and enforces zero echo', async () => {
    const restoreUa = stubChromeUserAgent();
    const relay = createInMemoryMoqRelay();
    (globalThis as Record<string, unknown>).WebTransport = relay.WebTransport;

    const docA = createDawDoc('peer-wt-a');
    const docB = createDawDoc('peer-wt-b');
    const syncA = new RoomSync(docA);
    const syncB = new RoomSync(docB);

    try {
      const certHash = 'ab'.repeat(32);
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ticket: 'signed-ticket-123',
            wsUrl: 'wss://api.rawchunks.space/api/rooms/song-99/ws?ticket=signed-ticket-123',
            moqUrl: 'https://34.95.116.61:4443',
            moqCertHash: certHash,
            moqNamespace: 'session/song-99',
            songId: 'song-99',
            role: 'editor',
            expiresAt: Date.now() + 60_000,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const info = await syncA.connectRoom({
        songId: 'song-99',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/rooms/song-99/ticket',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(info.transport).toBe('webtransport');
      expect(info.moqCertHash).toBe(certHash);
      expect(syncA.getTransportMode()).toBe('webtransport');
      expect(syncA.getMoqVersion()).toBe('moq-lite-07');
      expect(relay.records).toHaveLength(1);
      expect(relay.records[0].url).toContain('https://34.95.116.61:4443/session/song-99');
      expect(relay.records[0].url).toContain('jwt=signed-ticket-123');
      expect(relay.records[0].options).toMatchObject({
        congestionControl: 'low-latency',
        serverCertificateHashes: [{ algorithm: 'sha-256', value: new Uint8Array(32).fill(0xab) }],
      });

      // Connect second peer over real @moq/net relay
      await syncB.connect('wss://api.rawchunks.space/api/rooms/song-99/ws', 'signed-ticket-456', 'editor', {
        songId: 'song-99',
        moqUrl: 'https://34.95.116.61:4443',
        moqCertHash: certHash,
        moqNamespace: 'session/song-99',
        preferWebTransport: true,
      });
      expect(syncB.getTransportMode()).toBe('webtransport');

      let localEchoesA = 0;
      let localEchoesB = 0;
      docA.subscribeLocalUpdates(() => {
        localEchoesA += 1;
      });
      docB.subscribeLocalUpdates(() => {
        localEchoesB += 1;
      });

      // Peer A local mutation pushes MOQ_FRAME_LORO over MoQ Lite track -> Peer B converges with ZERO echo
      docA.setMap('project', 'bpm', 138);
      await waitFor(() => expect(docB.getMap('project', 'bpm')).toBe(138));
      expect(localEchoesB).toBe(0);

      // Peer B local mutation pushes back to Peer A with ZERO echo
      const echoesABeforeRemote = localEchoesA;
      docB.setMap('project', 'bpm', 145);
      await waitFor(() => expect(docA.getMap('project', 'bpm')).toBe(145));
      expect(localEchoesA).toBe(echoesABeforeRemote);

      // Outbound Opus datagram from Peer A arrives on Peer B via MoQ Lite datagram track
      const receivedOpusB: Uint8Array[] = [];
      syncB.onOpusFrame((frame) => receivedOpusB.push(frame.payload));
      const opusOk = await syncA.sendOpusDatagram(new Uint8Array([0xaa, 0xbb, 0xcc]));
      expect(opusOk).toBe(true);
      await waitFor(() => expect(receivedOpusB).toHaveLength(1));
      expect(Array.from(receivedOpusB[0])).toEqual([0xaa, 0xbb, 0xcc]);

      // Incoming Opus datagram from Peer B fires onOpusFrame on Peer A
      const receivedOpusA: Uint8Array[] = [];
      syncA.onOpusFrame((frame) => receivedOpusA.push(frame.payload));
      const opusBOk = await syncB.sendOpusDatagram(new Uint8Array([9, 8, 7]));
      expect(opusBOk).toBe(true);
      await waitFor(() => expect(receivedOpusA).toHaveLength(1));
      expect(Array.from(receivedOpusA[0])).toEqual([9, 8, 7]);
    } finally {
      syncA.disconnect();
      syncB.disconnect();
      docA.dispose();
      docB.dispose();
      relay.dispose();
      restoreUa();
    }
  });

  it('falls back seamlessly to binary WebSocket when WebTransport fails, blocks viewer writes, and stops on revoked/kicked', async () => {
    const restoreUa = stubChromeUserAgent();
    const relay = createInMemoryMoqRelay({ failReady: true });
    (globalThis as Record<string, unknown>).WebTransport = relay.WebTransport;
    const origWs = globalThis.WebSocket;
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

    try {
      const docViewer = createDawDoc('viewer-1');
      const sync = new RoomSync(docViewer);
      const revokedSpy = vi.fn();
      sync.onRevoked(revokedSpy);

      await sync.connect('wss://api.rawchunks.space/api/rooms/s1/ws', 'tkt-viewer', 'viewer', {
        moqUrl: 'https://moq.rawchunks.space',
        moqNamespace: 'session/s1',
      });

      expect(sync.getTransportMode()).toBe('websocket');
      expect(MockWebSocket.instances).toHaveLength(1);
      const ws = MockWebSocket.instances[0];
      const sentBefore = ws.sent.length;

      // Viewer mutations MUST NEVER be transmitted outbound
      docViewer.setMap('project', 'bpm', 170);
      const opusBlocked = await sync.sendOpusDatagram(new Uint8Array([1, 2, 3]));
      expect(opusBlocked).toBe(false);
      expect(ws.sent.length).toBe(sentBefore);

      // Owner kick immediately revokes session and does NOT reconnect
      ws.emitText({ type: 'kicked', songId: 's1', reason: 'Membership revoked' });
      expect(revokedSpy).toHaveBeenCalledWith('Membership revoked');
      expect(sync.getStatus()).toBe('revoked');
      expect(sync.isConnected()).toBe(false);

      sync.disconnect();
      docViewer.dispose();
    } finally {
      (globalThis as Record<string, unknown>).WebSocket = origWs;
      relay.dispose();
      restoreUa();
    }
  });
});

describe('Track 5-Loro-MoQ-UI: Branch Audio Diff, Real Hydration & Universal Export + Provenance UI', () => {
  it('renders Phase-Null Audio Diff (A / B / Δ), cherry-pick merges selected hunks, hydrates branches, and has zero jargon', async () => {
    const masterTrack = makeTrack('master', 'Master', { volume: 1.0 });
    const vocalTrack = makeTrack('vocals', 'Vocals', { volume: 0.8 });
    seedStoreTracks([masterTrack, vocalTrack], 120);

    const incomingState = {
      branchId: 'mix-v2',
      songId: 'song-p5',
      bpm: 128,
      tracks: [
        makeTrack('master', 'Master', { volume: 1.0 }),
        makeTrack('vocals', 'Vocals', { volume: 0.95 }),
      ],
      automationLanes: [],
      auxReturns: createDefaultAuxReturns(),
    };

    // Prepare a real binary Loro snapshot for branch switching verification
    const altDoc = createDawDoc('branch-alt');
    altDoc.syncFromProjectState({
      songId: 'song-p5',
      bpm: 136,
      tracks: [makeTrack('master', 'Master', { volume: 0.66 })],
    });
    const altLoroB64 = altDoc.exportLoroSnapshotBase64();
    altDoc.dispose();

    vi.spyOn(editingClient, 'dagBranches').mockResolvedValue({
      branches: [
        { id: 'br-main', name: 'main', is_active: true },
        { id: 'br-alt', name: 'alt-chorus', is_active: false },
      ],
      activeBranch: { id: 'br-main', name: 'main' },
      snapshots: [],
    });
    const snapSpy = vi.spyOn(editingClient, 'dagSnapshot').mockResolvedValue({ snapshot: { id: 'snap-merged' } });
    vi.spyOn(editingClient, 'dagSwitchBranch').mockResolvedValue({
      branch: { id: 'br-alt', name: 'alt-chorus' },
      headSnapshot: { id: 'snap-alt', loro_snapshot_b64: altLoroB64 },
    });
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});

    const mockRenderBranch = vi.fn(async (state: { bpm?: number }) => {
      const sr = 8000;
      const frames = 800;
      const left = new Float32Array(frames);
      const amp = state.bpm === 128 ? 0.5 : 0.25;
      for (let i = 0; i < frames; i++) {
        left[i] = amp * Math.sin((2 * Math.PI * 220 * i) / sr);
      }
      return { channels: [left, left.slice()], sampleRate: sr };
    });

    const onBranchChange = vi.fn();
    const { container } = render(
      React.createElement(Branch, {
        isOpen: true,
        initialTab: 'versions',
        songId: 'song-p5',
        songTitle: 'Midnight Velvet',
        userAddress: '0x1234567890abcdef1234567890abcdef12345678',
        activeBranch: 'main',
        onBranchChange,
        onLiveStatusChange: vi.fn(),
        onSaved: vi.fn().mockResolvedValue(undefined),
        onClose: vi.fn(),
        compareStateOverride: { label: 'mix-v2', state: incomingState },
        renderBranchFn: mockRenderBranch,
      }),
    );

    // Wait for branches & hunks to render
    await waitFor(() => expect(screen.getByText(/CHERRY-PICK MERGE HUNKS/i)).toBeTruthy());

    // Run Audio Diff -> computes A, B, Δ = B - A and shows Residual & Loudness Δ
    fireEvent.click(screen.getByRole('button', { name: /AUDIO DIFF/i }));
    await waitFor(() => expect(mockRenderBranch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText(/Residual Δ:/i)).toBeTruthy());
    expect(screen.getByText(/Loudness Δ:/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Δ · A − B Hear/i })).toBeTruthy();

    // Uncheck the tempo hunk so ONLY the Vocals track hunk is cherry-picked
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    const tempoCheckbox = checkboxes.find((cb) =>
      cb.closest('label')?.textContent?.toLowerCase().includes('tempo'),
    );
    expect(tempoCheckbox).toBeTruthy();
    fireEvent.click(tempoCheckbox!);

    // Merge selected hunk into main
    fireEvent.click(screen.getByRole('button', { name: /Merge 1 Hunk into main/i }));
    await waitFor(() => expect(snapSpy).toHaveBeenCalled());

    // Only Vocals volume merged (0.95); BPM stayed 120 because Tempo hunk was unchecked!
    expect(useDawStore.getState().bpm).toBe(120);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vocals')?.volume).toBeCloseTo(0.95, 2);
    const snapCallBody = snapSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(typeof snapCallBody.loroSnapshotB64).toBe('string');
    expect((snapCallBody.loroSnapshotB64 as string).length).toBeGreaterThan(10);
    expect(Array.isArray(snapCallBody.loroFrontier)).toBe(true);

    // Real branch switch hydrates store from `loro_snapshot_b64` (BPM -> 136, master vol -> 0.66)
    fireEvent.click(screen.getByRole('button', { name: 'alt-chorus' }));
    await waitFor(() => expect(onBranchChange).toHaveBeenCalledWith('alt-chorus'));
    expect(useDawStore.getState().bpm).toBe(136);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.66, 2);

    // Zero internal/vendor jargon in rendered modal copy
    assertNoInternalJargon(document.body.textContent || container.textContent || '');
  });

  it('renders 9 export formats, Spatial Audio export, .dawproject import, and Provenance Certificate with zero jargon', async () => {
    const masterTrack = makeTrack('master', 'Master');
    const vocalTrack = makeTrack('vocals', 'Lead Vocals', {
      spatial: {
        ...createDefaultSpatial(),
        enabled: true,
        mode: 'object',
        azimuth: 35,
        elevation: 15,
        distance: 1.5,
      },
    });
    seedStoreTracks([masterTrack, vocalTrack], 122);

    const disclosureSpy = vi.spyOn(editorJobs, 'fetchProvenanceDisclosure').mockImplementation(
      (async (_songId: string, format?: 'json' | 'xml') => {
        if (format === 'xml') {
          return '<?xml version="1.0"?><ReleaseDisclosure><Title>Midnight Velvet</Title></ReleaseDisclosure>';
        }
        return {
          schema: 'release-disclosure',
          verified: true,
          c2paManifestId: 'urn:uuid:test-c2pa-manifest-p5',
          ernVersion: '4.3',
          c2paSpecVersion: '2.1',
          generatedAt: new Date().toISOString(),
          songId: 'song-p5',
          title: 'Midnight Velvet',
          creator: '0xabc',
          branch: { id: 'br-main', name: 'main' },
          snapshot: { id: 'snap-1', merkleRoot: '0'.repeat(64), provenance: 'human', createdAt: new Date().toISOString() },
          classification: 'composite',
          c2paDigitalSourceType: 'composite',
          aiDisclosure: {
            containsAi: true,
            vocals: 'human',
            instrumentation: 'ai-assisted',
            composition: 'human',
            postProduction: 'human',
          },
          ingredients: [
            { id: 'ing-1', title: 'Lead Vocals', role: 'vocals', kind: 'stem', origin: 'human', digitalSourceType: 'human' },
            { id: 'ing-2', title: 'Analog Pad', role: 'instrumentation', kind: 'stem', origin: 'ai', digitalSourceType: 'ai' },
          ],
          softBinding: { algorithm: 'watermark', boundStemCount: 2 },
        };
      }) as typeof editorJobs.fetchProvenanceDisclosure,
    );

    const spatialSpy = vi.spyOn(editorJobs, 'requestIamfExport').mockResolvedValue({
      url: 'https://cdn.rawchunks.space/exports/midnight-velvet-spatial.mp4',
      format: 'mp4',
      profile: 'Base-Advanced',
      codec: 'flac',
      channels: 4,
      objectCount: 1,
      bytes: 123456,
      durationSec: 48,
      sha256: 'a'.repeat(64),
      c2paSigned: true,
    });

    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'renderPcm').mockImplementation(async (targetIds: string[]) => {
      const len = 4800;
      const freq = targetIds.includes('vocals') ? 660 : 220;
      const chL = new Float32Array(len);
      const chR = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const s = 0.25 * Math.sin((2 * Math.PI * freq * i) / 48000);
        chL[i] = s;
        chR[i] = s;
      }
      return { channels: [chL, chR], sampleRate: 48000 };
    });

    const origFetch = globalThis.fetch;
    const engineWasmPath = path.resolve(process.cwd(), 'node_modules/@rawchunks/dsp/dist/engine.wasm');
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.includes('engine.wasm') && fs.existsSync(engineWasmPath)) {
        const bytes = fs.readFileSync(engineWasmPath);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => ab,
        } as unknown as Response;
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-download');
    URL.revokeObjectURL = vi.fn();

    try {
      const onClose = vi.fn();
      render(
        React.createElement(Export, {
          isOpen: true,
          onClose,
          songId: 'song-p5',
          songTitle: 'Midnight Velvet',
          songKey: 'F minor',
          activeBranch: 'main',
        }),
      );

      // Verify all 9 format tiles & loudness presets exist
      expect(screen.getAllByRole('radio')).toHaveLength(9);
      expect(screen.getByText('WAV 16/24/32f')).toBeTruthy();
      expect(screen.getByText('SPATIAL AUDIO')).toBeTruthy();
      expect(screen.getByText('STEMS ZIP')).toBeTruthy();
      expect(screen.getByText('-14 LUFS')).toBeTruthy();
      expect(screen.getByText('-9 LUFS')).toBeTruthy();

      // Verify Provenance Certificate card loaded stem credits
      await waitFor(() => expect(screen.getByText('Lead Vocals')).toBeTruthy());
      expect(screen.getByText('Human Performed')).toBeTruthy();
      expect(screen.getByText('AI Assisted')).toBeTruthy();

      // Click Disclosure XML download
      fireEvent.click(screen.getByRole('button', { name: /Disclosure XML/i }));
      await waitFor(() => expect(disclosureSpy).toHaveBeenCalledWith('song-p5', 'xml'));

      // Verify ZERO vendor/internal jargon across rendered Export modal
      assertNoInternalJargon(document.body.textContent || '');

      // Test Spatial Audio export invokes requestIamfExport with 3D scene AND real rendered WAV stems
      fireEvent.click(screen.getByRole('radio', { name: /SPATIAL AUDIO/i }));
      fireEvent.click(screen.getByRole('button', { name: /RENDER & EXPORT \.MP4/i }));
      await waitFor(() => expect(spatialSpy).toHaveBeenCalledTimes(1));
      const sceneArg = spatialSpy.mock.calls[0][1];
      expect(sceneArg?.objects?.length).toBeGreaterThanOrEqual(1);
      expect(typeof sceneArg?.bed?.audioBase64).toBe('string');
      expect((sceneArg?.bed?.audioBase64 ?? '').length).toBeGreaterThan(64);
      expect(typeof sceneArg?.objects?.[0]?.audioBase64).toBe('string');
      expect((sceneArg?.objects?.[0]?.audioBase64 ?? '').length).toBeGreaterThan(64);

      // Test .dawproject round-trip import hydrates store cleanly
      fireEvent.click(screen.getByRole('radio', { name: /PROJECT/i }));
      const archiveBytes = exportDawProjectBytes({
        title: 'Imported Track',
        bpm: 140,
        timeSignature: [4, 4],
        duration: 32,
        tracks: [makeTrack('master', 'Master'), makeTrack('synth-lead', 'Analog Lead')],
      });
      const fileInput = screen.getByLabelText(/Import Multi-DAW project file/i) as HTMLInputElement;
      const fakeFile = {
        name: 'imported.dawproject',
        arrayBuffer: async () =>
          archiveBytes.buffer.slice(archiveBytes.byteOffset, archiveBytes.byteOffset + archiveBytes.byteLength),
      } as unknown as File;
      fireEvent.change(fileInput, { target: { files: [fakeFile] } });

      await waitFor(() => expect(useDawStore.getState().bpm).toBe(140));
      expect(useDawStore.getState().tracks.some((t) => t.name === 'Analog Lead')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('Live Room UI uses RoomSync with zero 4s HTTP polling', async () => {
    vi.spyOn(roomsClient, 'listMembers').mockResolvedValue({
      songId: 'song-p5',
      role: 'owner',
      members: [],
      activePresence: [],
      connectedPeers: 1,
    });
    const pullSpy = vi.spyOn(roomsClient, 'pullUpdates');
    const pushSpy = vi.spyOn(roomsClient, 'pushUpdates');
    const connectRoomSpy = vi.spyOn(roomSync, 'connectRoom').mockResolvedValue({
      songId: 'song-p5',
      role: 'owner',
      transport: 'webtransport',
      ticket: 'tkt-live',
    });

    render(
      React.createElement(Branch, {
        isOpen: true,
        initialTab: 'live',
        songId: 'song-p5',
        userAddress: '0x1234567890abcdef1234567890abcdef12345678',
        activeBranch: 'main',
        onBranchChange: vi.fn(),
        onLiveStatusChange: vi.fn(),
        onSaved: vi.fn().mockResolvedValue(undefined),
        onClose: vi.fn(),
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /GO LIVE/i }));
    await waitFor(() => expect(connectRoomSpy).toHaveBeenCalledWith({ songId: 'song-p5' }));

    // Zero legacy HTTP pull/push polling
    expect(pullSpy).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /TALKBACK/i })).toBeTruthy();
    expect(screen.getByLabelText('Timecode review note')).toBeTruthy();
    assertNoInternalJargon(document.body.textContent || '');
  });

  it('renders honest Unverified Local Export with zero fabricated stem credits when disclosure is null', async () => {
    const masterTrack = makeTrack('master', 'Midnight Echoes (Master)');
    const vocalTrack = makeTrack('vocals', 'Lead Vocals');
    seedStoreTracks([masterTrack, vocalTrack], 120);

    vi.spyOn(editorJobs, 'fetchProvenanceDisclosure').mockRejectedValue(new Error('No signed disclosure'));

    render(
      React.createElement(Export, {
        isOpen: true,
        onClose: vi.fn(),
        songId: 'song-unverified',
        songTitle: 'Midnight Echoes',
        activeBranch: 'main',
      }),
    );

    await waitFor(() => expect(screen.getByText('Unverified Local Export')).toBeTruthy());
    expect(screen.getByText('No Signed Disclosure')).toBeTruthy();
    expect(screen.queryByText('Verified Provenance')).toBeNull();
    expect(screen.queryByText('Signed Seal Active')).toBeNull();
    // MUST NOT fabricate stem credits from local store tracks when disclosure is absent
    expect(screen.queryByText('Midnight Echoes (Master)')).toBeNull();
    // Exposes WAV sample rate, dither, tail, ADM BWF, and alternate delivery passes
    expect(screen.getByRole('button', { name: /ADM BWF/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /TPDF/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Instrumental/i })).toBeTruthy();
    assertNoInternalJargon(document.body.textContent || '');
  });
});
