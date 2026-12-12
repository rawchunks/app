// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { LoroDoc } from 'loro-crdt';
import {
  base64ToBytes,
  createDawDoc,
  decodeMoqFrame,
  hasPendingImports,
  MOQ_FLAG_KEYFRAME,
  MOQ_FRAME_CONTROL,
  MOQ_FRAME_LORO,
  RoomSync,
  WS_FRAME_LORO,
} from '@/lib/daw/doc';
import { isMoqAuthRevokedError } from '@/lib/daw/doc/sync';
import { Errors, Path, SessionCode, StreamCode } from '@moq/net';
import { createInMemoryMoqRelay, stubChromeUserAgent } from './relay';
import { dawEngine } from '@/lib/daw/engine';
import { DspHost, dspHost } from '@/lib/daw/host';
import { wclapHost, type PluginManifest } from '@/lib/daw/wclap';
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
  type AuxReturns,
  type DAWTrack,
} from '@/lib/daw/types';
import { useAutosave } from '@/components/daw/editor/lifecycle';
import type { Song } from '@/lib/schema';

const DSP_DIST_DIR = path.resolve(import.meta.dirname, '../../node_modules/@rawchunks/dsp/dist');

function makeTrack(id: string, name: string, overrides: Partial<DAWTrack> = {}): DAWTrack {
  const volume = overrides.volume ?? 1;
  const pan = overrides.pan ?? 0;
  return {
    id,
    name,
    type: 'stem',
    color: 'var(--accent)',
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

function seedProject(songId: string, bpm: number, tracks: DAWTrack[], auxReturns?: AuxReturns): void {
  useDawStore.setState({
    songId,
    songTitle: 'Sync Verification Song',
    bpm,
    duration: 60,
    timeSignature: [4, 4],
    tracks,
    selectedTrackId: tracks[0]?.id ?? 'master',
    auxReturns: auxReturns ?? createDefaultAuxReturns(),
    automationLanes: [],
    modRoutes: [],
    sectionEdits: [],
    originals: [],
    takes: [],
    commits: [],
    operations: [],
    past: [],
    future: [],
    metronomeEnabled: false,
    dimSolo: false,
    monoMaster: false,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RelayClient {
  peer: string;
  socket: RelayWebSocket;
}

class InMemoryRoomRelay {
  public readonly clients = new Set<RelayClient>();
  public readonly serverDoc = new LoroDoc();
  public hasLoroState = false;
  public seq = 0;
  public getSnapshotCountByPeer = new Map<string, number>();
  public snapshotPublishCountByPeer = new Map<string, number>();
  public outboundUpdatesByPeer = new Map<string, number>();

  register(peer: string, socket: RelayWebSocket): void {
    this.clients.add({ peer, socket });
  }

  sendHello(peer: string, socket: RelayWebSocket): void {
    socket.emitText({
      type: 'hello',
      songId: 'song-sync',
      clientId: peer,
      role: 'owner',
      latestSeq: this.seq,
      presence: [],
    });
  }

  detach(socket: RelayWebSocket): void {
    for (const c of this.clients) {
      if (c.socket === socket) {
        this.clients.delete(c);
        break;
      }
    }
  }

  handleClientSend(sender: RelayWebSocket, data: string | Uint8Array): void {
    const senderClient = [...this.clients].find((c) => c.socket === sender);
    const peer = senderClient?.peer ?? 'unknown';

    if (typeof data === 'string') {
      const msg = JSON.parse(data) as Record<string, unknown>;
      if (msg.type === 'get_snapshot') {
        this.getSnapshotCountByPeer.set(peer, (this.getSnapshotCountByPeer.get(peer) ?? 0) + 1);
        const snapBytes = this.hasLoroState ? this.serverDoc.export({ mode: 'snapshot' }) : null;
        sender.emitText({
          type: 'snapshot',
          songId: 'song-sync',
          snapshotB64: snapBytes ? Buffer.from(snapBytes).toString('base64') : null,
          frontier: this.hasLoroState ? this.serverDoc.frontiers() : [],
          seq: this.seq,
        });
        return;
      }
      if (msg.type === 'loro_update' && typeof msg.updateB64 === 'string') {
        const bytes = base64ToBytes(msg.updateB64);
        this.serverDoc.import(bytes);
        this.hasLoroState = true;
        this.seq += 1;
        this.outboundUpdatesByPeer.set(peer, (this.outboundUpdatesByPeer.get(peer) ?? 0) + 1);
        if (msg.origin === 'snapshot') {
          this.snapshotPublishCountByPeer.set(
            peer,
            (this.snapshotPublishCountByPeer.get(peer) ?? 0) + 1,
          );
        }
        sender.emitText({ type: 'ack', seq: this.seq });
        for (const c of this.clients) {
          if (c.socket === sender) continue;
          c.socket.emitText({
            type: 'loro_update',
            seq: this.seq,
            clientId: peer,
            updateB64: msg.updateB64,
            origin: msg.origin,
          });
        }
      }
      return;
    }

    if (data.byteLength > 1 && data[0] === WS_FRAME_LORO) {
      const payload = data.subarray(1);
      this.serverDoc.import(payload);
      this.hasLoroState = true;
      this.seq += 1;
      this.outboundUpdatesByPeer.set(peer, (this.outboundUpdatesByPeer.get(peer) ?? 0) + 1);
      sender.emitText({ type: 'ack', seq: this.seq });
      const b64 = Buffer.from(payload).toString('base64');
      for (const c of this.clients) {
        if (c.socket === sender) continue;
        c.socket.emitText({
          type: 'loro_update',
          seq: this.seq,
          clientId: peer,
          updateB64: b64,
        });
      }
    }
  }

  dispose(): void {
    this.clients.clear();
    this.serverDoc.free();
  }
}

class RelayWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static activeRelay: InMemoryRoomRelay | null = null;
  static instances: RelayWebSocket[] = [];

  public url: string;
  public binaryType = 'arraybuffer';
  public readyState = RelayWebSocket.OPEN;
  public sent: Array<string | Uint8Array> = [];
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public onclose: ((ev: CloseEvent) => void) | null = null;
  private readonly relay: InMemoryRoomRelay | null;

  constructor(url: string) {
    this.url = url;
    this.relay = RelayWebSocket.activeRelay;
    RelayWebSocket.instances.push(this);
    const parsed = new URL(url, 'wss://api.rawchunks.space');
    const peer = parsed.searchParams.get('clientId') || `peer-${RelayWebSocket.instances.length}`;
    queueMicrotask(() => {
      if (this.readyState !== RelayWebSocket.OPEN) return;
      this.relay?.register(peer, this);
      this.onopen?.(new Event('open'));
      this.relay?.sendHello(peer, this);
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    let copy: string | Uint8Array;
    if (typeof data === 'string') {
      copy = data;
    } else if (data instanceof ArrayBuffer) {
      copy = new Uint8Array(data).slice();
    } else {
      copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    }
    this.sent.push(copy);
    this.relay?.handleClientSend(this, copy);
  }

  emitText(payload: Record<string, unknown>): void {
    if (this.readyState !== RelayWebSocket.OPEN) return;
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitBinary(bytes: Uint8Array): void {
    if (this.readyState !== RelayWebSocket.OPEN) return;
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: buf } as MessageEvent);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === RelayWebSocket.CLOSED) return;
    this.readyState = RelayWebSocket.CLOSED;
    this.relay?.detach(this);
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function AutosaveHarness({ song }: { song: Song }) {
  const wipHydratedRef = useRef(true);
  const lastWipRef = useRef<Record<string, unknown> | null>(null);
  useAutosave({
    song,
    readAddress: null,
    accountId: null,
    wipHydratedRef,
    lastWipRef,
  });
  return null;
}

let origWebSocket: typeof WebSocket;

beforeEach(() => {
  origWebSocket = globalThis.WebSocket;
  RelayWebSocket.instances = [];
  RelayWebSocket.activeRelay = null;
  roomSync.disconnect();
  dawDoc.reset();
  wclapHost.destroyAll();
});

afterEach(() => {
  cleanup();
  roomSync.disconnect();
  dawDoc.reset();
  wclapHost.destroyAll();
  RelayWebSocket.activeRelay?.dispose();
  RelayWebSocket.activeRelay = null;
  (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
  delete (globalThis as Record<string, unknown>).WebTransport;
  vi.restoreAllMocks();
});

describe('SC2-03: Loro Room Join Snapshot, Clean Rebase & status.pending Self-Heal', () => {
  it('auto-seeds empty room, always sends get_snapshot, rebases unedited joiners, and produces 0 echo loops over 1.5 s', async () => {
    const relay = new InMemoryRoomRelay();
    RelayWebSocket.activeRelay = relay;
    (globalThis as Record<string, unknown>).WebSocket = RelayWebSocket as unknown as typeof WebSocket;

    const doc1 = createDawDoc('tab1-host');
    const doc2 = createDawDoc('tab2-join');
    const sync1 = new RoomSync(doc1);
    const sync2 = new RoomSync(doc2);

    // Both tabs run local sync:init BEFORE joining (the exact Pass 2 deadlock setup)
    const initialTracks = [
      makeTrack('master', 'Master', { volume: 1.0, pan: 0 }),
      makeTrack('vocals', 'Vocals', { volume: 0.9, pan: 0 }),
    ];
    doc1.syncFromProjectState({ songId: 'song-sync', bpm: 120, tracks: initialTracks }, { recordUndo: false, origin: 'sync:init' });
    doc2.syncFromProjectState({ songId: 'song-sync', bpm: 120, tracks: initialTracks }, { recordUndo: false, origin: 'sync:init' });

    expect(doc1.getLocalPeerOpCount()).toBeGreaterThan(0);
    expect(doc2.getLocalPeerOpCount()).toBeGreaterThan(0);
    expect(doc1.hasLocalUserEdits()).toBe(false);
    expect(doc2.hasLocalUserEdits()).toBe(false);

    // Tab 1 joins empty room -> MUST send get_snapshot AND auto-publish full snapshot ONCE (500 ms cooldown)
    await sync1.connect('wss://api.rawchunks.space/api/rooms/song-sync/ws', 'tkt-1', 'owner', {
      songId: 'song-sync',
      preferWebTransport: false,
    });
    await waitFor(() => expect(relay.hasLoroState).toBe(true));
    expect(relay.getSnapshotCountByPeer.get('tab1-host')).toBe(1);
    expect(relay.snapshotPublishCountByPeer.get('tab1-host')).toBe(1);

    // Tab 1 edits BPM=129, masterVol=0.77, vocPan=-0.25
    doc1.syncFromProjectState(
      {
        songId: 'song-sync',
        bpm: 129,
        tracks: [
          makeTrack('master', 'Master', { volume: 0.77, pan: 0 }),
          makeTrack('vocals', 'Vocals', { volume: 0.9, pan: -0.25 }),
        ],
      },
      { recordUndo: true, origin: 'local:store' },
    );
    expect(doc1.hasLocalUserEdits()).toBe(true);

    // Tab 2 joins AFTER local sync:init -> MUST send get_snapshot (never skipped!) and rebase cleanly
    await sync2.connect('wss://api.rawchunks.space/api/rooms/song-sync/ws', 'tkt-2', 'owner', {
      songId: 'song-sync',
      preferWebTransport: false,
    });
    await waitFor(() => expect(doc2.extractProjectState()?.bpm).toBe(129));
    expect(relay.getSnapshotCountByPeer.get('tab2-join')).toBe(1);
    const tab2AfterJoin = doc2.extractProjectState()!;
    expect(tab2AfterJoin.tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.77, 4);
    expect(tab2AfterJoin.tracks.find((t) => t.id === 'vocals')?.pan).toBeCloseTo(-0.25, 4);

    // Tab 1 sends incremental edit -> Tab 2 converges immediately with ZERO outbound echoes over 1.5 s
    const tab2OutboundBefore = relay.outboundUpdatesByPeer.get('tab2-join') ?? 0;
    const tab1OutboundBefore = relay.outboundUpdatesByPeer.get('tab1-host') ?? 0;
    doc1.syncFromProjectState(
      {
        songId: 'song-sync',
        bpm: 126,
        tracks: [
          makeTrack('master', 'Master', { volume: 0.73, pan: 0 }),
          makeTrack('vocals', 'Vocals', { volume: 0.9, pan: -0.35 }),
        ],
      },
      { recordUndo: true, origin: 'local:store' },
    );

    await waitFor(() => expect(doc2.extractProjectState()?.bpm).toBe(126));
    const converged = doc2.extractProjectState()!;
    expect(converged.tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.73, 4);
    expect(converged.tracks.find((t) => t.id === 'vocals')?.pan).toBeCloseTo(-0.35, 4);

    await sleep(1550);
    expect(relay.outboundUpdatesByPeer.get('tab2-join') ?? 0).toBe(tab2OutboundBefore);
    expect(relay.outboundUpdatesByPeer.get('tab1-host') ?? 0).toBe(tab1OutboundBefore + 1);

    sync1.disconnect();
    sync2.disconnect();
    doc1.dispose();
    doc2.dispose();
  });

  it('auto-requests full snapshot on ImportStatus.pending with 400 ms dedup and self-heals missing causal ancestors', async () => {
    RelayWebSocket.activeRelay = null;
    (globalThis as Record<string, unknown>).WebSocket = RelayWebSocket as unknown as typeof WebSocket;

    const peer1 = createDawDoc('peer-sender');
    const peer2 = createDawDoc('peer-receiver');
    const sync2 = new RoomSync(peer2);

    // Peer 1 creates base causal history (0..N), then exports ONLY incremental delta for bpm=134
    peer1.syncFromProjectState(
      { songId: 'song-gap', bpm: 120, tracks: [makeTrack('master', 'Master', { volume: 1.0 })] },
      { recordUndo: false, origin: 'sync:init' },
    );
    const vvBeforeEdit = peer1.exportVersionVector();
    peer1.syncFromProjectState(
      { songId: 'song-gap', bpm: 134, tracks: [makeTrack('master', 'Master', { volume: 0.82 })] },
      { recordUndo: true, origin: 'local:store' },
    );
    const orphanDelta1 = peer1.exportLoroUpdates(vvBeforeEdit);
    const vvAfterEdit1 = peer1.exportVersionVector();
    peer1.setMap('project', 'bpm', 137, true, 'local:store');
    const orphanDelta2 = peer1.exportLoroUpdates(vvAfterEdit1);

    // Peer 2 ran local sync:init and connects
    peer2.syncFromProjectState(
      { songId: 'song-gap', bpm: 120, tracks: [makeTrack('master', 'Master', { volume: 1.0 })] },
      { recordUndo: false, origin: 'sync:init' },
    );
    await sync2.connect('wss://api.rawchunks.space/api/rooms/song-gap/ws', 'tkt-gap', 'editor', {
      songId: 'song-gap',
      preferWebTransport: false,
    });
    const ws2 = RelayWebSocket.instances[0];
    // Simulate initial server hello + empty snapshot reply so join request finishes
    ws2.emitText({ type: 'hello', latestSeq: 1, role: 'editor', presence: [] });
    ws2.emitText({ type: 'snapshot', snapshotB64: null, seq: 1 });

    const countGetSnapshot = () =>
      ws2.sent.filter((m) => typeof m === 'string' && JSON.parse(m).type === 'get_snapshot').length;
    const beforeOrphanCount = countGetSnapshot();
    expect(beforeOrphanCount).toBe(1);

    // Confirm real Loro parks orphanDelta1 in status.pending
    const probe = createDawDoc('probe-pending');
    const probeStatus = probe.importLoroBytes(orphanDelta1);
    expect(hasPendingImports(probeStatus)).toBe(true);
    probe.dispose();

    // Deliver two orphan deltas back-to-back -> RoomSync MUST auto-request get_snapshot ONCE (400 ms dedup)
    const framed1 = new Uint8Array(1 + orphanDelta1.byteLength);
    framed1[0] = WS_FRAME_LORO;
    framed1.set(orphanDelta1, 1);
    const framed2 = new Uint8Array(1 + orphanDelta2.byteLength);
    framed2[0] = WS_FRAME_LORO;
    framed2.set(orphanDelta2, 1);

    ws2.emitBinary(framed1);
    ws2.emitBinary(framed2);
    expect(countGetSnapshot()).toBe(beforeOrphanCount + 1);
    // Still stuck at 120 until full snapshot arrives
    expect(peer2.extractProjectState()?.bpm).toBe(120);

    // Server delivers full base snapshot (from before edit 2, or full snapshot) -> self-heals immediately!
    const fullSnapB64 = peer1.exportLoroSnapshotBase64();
    ws2.emitText({ type: 'snapshot', snapshotB64: fullSnapB64, seq: 2 });

    expect(peer2.extractProjectState()?.bpm).toBe(137);
    expect(peer2.extractProjectState()?.tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.82, 4);

    sync2.disconnect();
    peer1.dispose();
    peer2.dispose();
  });

  it('sends get_snapshot on WebTransport MoQ join, auto-responds with 500 ms cooldown, and revokes on SessionCode.Unauthorized', async () => {
    const restoreUa = stubChromeUserAgent();
    const relay = createInMemoryMoqRelay();
    (globalThis as Record<string, unknown>).WebTransport = relay.WebTransport;

    const docHost = createDawDoc('wt-host');
    const docJoiner = createDawDoc('wt-joiner');
    const syncHost = new RoomSync(docHost);
    const syncJoiner = new RoomSync(docJoiner);

    try {
      docHost.syncFromProjectState(
        { songId: 'song-wt', bpm: 133, tracks: [makeTrack('master', 'Master', { volume: 0.85 })] },
        { recordUndo: false, origin: 'sync:init' },
      );

      await syncHost.connect('wss://api.rawchunks.space/api/rooms/song-wt/ws', 'tkt-wt', 'owner', {
        songId: 'song-wt',
        moqUrl: 'https://moq.rawchunks.space:4443',
        moqNamespace: 'session/song-wt',
        preferWebTransport: true,
      });
      expect(syncHost.getTransportMode()).toBe('webtransport');
      expect(syncHost.getMoqVersion()).toBe('moq-lite-07');
      expect(relay.records).toHaveLength(1);

      // Inspect real MoQ Lite ctrl + loro tracks published by wt-host on the relay origin
      const roomOrigin = relay.getOrigin('/session/song-wt');
      const hostReq = roomOrigin.request(Path.from('peer', 'wt-host'));
      const hostBc = await hostReq.broadcast();
      const ctrlSub = hostBc.track('ctrl').subscribe({ ranges: [{ start: 0n, order: 'ascending' }] }).ordered();
      const loroSub = hostBc.track('loro').subscribe({ ranges: [{ start: 0n, order: 'ascending' }] }).ordered();

      const ctrlTypes: string[] = [];
      const readNextCtrl = async () => {
        const item = await ctrlSub.readFrame();
        if (!item) return;
        const frame = decodeMoqFrame(item.payload);
        if (frame?.kind === MOQ_FRAME_CONTROL) {
          const msg = JSON.parse(new TextDecoder().decode(frame.payload)) as { type?: string };
          if (msg.type) ctrlTypes.push(msg.type);
        }
      };
      await readNextCtrl();
      await readNextCtrl();
      expect(ctrlTypes).toContain('hello');
      expect(ctrlTypes).toContain('get_snapshot');

      // Wait for host's initial empty-room keyframe snapshot on loro track
      const initialSnap = await loroSub.readFrame();
      const decodedInit = initialSnap ? decodeMoqFrame(initialSnap.payload) : null;
      expect(decodedInit?.kind).toBe(MOQ_FRAME_LORO);
      expect((decodedInit?.flags ?? 0) & MOQ_FLAG_KEYFRAME).toBe(MOQ_FLAG_KEYFRAME);

      // Wait past 500 ms cooldown, then send two peer get_snapshot requests back-to-back -> single keyframe reply
      await sleep(550);
      const loroFramesAfterReq: number[] = [];
      const loroReaderDone = (async () => {
        for (;;) {
          const next = await loroSub.readFrame();
          if (!next) break;
          const f = decodeMoqFrame(next.payload);
          if (f?.kind === MOQ_FRAME_LORO) {
            loroFramesAfterReq.push(f.flags);
          }
        }
      })();

      await syncJoiner.connect('wss://api.rawchunks.space/api/rooms/song-wt/ws', 'tkt-wt-2', 'editor', {
        songId: 'song-wt',
        moqUrl: 'https://moq.rawchunks.space:4443',
        moqNamespace: 'session/song-wt',
        preferWebTransport: true,
      });
      expect(syncJoiner.getTransportMode()).toBe('webtransport');
      await waitFor(() => expect(docJoiner.extractProjectState()?.bpm).toBe(133));

      // Verify host responded with at most ONE snapshot keyframe within the 500 ms cooldown window
      await waitFor(() => expect(loroFramesAfterReq.length).toBeGreaterThanOrEqual(1));
      await sleep(80);
      expect(loroFramesAfterReq).toHaveLength(1);
      expect(loroFramesAfterReq[0] & MOQ_FLAG_KEYFRAME).toBe(MOQ_FLAG_KEYFRAME);

      // Verify SessionCode.Unauthorized immediately revokes peer without reconnecting
      const revokedReasons: string[] = [];
      syncJoiner.onRevoked((r) => revokedReasons.push(r));
      relay.records[1].closeRemote(SessionCode.Unauthorized, 'Room session revoked');
      await waitFor(() => expect(syncJoiner.getStatus()).toBe('revoked'));
      expect(revokedReasons).toHaveLength(1);
      expect(syncJoiner.getTransportMode()).toBe('disconnected');

      ctrlSub.close();
      loroSub.close();
      hostReq.close();
      await loroReaderDone;
    } finally {
      syncHost.disconnect();
      syncJoiner.disconnect();
      docHost.dispose();
      docJoiner.dispose();
      relay.dispose();
      restoreUa();
    }
  });

  it('P2-035-01: recognizes moq-relay 0.22.1 announce-stream/unauthorized kick errors and transitions directly to revoked with 0 ms reconnect flash', async () => {
    expect(
      isMoqAuthRevokedError(new Errors.Session(SessionCode.Internal, { reason: 'announce stream failed' })),
    ).toBe(true);
    expect(isMoqAuthRevokedError(new Errors.Stream(StreamCode.Unauthorized, { reason: 'unauthorized' }))).toBe(true);
    expect(isMoqAuthRevokedError(new Errors.Session(SessionCode.Unauthorized))).toBe(true);
    expect(isMoqAuthRevokedError(new Errors.Session(SessionCode.MalformedAuthToken))).toBe(true);
    expect(isMoqAuthRevokedError(new Errors.Session(SessionCode.Timeout, { reason: 'idle timeout' }))).toBe(false);
    expect(isMoqAuthRevokedError(new Errors.Stream(StreamCode.Cancel))).toBe(false);
    expect(isMoqAuthRevokedError(new Error('transient network timeout'))).toBe(false);

    const restoreUa = stubChromeUserAgent();
    const relay = createInMemoryMoqRelay();
    (globalThis as Record<string, unknown>).WebTransport = relay.WebTransport;

    const docKicked = createDawDoc('wt-kicked');
    const syncKicked = new RoomSync(docKicked);
    const transitions: string[] = [];
    syncKicked.onStatus((evt) => transitions.push(evt.status));

    try {
      await syncKicked.connect('wss://api.rawchunks.space/api/rooms/song-kick/ws', 'tkt-kick-1', 'editor', {
        songId: 'song-kick',
        moqUrl: 'https://moq.rawchunks.space:4443',
        moqNamespace: 'session/song-kick',
        preferWebTransport: true,
      });
      expect(syncKicked.getStatus()).toBe('connected');
      transitions.length = 0;

      // Simulate moq-relay 0.22.1 live /kick termination (`remote error: 1 (announce stream failed)`)
      relay.records[0].closeRemote(SessionCode.Internal, 'announce stream failed');
      await waitFor(() => expect(syncKicked.getStatus()).toBe('revoked'));
      await sleep(60);

      expect(transitions).toEqual(['revoked']);
      expect(transitions).not.toContain('reconnecting');
      expect(transitions).not.toContain('connected');
      expect(syncKicked.getTransportMode()).toBe('disconnected');
    } finally {
      syncKicked.disconnect();
      docKicked.dispose();
      relay.dispose();
      restoreUa();
    }
  });
});

describe('SC2-04: Peer-Scoped Redo Survives 500 ms Passive History Timer in Connected Room', () => {
  it('round-trips extractProjectState -> hydrateStoreFromLoro -> syncStoreToLoro with dirty === false', () => {
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => undefined);
    vi.spyOn(dspHost, 'setBpm').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'scheduleTrack').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => undefined);
    vi.spyOn(wclapHost, 'hydrateTracks').mockResolvedValue(undefined);

    seedProject('song-rt', 129, [
      makeTrack('master', 'Master', { volume: 0.77, pan: 0 }),
      makeTrack('vocals', 'Vocals', { volume: 0.9, pan: -0.25 }),
      makeTrack('synth-pianoroll', 'Keys', { type: 'pianoroll', mounted: true, muted: false }),
    ]);

    expect(syncStoreToLoro('sync:init', false)).toBe(true);
    expect(dawDoc.canUndo()).toBe(false);
    expect(hydrateStoreFromLoro(dawDoc, { recordHistory: false })).toBe(true);
    // Synth track MUST remain mounted/unmuted and round-trip MUST be completely clean (dirty === false)!
    const keysTrack = useDawStore.getState().tracks.find((t) => t.id === 'synth-pianoroll');
    expect(keysTrack?.mounted).toBe(true);
    expect(keysTrack?.muted).toBe(false);
    expect(syncStoreToLoro('local:passive', true)).toBe(false);
    expect(dawDoc.canUndo()).toBe(false);
  });

  it('preserves canRedo === true and future.length > 0 after undo + 500 ms wait and propagates redo to Tab 2', async () => {
    vi.spyOn(dawEngine, 'setBpm').mockImplementation(() => undefined);
    vi.spyOn(dspHost, 'setBpm').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncTrackClips').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackFx').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackDevices').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackBus').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackSpatial').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'updateTrackMixer').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncAuxReturns').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncSectionEdits').mockImplementation(() => undefined);
    vi.spyOn(dawEngine, 'syncModRoutes').mockImplementation(() => undefined);
    vi.spyOn(wclapHost, 'hydrateTracks').mockResolvedValue(undefined);

    const relay = new InMemoryRoomRelay();
    RelayWebSocket.activeRelay = relay;
    (globalThis as Record<string, unknown>).WebSocket = RelayWebSocket as unknown as typeof WebSocket;

    const song: Song = {
      id: 'song-redo',
      title: 'Redo Song',
      url: 'https://cdn.example/song.wav',
      duration: 60,
      creator: '0x0000000000000000000000000000000000000001',
    } as Song;

    seedProject('song-redo', 129, [
      makeTrack('master', 'Master', { volume: 0.77, pan: 0 }),
      makeTrack('vocals', 'Vocals', { volume: 0.9, pan: -0.25 }),
    ]);

    const unsubLoro = bindLoroStoreSync(dawDoc);
    render(React.createElement(AutosaveHarness, { song }));

    // Seed Tab 1 baseline and connect both Tab 1 (global dawDoc/roomSync) & Tab 2
    syncStoreToLoro('sync:init', false);
    await roomSync.connect('wss://api.rawchunks.space/api/rooms/song-redo/ws', 'tkt-r1', 'owner', {
      songId: 'song-redo',
      preferWebTransport: false,
    });
    await waitFor(() => expect(relay.hasLoroState).toBe(true));

    const tab2Doc = createDawDoc('tab2-redo');
    const tab2Sync = new RoomSync(tab2Doc);
    await tab2Sync.connect('wss://api.rawchunks.space/api/rooms/song-redo/ws', 'tkt-r2', 'owner', {
      songId: 'song-redo',
      preferWebTransport: false,
    });
    await waitFor(() => expect(tab2Doc.extractProjectState()?.bpm).toBe(129));

    // Tab 1 mutates bpm=126, masterVol=0.73, vocPan=-0.35 (this ALSO arms lifecycle.ts 220 ms passive timer!)
    useDawStore.setState({
      bpm: 126,
      tracks: [
        makeTrack('master', 'Master', { volume: 0.73, pan: 0 }),
        makeTrack('vocals', 'Vocals', { volume: 0.9, pan: -0.35 }),
      ],
    });
    expect(syncStoreToLoro('local:store', true)).toBe(true);
    await waitFor(() => expect(tab2Doc.extractProjectState()?.bpm).toBe(126));

    // Tab 1 calls undo() while lifecycle's 220 ms timer was armed!
    expect(useDawStore.getState().undo()).toBe(true);
    expect(useDawStore.getState().bpm).toBe(129);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.77, 4);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vocals')?.pan).toBeCloseTo(-0.25, 4);
    expect(dawDoc.canRedo()).toBe(true);
    expect(useDawStore.getState().future.length).toBeGreaterThan(0);

    await waitFor(() => expect(tab2Doc.extractProjectState()?.bpm).toBe(129));

    // Wait 500 ms (well past the 220 ms passive history debounce) — redo MUST stay intact!
    await sleep(500);
    expect(dawDoc.canRedo()).toBe(true);
    expect(useDawStore.getState().future.length).toBeGreaterThan(0);

    // Tab 1 calls redo() -> exact values restored on Tab 1 AND propagated to Tab 2!
    expect(useDawStore.getState().redo()).toBe(true);
    expect(useDawStore.getState().bpm).toBe(126);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.73, 4);
    expect(useDawStore.getState().tracks.find((t) => t.id === 'vocals')?.pan).toBeCloseTo(-0.35, 4);

    await waitFor(() => expect(tab2Doc.extractProjectState()?.bpm).toBe(126));
    const tab2Final = tab2Doc.extractProjectState()!;
    expect(tab2Final.tracks.find((t) => t.id === 'master')?.volume).toBeCloseTo(0.73, 4);
    expect(tab2Final.tracks.find((t) => t.id === 'vocals')?.pan).toBeCloseTo(-0.35, 4);

    unsubLoro();
    tab2Sync.disconnect();
    tab2Doc.dispose();
  });
});

