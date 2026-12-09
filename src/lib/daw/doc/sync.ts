/**
 * MoQ-over-WebTransport (`@moq/net` MoQ Lite) & Binary WebSocket Live Room Sync (`doc/sync.ts`)
 * - Fetches signed HS256 JWT room tickets from `POST /api/rooms/:songId/ticket`
 * - Prefers native QUIC `WebTransport` via `@moq/net` (`moq-lite-07/06/05`, `congestionControl: 'low-latency'`,
 *   with pinned `serverCertificateHashes` when connecting to the GKE `moq-relay`):
 *     - Publishes per-peer broadcast `peer/<id>` with stream tracks `loro` (CRDT keyframes + deltas) and
 *       `ctrl` (control + presence) plus native QUIC datagram track `opus` (low-latency stereo monitor frames)
 *     - Discovers and subscribes to all remote peer broadcasts announced in the room (`session/<songId>`)
 * - Falls back to binary `WebSocket` (`wsUrl`) on GKE `RoomHub` ONLY when WebTransport/QUIC is unavailable
 * - Enforces `viewer` read-only permissions (no publish origin), clean `kicked`/revoked termination
 *   (`SessionCode.Unauthorized`, zero reconnect loop), strict local-only outbound publishing (zero echo storm),
 *   live peer cursors, and exponential reconnect.
 */

import {
  Clock,
  Connection,
  Errors,
  Origin,
  Path,
  SessionCode,
  StreamCode,
  Time,
  type Announce,
  type Broadcast,
  type Datagram,
  type Group,
  type Track,
} from '@moq/net';
import { api } from '../../api/client';
import {
  base64ToBytes,
  bytesToBase64,
  hasPendingImports,
  hasSuccessfulImports,
  type DawDoc,
} from './index';

export type RoomRole = 'owner' | 'editor' | 'viewer';
export type TransportMode = 'webtransport' | 'websocket' | 'disconnected';
export type RoomConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'revoked'
  | 'error';

export const MOQ_FRAME_VERSION = 0x01;
export const MOQ_FRAME_LORO = 0x01;
export const MOQ_FRAME_OPUS = 0x02;
export const MOQ_FRAME_CONTROL = 0x03;

/** Typed binary WebSocket envelope prefixes for session sync & live audio frames. */
export const WS_FRAME_LORO = 0x01;
export const WS_FRAME_OPUS = 0x02;

export const MOQ_FLAG_NONE = 0x0000;
export const MOQ_FLAG_RELIABLE = 0x0001;
export const MOQ_FLAG_KEYFRAME = 0x0002;
export const MOQ_FLAG_CHUNKED = 0x0004;

export const MOQ_FRAME_HEADER_BYTES = 12;
export const MAX_LORO_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_LORO_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export const LORO_CHUNK_HEADER_BYTES = 12;
export const LORO_CHUNK_DATA_BYTES = MAX_LORO_FRAME_BYTES - LORO_CHUNK_HEADER_BYTES;
export const MAX_OPUS_DATAGRAM_BYTES = 4096;

export interface MoqFrame {
  version: number;
  kind: number;
  flags: number;
  seq: number;
  timestampMs: number;
  payload: Uint8Array;
}

export interface RoomPresence {
  peer: string;
  userAddress?: string;
  label: string;
  role: RoomRole;
  color?: string;
  playheadSec: number;
  selectedTrackId: string;
  selection?: { start: number; end: number } | null;
  playing?: boolean;
  bpm?: number;
  updatedAt: number;
}

export interface RoomTicketResponse {
  ticket: string;
  wsUrl?: string;
  moqUrl?: string;
  moqCertHash?: string;
  moqNamespace?: string;
  songId: string;
  userAddress?: string;
  role: RoomRole;
  expiresAt?: number;
  endpoints?: {
    sse?: string;
    ws?: string;
    moq?: string;
    updates?: string;
    snapshot?: string;
    presence?: string;
  };
}

export interface ConnectRoomOptions {
  songId: string;
  apiBase?: string;
  authHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  preferWebTransport?: boolean;
  webTransportTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export interface DirectConnectOptions {
  moqUrl?: string;
  moqCertHash?: string;
  moqNamespace?: string;
  songId?: string;
  snapshotUrl?: string;
  apiBase?: string;
  authHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  preferWebTransport?: boolean;
  webTransportTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export interface RoomConnectionInfo {
  songId: string;
  role: RoomRole;
  transport: TransportMode;
  ticket: string;
  moqUrl?: string;
  moqCertHash?: string;
  moqNamespace?: string;
  wsUrl?: string;
  expiresAt?: number;
}

export interface RoomStatusEvent {
  status: RoomConnectionStatus;
  transport: TransportMode;
  role: RoomRole;
  reason?: string;
}

interface MoqPeerSub {
  path: Path.Valid;
  peerKey: string;
  follow: Origin.Following;
  unwatch: () => void;
  stopTracks: () => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MOQ_VERSIONS = ['moq-lite-07', 'moq-lite-06', 'moq-lite-05'] as const;
const MOQ_PEER_PREFIX = 'peer';
const MOQ_TRACK_LORO = 'loro';
const MOQ_TRACK_CTRL = 'ctrl';
const MOQ_TRACK_OPUS = 'opus';
const MOQ_LORO_MAX_FRAMES_PER_GROUP = 48;
const MOQ_CTRL_MAX_FRAMES_PER_GROUP = 48;
const MOQ_LORO_MAX_AGE_SECS = 120;
const MOQ_CTRL_MAX_AGE_SECS = 15;

const REVOKED_CLOSE_CODES = new Set([1008, 4003, 4401, 4403]);
const PRESENCE_STALE_MS = 20_000;
const SNAPSHOT_PUBLISH_COOLDOWN_MS = 500;
const SNAPSHOT_REQUEST_COOLDOWN_MS = 400;
const MAX_PENDING_REBASE_BLOBS = 64;

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return s.slice(0, end);
}

function stripLeadingSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s.charCodeAt(start) === 47) start += 1;
  return s.slice(start);
}

function isHttpUrlString(s: string): boolean {
  const lower = s.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function isLoroMagicAt(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes.byteLength >= offset + 4 &&
    bytes[offset] === 0x6c &&
    bytes[offset + 1] === 0x6f &&
    bytes[offset + 2] === 0x72 &&
    bytes[offset + 3] === 0x6f
  );
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length !== 64) return null;
  for (let i = 0; i < 64; i += 1) {
    const c = clean.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return null;
  }
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Encodes a 12-byte big-endian MoQ binary frame.
 */
export function encodeMoqFrame(
  frame: Omit<MoqFrame, 'version'> & { version?: number },
): Uint8Array<ArrayBuffer> {
  const payload = frame.payload;
  const out = new Uint8Array(new ArrayBuffer(MOQ_FRAME_HEADER_BYTES + payload.byteLength));
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, frame.version ?? MOQ_FRAME_VERSION);
  view.setUint8(1, frame.kind & 0xff);
  view.setUint16(2, frame.flags & 0xffff, false);
  view.setUint32(4, frame.seq >>> 0, false);
  view.setUint32(8, frame.timestampMs >>> 0, false);
  out.set(payload, MOQ_FRAME_HEADER_BYTES);
  return out;
}

/**
 * Decodes a 12-byte big-endian MoQ binary frame. Returns `null` if invalid.
 */
export function decodeMoqFrame(raw: Uint8Array): MoqFrame | null {
  if (!(raw instanceof Uint8Array) || raw.byteLength < MOQ_FRAME_HEADER_BYTES) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint8(0);
  if (version !== MOQ_FRAME_VERSION) return null;
  const kind = view.getUint8(1);
  if (kind !== MOQ_FRAME_LORO && kind !== MOQ_FRAME_OPUS && kind !== MOQ_FRAME_CONTROL) {
    return null;
  }
  const flags = view.getUint16(2, false);
  const seq = view.getUint32(4, false);
  const timestampMs = view.getUint32(8, false);
  const payload = raw.slice(MOQ_FRAME_HEADER_BYTES);
  return { version, kind, flags, seq, timestampMs, payload };
}

export interface DecodedLoroChunk {
  transferId: number;
  chunkIndex: number;
  totalChunks: number;
  totalBytes: number;
  data: Uint8Array;
}

/**
 * Splits a Loro payload into 1 standard MoQ frame (when `<= maxFrameBytes`) or multiple
 * `MOQ_FLAG_CHUNKED` frames (when `> maxFrameBytes`, up to `MAX_LORO_SNAPSHOT_BYTES`),
 * keeping every single frame payload strictly within `MAX_LORO_FRAME_BYTES`.
 */