describe('SC2-06: Pre-Gesture DspHost.init() & Real WCLAP stateBase64 Remount', () => {
  it('completes DspHost.init() without hanging when pre-gesture AudioContext.resume() never resolves', async () => {
    const origAudioContext = (window as unknown as Record<string, unknown>).AudioContext;
    const origWorkletNode = (globalThis as unknown as Record<string, unknown>).AudioWorkletNode;
    const origFetch = globalThis.fetch;

    let resumeCalled = 0;
    const neverResolvingResume = vi.fn(() => {
      resumeCalled += 1;
      return new Promise<void>(() => {
        // Intentionally never settles: mirrors Chrome pre-gesture autoplay suspension
      });
    });

    class SuspendedAudioContext {
      public state: AudioContextState = 'suspended';
      public sampleRate = 48000;
      public destination = {};
      public audioWorklet = {
        addModule: vi.fn(async () => undefined),
      };
      public resume = neverResolvingResume;
      public suspend = vi.fn(async () => undefined);
      public close = vi.fn(async () => undefined);
    }

    class FakeAudioWorkletNode {
      public port: {
        onmessage: ((ev: MessageEvent) => void) | null;
        postMessage: (msg: Record<string, unknown>) => void;
      };
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (msg: Record<string, unknown>) => {
            if (msg.type === 'init') {
              queueMicrotask(() => {
                this.port.onmessage?.({
                  data: { type: 'ready', sampleRate: 48000, pdcSamples: 0 },
                } as MessageEvent);
              });
            }
          },
        };
      }
      connect(): void {
        return undefined;
      }
      disconnect(): void {
        return undefined;
      }
    }

    (window as unknown as Record<string, unknown>).AudioContext = SuspendedAudioContext;
    (globalThis as unknown as Record<string, unknown>).AudioWorkletNode = FakeAudioWorkletNode;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    })) as unknown as typeof fetch;

    try {
      const host = new DspHost();
      const startedAt = Date.now();
      await Promise.race([
        host.init(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('DspHost.init() hung on suspended AudioContext.resume()')), 500),
        ),
      ]);
      expect(host.isReady).toBe(true);
      expect(resumeCalled).toBeGreaterThan(0);
      expect(Date.now() - startedAt).toBeLessThan(500);
    } finally {
      (window as unknown as Record<string, unknown>).AudioContext = origAudioContext;
      (globalThis as unknown as Record<string, unknown>).AudioWorkletNode = origWorkletNode;
      globalThis.fetch = origFetch;
    }
  });

  it('persists & remounts real @rawchunks/dsp amp.wasm stateBase64, deduplicates concurrent hydrateTracks, forwards auxReturns, and maps numeric CLAP param IDs', async () => {
    const shelfJson = JSON.parse(
      fs.readFileSync(path.join(DSP_DIST_DIR, 'shelf.json'), 'utf8'),
    ) as { plugins: PluginManifest[] };
    const ampManifestRaw = shelfJson.plugins.find((p) => p.id === 'space.rawchunks.amp');
    expect(ampManifestRaw).toBeDefined();
    const ampWasmBuf = fs.readFileSync(path.join(DSP_DIST_DIR, 'plugins/amp.wasm'));
    const ampBytes = ampWasmBuf.buffer.slice(
      ampWasmBuf.byteOffset,
      ampWasmBuf.byteOffset + ampWasmBuf.byteLength,
    );

    const engineWasmBuf = fs.readFileSync(path.join(DSP_DIST_DIR, 'engine.wasm'));
    const engineBytes = engineWasmBuf.buffer.slice(
      engineWasmBuf.byteOffset,
      engineWasmBuf.byteOffset + engineWasmBuf.byteLength,
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.endsWith('shelf.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => shelfJson,
        } as unknown as Response;
      }
      if (urlStr.includes('engine.wasm')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => engineBytes.slice(0),
        } as unknown as Response;
      }
      if (urlStr.includes('amp.wasm')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => ampBytes.slice(0),
        } as unknown as Response;
      }
      if (urlStr.includes('amp.bin') || urlStr.includes('denoise.bin')) {
        const assetName = urlStr.includes('denoise.bin') ? 'denoise.bin' : 'amp.bin';
        const assetBuf = fs.readFileSync(path.join(DSP_DIST_DIR, 'assets', assetName));
        const assetAb = assetBuf.buffer.slice(
          assetBuf.byteOffset,
          assetBuf.byteOffset + assetBuf.byteLength,
        );
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => assetAb,
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch URL in WCLAP test: ${urlStr}`);
    }) as unknown as typeof fetch;

    try {
      const setParamSpy = vi.spyOn(dspHost, 'setExternalParam');

      // 1. Instantiate real amp.wasm, dial Input Gain (id=0) to 6.5 dB, save real CLAP binary stateBase64
      const ampManifest: PluginManifest = {
        ...ampManifestRaw!,
        wasmBytes: ampBytes.slice(0),
      };
      const firstInst = await wclapHost.instantiate(ampManifest, 'master', 'dev-amp-master', { '0': 6.5 });
      expect(firstInst.params.get('0')).toBeCloseTo(6.5, 4);
      const savedState65 = await wclapHost.saveStateBase64('dev-amp-master');
      expect(typeof savedState65).toBe('string');
      expect((savedState65 ?? '').length).toBeGreaterThan(20);

      // Produce a second distinct CLAP binary state with Input Gain=12.0 dB
      wclapHost.setParam('dev-amp-master', '0', 12.0);
      const savedState82 = await wclapHost.saveStateBase64('dev-amp-master');
      expect(typeof savedState82).toBe('string');
      expect(savedState82).not.toBe(savedState65);

      // 2. Simulate full reload (destroyAll) and fire TWO concurrent hydrateTracks() calls with tracks + auxReturns
      wclapHost.destroyAll();
      expect(wclapHost.getInstance('dev-amp-master')).toBeUndefined();

      const instantiateSpy = vi.spyOn(wclapHost, 'instantiate');
      const tracks: DAWTrack[] = [
        makeTrack('master', 'Master', {
          devices: [
            {
              id: 'dev-amp-master',
              kind: 'wclap',
              name: 'Amp',
              enabled: true,
              pluginId: 'space.rawchunks.amp',
              stateBase64: savedState65!,
              params: {},
            },
          ],
        }),
      ];
      const auxReturns: AuxReturns = {
        ...createDefaultAuxReturns(),
        a: {
          ...createDefaultAuxReturns().a,
          devices: [
            {
              id: 'dev-amp-aux-a',
              kind: 'wclap',
              name: 'Amp Aux',
              enabled: true,
              pluginId: 'space.rawchunks.amp',
              stateBase64: savedState65!,
              params: {},
            },
          ],
        },
      };

      await Promise.all([
        wclapHost.hydrateTracks(tracks, auxReturns),
        wclapHost.hydrateTracks(tracks, auxReturns),
      ]);

      // Concurrent hydrateTracks MUST deduplicate instantiate (2 unique devices -> exactly 2 calls, not 4!)
      expect(instantiateSpy).toHaveBeenCalledTimes(2);
      const remountedMaster = wclapHost.getInstance('dev-amp-master');
      const remountedAux = wclapHost.getInstance('dev-amp-aux-a');
      expect(remountedMaster?.stateBase64).toBe(savedState65);
      expect(remountedMaster?.params.get('0')).toBeCloseTo(6.5, 4);
      expect(remountedAux?.trackId).toBe('__aux_a__');
      expect(remountedAux?.params.get('0')).toBeCloseTo(6.5, 4);

      // 3. Updating stateBase64 on an ALREADY-MOUNTED instance applies cleanly via hydrateTracks!
      const updatedTracks: DAWTrack[] = [
        makeTrack('master', 'Master', {
          devices: [
            {
              id: 'dev-amp-master',
              kind: 'wclap',
              name: 'Amp',
              enabled: true,
              pluginId: 'space.rawchunks.amp',
              stateBase64: savedState82!,
              params: {},
            },
          ],
        }),
      ];
      await wclapHost.hydrateTracks(updatedTracks, auxReturns);
      expect(instantiateSpy).toHaveBeenCalledTimes(2);
      expect(wclapHost.getInstance('dev-amp-master')?.stateBase64).toBe(savedState82);
      expect(wclapHost.getInstance('dev-amp-master')?.params.get('0')).toBeCloseTo(12.0, 4);

      // 4. Named param keys map cleanly to numeric CLAP param IDs on stateBase64 restore
      const namedKeyManifest: PluginManifest = {
        ...ampManifestRaw!,
        wasmBytes: ampBytes.slice(0),
        params: ampManifestRaw!.params.map((p) =>
          p.id === 0 ? { ...p, key: 'inputGain' } : p,
        ),
      };
      const namedInst = await wclapHost.instantiate(
        namedKeyManifest,
        'vocals',
        'dev-amp-named',
        undefined,
        savedState65!,
      );
      expect(namedInst.params.get('inputGain')).toBeCloseTo(6.5, 4);

      setParamSpy.mockClear();
      const restored = await wclapHost.loadStateBase64('dev-amp-named', savedState82!);
      expect(restored?.inputGain).toBeCloseTo(12.0, 4);
      expect(namedInst.params.get('inputGain')).toBeCloseTo(12.0, 4);
      expect(setParamSpy).toHaveBeenCalledWith('vocals', 'dev-amp-named', 0, expect.closeTo(12.0, 4));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