export function encodeChunkedMoqLoroFrames(
  payload: Uint8Array,
  opts: {
    isKeyframe: boolean;
    transferId: number;
    startSeq: number;
    timestampMs?: number;
    maxFrameBytes?: number;
  },
): MoqFrame[] {
  if (payload.byteLength === 0 || payload.byteLength > MAX_LORO_SNAPSHOT_BYTES) {
    return [];
  }
  const timestampMs = (opts.timestampMs ?? Date.now()) >>> 0;
  const maxFrameBytes = Math.max(
    LORO_CHUNK_HEADER_BYTES + 1,
    Math.min(MAX_LORO_FRAME_BYTES, Math.floor(opts.maxFrameBytes ?? MAX_LORO_FRAME_BYTES)),
  );
  const baseFlags = MOQ_FLAG_RELIABLE | (opts.isKeyframe ? MOQ_FLAG_KEYFRAME : MOQ_FLAG_NONE);

  if (payload.byteLength <= maxFrameBytes) {
    return [
      {
        version: MOQ_FRAME_VERSION,
        kind: MOQ_FRAME_LORO,
        flags: baseFlags,
        seq: opts.startSeq >>> 0,
        timestampMs,
        payload,
      },
    ];
  }

  const chunkDataCap = maxFrameBytes - LORO_CHUNK_HEADER_BYTES;
  const totalChunks = Math.ceil(payload.byteLength / chunkDataCap);
  if (totalChunks > 0xffff) return [];

  const frames: MoqFrame[] = [];
  const transferId = opts.transferId >>> 0;
  const flags = baseFlags | MOQ_FLAG_CHUNKED;
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const start = idx * chunkDataCap;
    const end = Math.min(payload.byteLength, start + chunkDataCap);
    const slice = payload.subarray(start, end);
    const body = new Uint8Array(LORO_CHUNK_HEADER_BYTES + slice.byteLength);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    view.setUint32(0, transferId, false);
    view.setUint16(4, idx, false);
    view.setUint16(6, totalChunks, false);
    view.setUint32(8, payload.byteLength >>> 0, false);
    body.set(slice, LORO_CHUNK_HEADER_BYTES);
    frames.push({
      version: MOQ_FRAME_VERSION,
      kind: MOQ_FRAME_LORO,
      flags,
      seq: (opts.startSeq + idx) >>> 0,
      timestampMs,
      payload: body,
    });
  }
  return frames;
}

export function decodeLoroChunkPayload(payload: Uint8Array): DecodedLoroChunk | null {
  if (!(payload instanceof Uint8Array) || payload.byteLength <= LORO_CHUNK_HEADER_BYTES) {
    return null;
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const transferId = view.getUint32(0, false);
  const chunkIndex = view.getUint16(4, false);
  const totalChunks = view.getUint16(6, false);
  const totalBytes = view.getUint32(8, false);
  if (
    totalChunks < 1 ||
    chunkIndex >= totalChunks ||
    totalBytes < 1 ||
    totalBytes > MAX_LORO_SNAPSHOT_BYTES
  ) {
    return null;
  }
  return {
    transferId,
    chunkIndex,
    totalChunks,
    totalBytes,
    data: payload.subarray(LORO_CHUNK_HEADER_BYTES),
  };
}

interface PendingLoroTransfer {
  totalChunks: number;
  totalBytes: number;
  isKeyframe: boolean;
  receivedCount: number;
  receivedBytes: number;
  parts: Array<Uint8Array | undefined>;
  updatedAt: number;
}

const MAX_INFLIGHT_LORO_TRANSFERS = 8;
const LORO_TRANSFER_TTL_MS = 30_000;

/**
 * Reassembles multi-part `MOQ_FLAG_CHUNKED` Loro snapshots/updates cleanly (tolerant of out-of-order
 * delivery, bounded in memory and transfer lifetime).
 */
export class LoroChunkAssembler {
  private transfers = new Map<number, PendingLoroTransfer>();

  public push(
    payload: Uint8Array,
    isKeyframe: boolean,
    nowMs = Date.now(),
  ): { bytes: Uint8Array; isKeyframe: boolean } | null {
    const chunk = decodeLoroChunkPayload(payload);
    if (!chunk) return null;

    this.prune(nowMs);

    let entry = this.transfers.get(chunk.transferId);
    if (!entry) {
      if (this.transfers.size >= MAX_INFLIGHT_LORO_TRANSFERS) {
        const oldestKey = this.transfers.keys().next().value;
        if (oldestKey !== undefined) this.transfers.delete(oldestKey);
      }
      entry = {
        totalChunks: chunk.totalChunks,
        totalBytes: chunk.totalBytes,
        isKeyframe,
        receivedCount: 0,
        receivedBytes: 0,
        parts: new Array<Uint8Array | undefined>(chunk.totalChunks),
        updatedAt: nowMs,
      };
      this.transfers.set(chunk.transferId, entry);
    } else if (
      entry.totalChunks !== chunk.totalChunks ||
      entry.totalBytes !== chunk.totalBytes
    ) {
      this.transfers.delete(chunk.transferId);
      return null;
    }

    entry.updatedAt = nowMs;
    if (isKeyframe) entry.isKeyframe = true;
    if (!entry.parts[chunk.chunkIndex]) {
      if (entry.receivedBytes + chunk.data.byteLength > entry.totalBytes) {
        this.transfers.delete(chunk.transferId);
        return null;
      }
      entry.parts[chunk.chunkIndex] = new Uint8Array(chunk.data);
      entry.receivedCount += 1;
      entry.receivedBytes += chunk.data.byteLength;
    }

    if (entry.receivedCount < entry.totalChunks) {
      return null;
    }

    this.transfers.delete(chunk.transferId);
    if (entry.receivedBytes !== entry.totalBytes) {
      return null;
    }
    const assembled = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (let i = 0; i < entry.totalChunks; i += 1) {
      const part = entry.parts[i];
      if (!part) return null;
      assembled.set(part, offset);
      offset += part.byteLength;
    }
    return { bytes: assembled, isKeyframe: entry.isKeyframe };
  }

  public clear(): void {
    this.transfers.clear();
  }

  private prune(nowMs: number): void {
    for (const [id, entry] of this.transfers.entries()) {
      if (nowMs - entry.updatedAt > LORO_TRANSFER_TTL_MS) {
        this.transfers.delete(id);
      }
    }
  }
}

/**
 * Wraps an encoded MoQ frame with a 4-byte u32 BE length prefix for reliable byte streams.
 */
export function encodeLengthPrefixedMoqFrame(
  frame: Omit<MoqFrame, 'version'> & { version?: number },
): Uint8Array {
  const encoded = encodeMoqFrame(frame);
  const out = new Uint8Array(4 + encoded.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, encoded.byteLength, false);
  out.set(encoded, 4);
  return out;
}

/**
 * Parses zero or more length-prefixed MoQ frames from an incremental byte stream chunk.
 */
export function decodeLengthPrefixedMoqFrames(
  chunk: Uint8Array,
  remainder: Uint8Array = new Uint8Array(0),
): { frames: MoqFrame[]; remainder: Uint8Array } {
  const combined =
    remainder.byteLength > 0
      ? (() => {
          const merged = new Uint8Array(remainder.byteLength + chunk.byteLength);
          merged.set(remainder, 0);
          merged.set(chunk, remainder.byteLength);
          return merged;
        })()
      : chunk;

  const frames: MoqFrame[] = [];
  let offset = 0;

  while (offset + 4 <= combined.byteLength) {
    const view = new DataView(combined.buffer, combined.byteOffset + offset, 4);
    const frameLen = view.getUint32(0, false);
    if (frameLen < MOQ_FRAME_HEADER_BYTES || frameLen > MAX_LORO_FRAME_BYTES + MOQ_FRAME_HEADER_BYTES) {
      // Fallback: treat unframed raw MoQ packet cleanly if single-shot message
      const direct = decodeMoqFrame(combined.subarray(offset));
      if (direct) {
        frames.push(direct);
        return { frames, remainder: new Uint8Array(0) };
      }
      return { frames, remainder: new Uint8Array(0) };
    }
    if (offset + 4 + frameLen > combined.byteLength) {
      break;
    }
    const slice = combined.subarray(offset + 4, offset + 4 + frameLen);
    const parsed = decodeMoqFrame(slice);
    if (parsed) frames.push(parsed);
    offset += 4 + frameLen;
  }

  return {
    frames,
    remainder: offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0),
  };
}

function resolveBaseOrigin(apiBase?: string): string {
  const trimmed = apiBase?.trim();
  if (trimmed && isHttpUrlString(trimmed)) {
    return stripTrailingSlashes(trimmed);
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  if (api.baseUrl && isHttpUrlString(api.baseUrl)) {
    return stripTrailingSlashes(api.baseUrl);
  }
  return 'https://api.rawchunks.space';
}

function buildWebSocketUrl(
  rawWsUrl: string,
  ticket: string,
  clientId: string,
  sinceSeq: number,
  apiBase?: string,
): string {
  const baseOrigin = resolveBaseOrigin(apiBase);
  const url = new URL(rawWsUrl, baseOrigin);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (ticket && !url.searchParams.get('ticket')) {
    url.searchParams.set('ticket', ticket);
  }
  if (clientId) url.searchParams.set('clientId', clientId);
  if (sinceSeq > 0) url.searchParams.set('since', String(sinceSeq));
  return url.toString();
}

function sanitizeMoqSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'peer';
  let out = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '/' || ch === '\\' || ch === '*') {
      out += '-';
    } else {
      out += ch;
    }
  }
  return out === '.' || out === '..' ? `p-${out.length}` : out;
}

function buildMoqSessionUrl(moqUrl: string, moqNamespace: string): URL {
  const cleanBase = stripTrailingSlashes(moqUrl.trim());
  const cleanNs = stripLeadingSlashes(moqNamespace.trim());
  const parsed = new URL(cleanBase);
  const basePath = stripTrailingSlashes(parsed.pathname);
  if (cleanNs && basePath !== `/${cleanNs}` && !basePath.endsWith(`/${cleanNs}`)) {
    parsed.pathname = basePath ? `${basePath}/${cleanNs}` : `/${cleanNs}`;
  }
  // Credential is passed via `@moq/net` `tokens` so both `?jwt=` (lite-05/06) and SETUP token (lite-07) carry it.
  parsed.searchParams.delete('jwt');
  return parsed;
}

export function isMoqAuthRevokedError(err: unknown): boolean {
  if (err instanceof Errors.Session) {
    if (err.code === SessionCode.Unauthorized || err.code === SessionCode.MalformedAuthToken) {
      return true;
    }
    const msg = (err.message || '').toLowerCase();
    if (
      msg.includes('unauthorized') ||
      msg.includes('revoked') ||
      msg.includes('refused') ||
      (err.code === SessionCode.Internal && msg.includes('announce stream failed'))
    ) {
      return true;
    }
  }
  if (err instanceof Errors.Stream) {
    if (err.code === StreamCode.Unauthorized) {
      return true;
    }
    const msg = (err.message || '').toLowerCase();
    if (msg.includes('unauthorized') || msg.includes('revoked') || msg.includes('refused')) {
      return true;
    }
  }
  if (err instanceof Error) {
    const msg = (err.message || '').toLowerCase();
    if (
      msg.includes('unauthorized') ||
      msg.includes('announce stream failed') ||
      msg.includes('session revoked') ||
      msg.includes('access revoked')
    ) {
      return true;
    }
  }
  return false;
}

function isExpectedMoqStreamEnd(err: unknown): boolean {
  if (err instanceof Errors.Stream) {
    return (
      err.code === StreamCode.Cancel ||
      err.code === StreamCode.SessionClosed ||
      err.code === StreamCode.GoingAway ||
      err.code === StreamCode.NotFound
    );
  }
  return err instanceof Errors.Session && err.code === SessionCode.Cancel;
}

function normalizeCursorPresence(raw: Record<string, unknown>, fallbackRole: RoomRole = 'editor'): RoomPresence | null {
  const peer = String(raw.peer ?? raw.clientId ?? raw.userAddress ?? '').trim();
  if (!peer) return null;
  const roleRaw = raw.role;
  const role: RoomRole = roleRaw === 'owner' || roleRaw === 'viewer' ? roleRaw : fallbackRole;
  const userAddress = typeof raw.userAddress === 'string' ? raw.userAddress : undefined;
  const label = String(
    raw.label ??
      raw.displayName ??
      (userAddress ? `${userAddress.slice(0, 6)}…${userAddress.slice(-4)}` : peer.slice(0, 10)),
  );
  const playheadRaw = Number(raw.playheadSec ?? raw.cursorSec ?? 0);
  const selectionRaw =
    raw.selection && typeof raw.selection === 'object'
      ? (raw.selection as { start?: unknown; end?: unknown })
      : null;
  const selection =
    selectionRaw && Number.isFinite(Number(selectionRaw.start)) && Number.isFinite(Number(selectionRaw.end))
      ? { start: Number(selectionRaw.start), end: Number(selectionRaw.end) }
      : null;
  return {
    peer,
    ...(userAddress ? { userAddress } : {}),
    label,
    role,
    ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
    playheadSec: Number.isFinite(playheadRaw) ? Math.max(0, playheadRaw) : 0,
    selectedTrackId: String(raw.selectedTrackId ?? raw.trackId ?? 'master'),
    selection,
    ...(typeof raw.playing === 'boolean' ? { playing: raw.playing } : {}),
    ...(typeof raw.bpm === 'number' && Number.isFinite(raw.bpm) ? { bpm: raw.bpm } : {}),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

export interface RoomMessage {
  type: 'ops' | 'presence' | 'sync_req' | 'sync_res' | 'ack';
  peer: string;
  ops?: CrdtOp[];
  frontier?: Record<string, number>;
  presence?: RoomPresence;
}

export class RoomSync {
  private ws: WebSocket | null = null;
  private unsubDoc: (() => void) | null = null;
  private presence = new Map<string, RoomPresence>();
  private presenceListeners = new Set<(peers: RoomPresence[]) => void>();
  private pendingOps: CrdtOp[] = [];
  private role: RoomRole = 'editor';

  constructor(private readonly doc: DawDoc) {}

  public connect(wsUrl: string, token: string, role: RoomRole = 'editor'): void {
    this.disconnect();
    this.role = role;
    if (typeof WebSocket === 'undefined') return;

    const url = new URL(wsUrl, typeof window !== 'undefined' ? window.location.href : 'https://api.rawchunks.space');
    url.searchParams.set('token', token);
    const socket = new WebSocket(url.toString());
    this.ws = socket;

    this.unsubDoc = this.doc.subscribe((ops) => {
      if (this.role === 'viewer') return;
      const localOps = ops.filter((op) => op.clock.peer === this.doc.peer);
      if (localOps.length === 0) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({ type: 'ops', peer: this.doc.peer, ops: localOps });
      } else {
        this.pendingOps.push(...localOps);
      }
    });

    socket.onopen = () => {
      this.send({ type: 'sync_req', peer: this.doc.peer, frontier: this.doc.getFrontier() });
      if (this.role !== 'viewer' && this.pendingOps.length > 0) {
        const queued = this.pendingOps.splice(0);
        this.send({ type: 'ops', peer: this.doc.peer, ops: queued });
      }
    };

    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as RoomMessage;
        if (!msg || msg.peer === this.doc.peer) return;
        if ((msg.type === 'ops' || msg.type === 'sync_res') && Array.isArray(msg.ops)) {
          this.doc.importUpdates(msg.ops);
        } else if (msg.type === 'sync_req') {
          const delta = this.doc.exportUpdates(msg.frontier);
          if (delta.length > 0) {
            this.send({ type: 'sync_res', peer: this.doc.peer, ops: delta });
          }
        } else if (msg.type === 'presence' && msg.presence) {
          this.presence.set(msg.presence.peer, msg.presence);
          this.emitPresence();
        }
      } catch {}
    };
  }

  public broadcastPresence(label: string, playheadSec: number, selectedTrackId: string): void {
    const info: RoomPresence = {
      peer: this.doc.peer,
      label,
      role: this.role,
      playheadSec,
      selectedTrackId,
      updatedAt: Date.now(),
    };
    this.send({ type: 'presence', peer: this.doc.peer, presence: info });
  }

  public onPresence(listener: (peers: RoomPresence[]) => void): () => void {
    this.presenceListeners.add(listener);
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  private emitPresence(): void {
    const now = Date.now();
    for (const [peer, info] of this.presence.entries()) {
      if (now - info.updatedAt > 15_000) this.presence.delete(peer);
    }
    const list = Array.from(this.presence.values());
    for (const listener of this.presenceListeners) {
      try {
        listener(list);
      } catch {}
    }
  }

  private send(msg: RoomMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(msg));
    } catch {}
  }

  public disconnect(): void {
    this.unsubDoc?.();
    this.unsubDoc = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.presence.clear();
  }
}
