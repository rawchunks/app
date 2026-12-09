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

export class RoomSync {
  private ws: WebSocket | null = null;
  private moqSession: Connection.Session | null = null;
  private moqConnectAbort: AbortController | null = null;
  private moqPublishOrigin: Origin.Producer | null = null;
  private moqConsumeOrigin: Origin.Producer | null = null;
  private moqSelfRoute: Origin.Route | null = null;
  private moqAnnounced: Announce.Consumer | null = null;
  private moqPeerSubs = new Map<Path.Valid, MoqPeerSub>();
  private moqLoroTrack: Track.Producer | null = null;
  private moqCtrlTrack: Track.Producer | null = null;
  private moqOpusTrack: Datagram.Producer | null = null;
  private moqLoroGroup: Group.Producer | null = null;
  private moqLoroGroupKey = 0n;
  private moqLoroGroupFrames = 0;
  private moqCtrlGroup: Group.Producer | null = null;
  private moqCtrlGroupKey = 0n;
  private moqCtrlGroupFrames = 0;
  private moqOpusSeq = 0n;
  private unsubLocal: (() => void) | null = null;

  private presence = new Map<string, RoomPresence>();
  private presenceListeners = new Set<(peers: RoomPresence[]) => void>();
  private opusListeners = new Set<(frame: MoqFrame) => void>();
  private statusListeners = new Set<(evt: RoomStatusEvent) => void>();
  private revokedListeners = new Set<(reason: string) => void>();

  private pendingUpdates: Uint8Array[] = [];
  private role: RoomRole = 'editor';
  private transportMode: TransportMode = 'disconnected';
  private status: RoomConnectionStatus = 'disconnected';
  private songId: string | null = null;
  private lastSeq = 0;
  private outboundSeq = 0;
  private outboundTransferId = 0;
  private chunkAssembler = new LoroChunkAssembler();
  private revoked = false;
  private closedManually = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectGen = 0;
  private wtConnectedAtMs = 0;
  private wtConsecutiveFailures = 0;
  private lastSnapshotPublishedAtMs = 0;
  private lastPendingSnapshotRequestAtMs = 0;
  private joinSnapshotInFlight = false;
  private joinSnapshotSentAtMs = 0;
  private viewerSnapshotInFlight = false;
  private hasAppliedRemoteState = false;
  private publishedInitialSnapshot = false;
  private roomEmptyAwaitingSeed = false;
  private pendingBlobsForRebase: Uint8Array[] = [];

  private lastConnectConfig: {
    wsUrl?: string;
    moqUrl?: string;
    moqCertHash?: string;
    moqNamespace?: string;
    snapshotUrl?: string;
    ticket: string;
    role: RoomRole;
    songId?: string;
    apiBase?: string;
    authHeaders?: Record<string, string>;
    fetchImpl?: typeof fetch;
    preferWebTransport: boolean;
    webTransportTimeoutMs: number;
    reconnectBaseMs: number;
    reconnectMaxMs: number;
  } | null = null;

  constructor(private readonly doc: DawDoc) {}

  public getTransportMode(): TransportMode {
    return this.transportMode;
  }

  public getMoqVersion(): string | null {
    return this.moqSession?.version ?? null;
  }

  public getStatus(): RoomConnectionStatus {
    return this.status;
  }

  public getRole(): RoomRole {
    return this.role;
  }

  public getSongId(): string | null {
    return this.songId;
  }

  public getPresence(): RoomPresence[] {
    this.pruneStalePresence();
    return Array.from(this.presence.values());
  }

  public isConnected(): boolean {
    return this.status === 'connected' && this.transportMode !== 'disconnected';
  }

  public hasReceivedRemoteState(): boolean {
    return this.hasAppliedRemoteState;
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  /**
   * Publishes a full room snapshot if this peer joined an empty room before local state was populated.
   */
  public async seedIfRoomEmpty(): Promise<boolean> {
    if (!this.roomEmptyAwaitingSeed || this.role === 'viewer' || this.revoked || !this.isConnected()) {
      return false;
    }
    if (!this.doc.hasOps()) return false;
    return this.publishFullSnapshotThrottled('deferred-empty-room-seed');
  }

  public onPresence(listener: (peers: RoomPresence[]) => void): () => void {
    this.presenceListeners.add(listener);
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  public onOpusFrame(listener: (frame: MoqFrame) => void): () => void {
    this.opusListeners.add(listener);
    return () => {
      this.opusListeners.delete(listener);
    };
  }

  public onStatus(listener: (evt: RoomStatusEvent) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public onRevoked(listener: (reason: string) => void): () => void {
    this.revokedListeners.add(listener);
    return () => {
      this.revokedListeners.delete(listener);
    };
  }

  private setStatus(status: RoomConnectionStatus, reason?: string): void {
    this.status = status;
    const evt: RoomStatusEvent = {
      status,
      transport: this.transportMode,
      role: this.role,
      ...(reason ? { reason } : {}),
    };
    for (const listener of this.statusListeners) {
      try {
        listener(evt);
      } catch (err) {
        console.warn('[room-sync] status listener error:', err);
      }
    }
  }

  private pruneStalePresence(): void {
    const now = Date.now();
    for (const [peer, info] of this.presence.entries()) {
      if (now - info.updatedAt > PRESENCE_STALE_MS) {
        this.presence.delete(peer);
      }
    }
  }

  private emitPresence(): void {
    this.pruneStalePresence();
    const list = Array.from(this.presence.values());
    for (const listener of this.presenceListeners) {
      try {
        listener(list);
      } catch (err) {
        console.warn('[room-sync] presence listener error:', err);
      }
    }
  }

  private handleRevoked(reason = 'Session access revoked'): void {
    if (this.revoked) return;
    this.revoked = true;
    this.clearReconnectTimer();
    this.teardownTransports();
    this.transportMode = 'disconnected';
    this.setStatus('revoked', reason);
    for (const listener of this.revokedListeners) {
      try {
        listener(reason);
      } catch (err) {
        console.warn('[room-sync] revoked listener error:', err);
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private bindDocSubscription(): void {
    if (this.unsubLocal) return;
    // Strictly local deltas ONLY — remote `importLoroBytes` NEVER fires `subscribeLocalUpdates`.
    this.unsubLocal = this.doc.subscribeLocalUpdates((bytes) => {
      if (this.role === 'viewer' || this.revoked || bytes.byteLength === 0) return;
      void this.sendLoroUpdate(bytes);
    });
  }

  /**
   * Requests a signed room ticket from `POST /api/rooms/:songId/ticket` and connects
   * using MoQ-over-WebTransport first, seamlessly falling back to binary WebSocket.
   */
  public async connectRoom(opts: ConnectRoomOptions): Promise<RoomConnectionInfo> {
    const cleanSongId = opts.songId.trim();
    if (!cleanSongId) {
      throw new Error('Session ID is required to join a live room');
    }

    const ticketPath = `/api/rooms/${encodeURIComponent(cleanSongId)}/ticket`;
    let res: Response;
    if (opts.fetchImpl) {
      const target = opts.apiBase
        ? `${stripTrailingSlashes(opts.apiBase.trim())}${ticketPath}`
        : ticketPath;
      res = await opts.fetchImpl(target, {
        method: 'POST',
        headers: {
          ...(opts.authHeaders ?? {}),
        },
      });
    } else {
      res = await api.fetch(ticketPath, {
        method: 'POST',
        ...(opts.authHeaders ? { headers: opts.authHeaders } : {}),
      });
    }

    const payload = (await res.json().catch((err) => {
      console.warn('[room-sync] non-JSON room ticket response:', err);
      return {};
    })) as Partial<RoomTicketResponse> & {
      error?: string;
    };
    if (!res.ok || !payload.ticket) {
      throw new Error(payload.error || 'Could not join live session');
    }

    const role: RoomRole =
      payload.role === 'owner' || payload.role === 'viewer' ? payload.role : 'editor';
    const wsUrl = payload.wsUrl || payload.endpoints?.ws || `/api/rooms/${encodeURIComponent(cleanSongId)}/ws`;
    const moqUrl = payload.moqUrl;
    const moqCertHash =
      typeof payload.moqCertHash === 'string' && payload.moqCertHash.trim()
        ? payload.moqCertHash.trim()
        : undefined;
    const moqNamespace = payload.moqNamespace || `session/${cleanSongId}`;

    await this.connect(wsUrl, payload.ticket, role, {
      moqUrl,
      moqCertHash,
      moqNamespace,
      songId: cleanSongId,
      snapshotUrl: payload.endpoints?.snapshot,
      apiBase: opts.apiBase,
      authHeaders: opts.authHeaders,
      fetchImpl: opts.fetchImpl,
      preferWebTransport: opts.preferWebTransport ?? true,
      webTransportTimeoutMs: opts.webTransportTimeoutMs,
      reconnectBaseMs: opts.reconnectBaseMs,
      reconnectMaxMs: opts.reconnectMaxMs,
    });

    return {
      songId: cleanSongId,
      role,
      transport: this.transportMode,
      ticket: payload.ticket,
      moqUrl,
      moqCertHash,
      moqNamespace,
      wsUrl,
      expiresAt: payload.expiresAt,
    };
  }

  /**
   * Connects directly with a signed room ticket, attempting WebTransport MoQ first (when `moqUrl` is
   * provided and supported by the runtime) and falling back seamlessly to binary WebSocket.
   */
  public async connect(
    wsUrl: string,
    token: string,
    role: RoomRole = 'editor',
    opts?: DirectConnectOptions,
  ): Promise<void> {
    this.disconnect();
    this.closedManually = false;
    this.revoked = false;
    this.reconnectAttempt = 0;
    this.wtConsecutiveFailures = 0;
    this.wtConnectedAtMs = 0;
    this.lastSeq = 0;
    this.lastSnapshotPublishedAtMs = 0;
    this.lastPendingSnapshotRequestAtMs = 0;
    this.joinSnapshotInFlight = false;
    this.joinSnapshotSentAtMs = 0;
    this.viewerSnapshotInFlight = false;
    this.hasAppliedRemoteState = false;
    this.publishedInitialSnapshot = false;
    this.roomEmptyAwaitingSeed = false;
    this.pendingBlobsForRebase = [];
    this.role = role;
    this.songId = opts?.songId ?? null;
    this.lastConnectConfig = {
      wsUrl,
      moqUrl: opts?.moqUrl,
      moqCertHash: opts?.moqCertHash,
      moqNamespace: opts?.moqNamespace,
      snapshotUrl: opts?.snapshotUrl,
      ticket: token,
      role,
      songId: opts?.songId,
      apiBase: opts?.apiBase,
      authHeaders: opts?.authHeaders,
      fetchImpl: opts?.fetchImpl,
      preferWebTransport: opts?.preferWebTransport ?? true,
      webTransportTimeoutMs: opts?.webTransportTimeoutMs ?? 4500,
      reconnectBaseMs: opts?.reconnectBaseMs ?? 1000,
      reconnectMaxMs: opts?.reconnectMaxMs ?? 30_000,
    };

    this.bindDocSubscription();
    await this.establishTransport();
  }

  private async establishTransport(): Promise<void> {
    const cfg = this.lastConnectConfig;
    if (!cfg || this.closedManually || this.revoked) return;
    const gen = ++this.connectGen;
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    if (cfg.preferWebTransport && cfg.moqUrl) {
      const ok = await this.tryConnectWebTransport(cfg, gen);
      if (ok) {
        this.reconnectAttempt = 0;
        return;
      }
      if (this.closedManually || this.revoked || gen !== this.connectGen) return;
    }

    if (cfg.wsUrl) {
      await this.connectWebSocket(cfg, gen);
    } else {
      this.transportMode = 'disconnected';
      this.setStatus('error', 'No live transport endpoint available');
    }
  }

  private async tryConnectWebTransport(
    cfg: NonNullable<RoomSync['lastConnectConfig']>,
    gen: number,
  ): Promise<boolean> {
    if (!cfg.moqUrl || !Connection.isWebTransportSupported()) return false;

    const sessionUrl = buildMoqSessionUrl(
      cfg.moqUrl,
      cfg.moqNamespace || (cfg.songId ? `session/${cfg.songId}` : 'session'),
    );
    const timeoutMs = Math.max(250, cfg.webTransportTimeoutMs);
    const abortController = new AbortController();
    this.moqConnectAbort = abortController;

    const canPublish = cfg.role !== 'viewer';
    const selfBroadcastPath = Path.from(MOQ_PEER_PREFIX, sanitizeMoqSegment(this.doc.peer));
    const consumeOrigin = new Origin.Producer();
    let publishOrigin: Origin.Producer | null = null;
    let selfRoute: Origin.Route | null = null;
    let loroTrack: Track.Producer | null = null;
    let ctrlTrack: Track.Producer | null = null;
    let opusTrack: Datagram.Producer | null = null;
    let session: Connection.Session | null = null;

    try {
      if (canPublish) {
        publishOrigin = new Origin.Producer();
        selfRoute = publishOrigin.route(selfBroadcastPath, { hidden: true });
        loroTrack =
          selfRoute.broadcast.createTrack(MOQ_TRACK_LORO, {
            maxAge: Clock.Duration.secs(MOQ_LORO_MAX_AGE_SECS),
            priority: 10,
          }) ?? null;
        ctrlTrack =
          selfRoute.broadcast.createTrack(MOQ_TRACK_CTRL, {
            maxAge: Clock.Duration.secs(MOQ_CTRL_MAX_AGE_SECS),
            priority: 5,
          }) ?? null;
        opusTrack =
          selfRoute.broadcast.createDatagrams(MOQ_TRACK_OPUS, {
            timescale: null,
            priority: 20,
          }) ?? null;
        selfRoute.announce();
      }

      const wtOptions: Connection.WebTransportProps = {
        enabled: true,
        congestionControl: 'low-latency',
      };
      if (cfg.moqCertHash) {
        const hashBytes = hexToBytes(cfg.moqCertHash);
        if (hashBytes) {
          wtOptions.serverCertificateHashes = [{ algorithm: 'sha-256', value: hashBytes }];
        }
      }

      const dialStartedAt = Date.now();
      session = await Connection.connect({
        url: sessionUrl,
        tokens: cfg.ticket ? [cfg.ticket] : [],
        versions: MOQ_VERSIONS,
        ...(publishOrigin ? { publish: publishOrigin.consume() } : {}),
        consume: consumeOrigin,
        webtransport: wtOptions,
        websocket: { enabled: false },
        timeout: Clock.Duration.millis(timeoutMs),
        signal: abortController.signal,
      });

      if (session.transport !== 'webtransport') {
        throw new Error(`Expected WebTransport session, negotiated ${session.transport}`);
      }

      // Wait for relay SETUP confirmation (or immediate session close/revocation) before marking connected
      const remainingMs = Math.max(250, timeoutMs - (Date.now() - dialStartedAt));
      let setupTimer: ReturnType<typeof setTimeout> | null = null;
      const setupOutcome = await Promise.race([
        session.peerImplementation.then(() => 'ready' as const),
        session.closed.then((closeErr) => ({ closed: closeErr })),
        new Promise<'timeout'>((resolve) => {
          setupTimer = setTimeout(() => resolve('timeout'), remainingMs);
          if (typeof (setupTimer as unknown as { unref?: () => void }).unref === 'function') {
            (setupTimer as unknown as { unref: () => void }).unref();
          }
        }),
      ]);
      if (setupTimer !== null) {
        clearTimeout(setupTimer);
      }

      if (setupOutcome !== 'ready') {
        if (typeof setupOutcome === 'object' && 'closed' in setupOutcome) {
          if (isMoqAuthRevokedError(setupOutcome.closed)) {
            this.cleanupMoqResources(session, null, publishOrigin, selfRoute, consumeOrigin);
            this.handleRevoked(setupOutcome.closed?.message || 'Session access revoked');
            return false;
          }
          throw setupOutcome.closed ?? new Error('MoQ session closed during SETUP');
        }
        throw new Error('MoQ SETUP handshake timed out');
      }

      if (this.closedManually || this.revoked || gen !== this.connectGen) {
        this.cleanupMoqResources(session, null, publishOrigin, selfRoute, consumeOrigin);
        return false;
      }

      this.moqConnectAbort = null;
      this.moqSession = session;
      this.moqPublishOrigin = publishOrigin;
      this.moqConsumeOrigin = consumeOrigin;
      this.moqSelfRoute = selfRoute;
      this.moqLoroTrack = loroTrack;
      this.moqCtrlTrack = ctrlTrack;
      this.moqOpusTrack = opusTrack;
      this.moqLoroGroup = null;
      this.moqLoroGroupKey = 0n;
      this.moqLoroGroupFrames = 0;
      this.moqCtrlGroup = null;
      this.moqCtrlGroupKey = 0n;
      this.moqCtrlGroupFrames = 0;
      this.moqOpusSeq = 0n;
      this.wtConnectedAtMs = Date.now();
      this.wtConsecutiveFailures = 0;

      this.transportMode = 'webtransport';
      this.setStatus('connected');

      // Watch peer announcements under `peer/*` in this room namespace
      const announced = consumeOrigin.announced(Path.from(MOQ_PEER_PREFIX));
      this.moqAnnounced = announced;
      this.pumpMoqAnnouncements(consumeOrigin, announced, selfBroadcastPath, gen);

      void session.draining.then(() => {
        if (gen === this.connectGen && !this.closedManually && !this.revoked) {
          this.teardownTransports();
          this.transportMode = 'disconnected';
          this.scheduleReconnect();
        }
      });

      void session.closed.then((closeErr) => {
        if (gen !== this.connectGen || this.closedManually || this.revoked) return;
        if (isMoqAuthRevokedError(closeErr)) {
          this.handleRevoked(closeErr?.message || 'Session access revoked');
          return;
        }
        const elapsedMs = Date.now() - this.wtConnectedAtMs;
        if (elapsedMs < 2000) {
          this.wtConsecutiveFailures += 1;
          if (cfg.wsUrl && this.wtConsecutiveFailures >= 2) {
            cfg.preferWebTransport = false;
          }
        } else {
          this.wtConsecutiveFailures = 0;
        }
        if (closeErr) {
          console.warn('[room-sync] MoQ WebTransport session closed:', closeErr);
        }
        this.teardownTransports();
        this.transportMode = 'disconnected';
        this.scheduleReconnect();
      });

      // Publish control hello + request snapshot for publishers, or bootstrap snapshot via HTTP for read-only viewers
      if (canPublish) {
        await this.sendControl({
          type: 'hello',
          peer: this.doc.peer,
          role: this.role,
          since: this.lastSeq,
        });
        this.joinSnapshotInFlight = true;
        this.joinSnapshotSentAtMs = Date.now();
        await this.sendControl({
          type: 'get_snapshot',
          peer: this.doc.peer,
        });
        await this.flushPendingUpdates();
      } else {
        this.joinSnapshotInFlight = true;
        this.joinSnapshotSentAtMs = Date.now();
        await this.bootstrapViewerSnapshot(gen, 'viewer-join');
      }

      return true;
    } catch (err) {
      if (this.moqConnectAbort === abortController) {
        this.moqConnectAbort = null;
      }
      this.cleanupMoqResources(session, null, publishOrigin, selfRoute, consumeOrigin);
      if (isMoqAuthRevokedError(err)) {
        this.handleRevoked(err instanceof Error ? err.message : 'Session access revoked');
        return false;
      }
      console.warn('[room-sync] MoQ WebTransport connect failed; falling back:', err);
      this.wtConsecutiveFailures += 1;
      if (cfg.wsUrl && this.wtConsecutiveFailures >= 2) {
        cfg.preferWebTransport = false;
      }
      return false;
    }
  }

  private cleanupMoqResources(
    session: Connection.Session | null,
    announced: Announce.Consumer | null,
    publishOrigin: Origin.Producer | null,
    selfRoute: Origin.Route | null,
    consumeOrigin: Origin.Producer | null,
  ): void {
    try {
      announced?.close();
    } catch (err) {
      console.warn('[room-sync] error closing MoQ announce stream:', err);
    }
    try {
      selfRoute?.close();
    } catch (err) {
      console.warn('[room-sync] error closing MoQ self route:', err);
    }
    try {
      publishOrigin?.close();
    } catch (err) {
      console.warn('[room-sync] error closing MoQ publish origin:', err);
    }
    try {
      consumeOrigin?.close();
    } catch (err) {
      console.warn('[room-sync] error closing MoQ consume origin:', err);
    }
    try {
      session?.abort();
    } catch (err) {
      console.warn('[room-sync] error aborting MoQ session:', err);
    }
  }

  private pumpMoqAnnouncements(
    consumeOrigin: Origin.Producer,
    announced: Announce.Consumer,
    selfBroadcastPath: Path.Valid,
    gen: number,
  ): void {
    let initialSyncHandled = false;
    const onInitialSynced = () => {
      if (initialSyncHandled || gen !== this.connectGen || this.closedManually || this.revoked) return;
      initialSyncHandled = true;
      this.joinSnapshotInFlight = false;
      if (this.moqPeerSubs.size === 0 && this.role !== 'viewer') {
        if (this.doc.hasOps()) {
          void this.publishFullSnapshotThrottled('moq-empty-room-seed');
        } else {
          this.roomEmptyAwaitingSeed = true;
        }
      }
    };

    const unsubSynced = announced.synced.subscribe((isSynced) => {
      if (isSynced) onInitialSynced();
    });
    if (announced.synced.peek()) {
      onInitialSynced();
    }

    void (async () => {
      try {
        for (;;) {
          const event = await announced.next();
          if (!event || gen !== this.connectGen || this.closedManually || this.revoked) break;
          if (event.prefix === selfBroadcastPath) continue;
          if (event.kind === 'present') {
            this.attachMoqPeer(consumeOrigin, event.prefix, gen);
          } else if (event.kind === 'absent') {
            this.detachMoqPeer(event.prefix);
          }
        }
      } catch (err) {
        if (gen === this.connectGen && !this.closedManually && !this.revoked) {
          if (isMoqAuthRevokedError(err)) {
            this.handleRevoked(err instanceof Error ? err.message : 'Session access revoked');
          } else if (!isExpectedMoqStreamEnd(err)) {
            console.warn('[room-sync] MoQ announcement stream ended unexpectedly:', err);
          }
        }
      } finally {
        unsubSynced();
      }
    })();
  }

  private attachMoqPeer(consumeOrigin: Origin.Producer, broadcastPath: Path.Valid, gen: number): void {
    if (this.moqPeerSubs.has(broadcastPath)) return;
    const stripped = Path.stripPrefix(Path.from(MOQ_PEER_PREFIX), broadcastPath);
    const peerKey = stripped ? String(stripped) : String(broadcastPath);
    const follow = consumeOrigin.follow(broadcastPath);
    let currentStop: (() => void) | null = null;
    const stopTracks = () => {
      currentStop?.();
      currentStop = null;
    };

    const unwatch = follow.active.watch((bc: Broadcast.Consumer | undefined) => {
      stopTracks();
      if (
        !bc ||
        gen !== this.connectGen ||
        this.closedManually ||
        this.revoked ||
        !this.moqPeerSubs.has(broadcastPath)
      ) {
        return;
      }

      let stopped = false;
      const isStopped = () => stopped || gen !== this.connectGen || this.closedManually || this.revoked;

      const loroSub = bc
        .track(MOQ_TRACK_LORO)
        .subscribe({
          ranges: [{ start: 0n, order: 'ascending', priority: 10 }],
        })
        .ordered();
      const ctrlSub = bc
        .track(MOQ_TRACK_CTRL)
        .subscribe({
          ranges: [{ start: 0n, order: 'ascending', priority: 5 }],
        })
        .ordered();
      const opusSub = bc.datagrams(MOQ_TRACK_OPUS);

      currentStop = () => {
        stopped = true;
        try {
          loroSub.close();
        } catch (err) {
          console.warn('[room-sync] failed to close peer Loro subscriber:', err);
        }
        try {
          ctrlSub.close();
        } catch (err) {
          console.warn('[room-sync] failed to close peer control subscriber:', err);
        }
        try {
          opusSub.close();
        } catch (err) {
          console.warn('[room-sync] failed to close peer Opus subscriber:', err);
        }
      };

      this.pumpMoqTrack(loroSub, gen, isStopped);
      this.pumpMoqTrack(ctrlSub, gen, isStopped);
      this.pumpMoqDatagrams(opusSub, gen, isStopped);
    });

    this.moqPeerSubs.set(broadcastPath, {
      path: broadcastPath,
      peerKey,
      follow,
      unwatch,
      stopTracks,
    });
  }

  private detachMoqPeer(broadcastPath: Path.Valid): void {
    const entry = this.moqPeerSubs.get(broadcastPath);
    if (!entry) return;
    this.moqPeerSubs.delete(broadcastPath);
    try {
      entry.unwatch();
    } catch (err) {
      console.warn('[room-sync] failed to unwatch peer follower:', err);
    }
    entry.stopTracks();
    try {
      entry.follow.close();
    } catch (err) {
      console.warn('[room-sync] failed to close peer follower:', err);
    }
    if (this.presence.delete(entry.peerKey)) {
      this.emitPresence();
    }
  }

  private pumpMoqTrack(sub: Track.Ordered, gen: number, isStopped: () => boolean): void {
    void (async () => {
      try {
        while (!isStopped()) {
          const item = await sub.readFrame();
          if (!item || isStopped()) break;
          const frame = decodeMoqFrame(item.payload);
          if (frame) {
            this.handleMoqFrame(frame);
          }
        }
      } catch (err) {
        if (!isStopped() && gen === this.connectGen) {
          if (isMoqAuthRevokedError(err)) {
            this.handleRevoked(err instanceof Error ? err.message : 'Session access revoked');
          } else if (!isExpectedMoqStreamEnd(err)) {
            console.warn(`[room-sync] MoQ track ${sub.name} read ended:`, err);
          }
        }
      }
    })();
  }

  private pumpMoqDatagrams(sub: Datagram.Consumer, gen: number, isStopped: () => boolean): void {
    void (async () => {
      try {
        while (!isStopped()) {
          const dg = await sub.recv();
          if (!dg || isStopped()) break;
          const frame = decodeMoqFrame(dg.payload);
          if (frame) {
            this.handleMoqFrame(frame);
          }
        }
      } catch (err) {
        if (!isStopped() && gen === this.connectGen) {
          if (isMoqAuthRevokedError(err)) {
            this.handleRevoked(err instanceof Error ? err.message : 'Session access revoked');
          } else if (!isExpectedMoqStreamEnd(err)) {
            console.warn('[room-sync] MoQ Opus datagram read ended:', err);
          }
        }
      }
    })();
  }

  private encodeLoroPayloadToMoqBuffers(
    bytes: Uint8Array,
    isKeyframe: boolean,
  ): Uint8Array<ArrayBuffer>[] {
    const startSeq = this.outboundSeq + 1;
    const transferId = bytes.byteLength > MAX_LORO_FRAME_BYTES ? ++this.outboundTransferId : 0;
    const frames = encodeChunkedMoqLoroFrames(bytes, {
      isKeyframe,
      transferId,
      startSeq,
      timestampMs: Date.now() >>> 0,
    });
    if (frames.length === 0) return [];
    this.outboundSeq += frames.length;
    return frames.map((f) => encodeMoqFrame(f));
  }

  private writeMoqLoroFrame(bytes: Uint8Array, isKeyframe: boolean): void {
    const track = this.moqLoroTrack;
    if (!track) {
      throw new Error('MoQ Loro track is not active');
    }

    const encodedFrames = this.encodeLoroPayloadToMoqBuffers(bytes, isKeyframe);
    if (encodedFrames.length === 0) return;

    const appendBatchToNewGroup = (batch: Uint8Array[]) => {
      this.moqLoroGroup?.finish();
      this.moqLoroGroupKey += 1n;
      this.moqLoroGroup = track.appendGroup({
        payload: batch[0],
        timestamp: Time.Timestamp.unscaled(this.moqLoroGroupKey),
      });
      for (let i = 1; i < batch.length; i += 1) {
        this.moqLoroGroup.writeFrame({
          payload: batch[i],
          timestamp: Time.Timestamp.unscaled(this.moqLoroGroupKey),
        });
      }
      this.moqLoroGroupFrames = batch.length;
    };

    if (isKeyframe) {
      appendBatchToNewGroup(encodedFrames);
      return;
    }

    if (
      this.moqLoroGroup &&
      this.moqLoroGroupFrames + encodedFrames.length <= MOQ_LORO_MAX_FRAMES_PER_GROUP
    ) {
      for (const payload of encodedFrames) {
        this.moqLoroGroup.writeFrame({
          payload,
          timestamp: Time.Timestamp.unscaled(this.moqLoroGroupKey),
        });
      }
      this.moqLoroGroupFrames += encodedFrames.length;
      return;
    }

    // Open a fresh group; when rotating a full group, lead with a compacted keyframe snapshot so late joiners converge immediately
    const rotatingFullGroup = this.moqLoroGroup !== null;
    this.moqLoroGroup?.finish();
    this.moqLoroGroup = null;

    if (rotatingFullGroup && this.doc.hasOps()) {
      const snap = this.doc.exportLoroSnapshot();
      if (snap.byteLength > 0 && snap.byteLength <= MAX_LORO_SNAPSHOT_BYTES) {
        const snapFrames = this.encodeLoroPayloadToMoqBuffers(snap, true);
        if (snapFrames.length > 0) {
          appendBatchToNewGroup([...snapFrames, ...encodedFrames]);
          return;
        }
      }
    }

    appendBatchToNewGroup(encodedFrames);
  }

  private writeMoqCtrlFrame(payload: Record<string, unknown>): void {
    const track = this.moqCtrlTrack;
    if (!track) {
      throw new Error('MoQ control track is not active');
    }
    const encoded = encodeMoqFrame({
      kind: MOQ_FRAME_CONTROL,
      flags: MOQ_FLAG_RELIABLE,
      seq: ++this.outboundSeq,
      timestampMs: Date.now() >>> 0,
      payload: textEncoder.encode(JSON.stringify(payload)),
    });
    if (this.moqCtrlGroup && this.moqCtrlGroupFrames < MOQ_CTRL_MAX_FRAMES_PER_GROUP) {
      this.moqCtrlGroup.writeFrame({
        payload: encoded,
        timestamp: Time.Timestamp.unscaled(this.moqCtrlGroupKey),
      });
      this.moqCtrlGroupFrames += 1;
      return;
    }
    this.moqCtrlGroup?.finish();
    this.moqCtrlGroupKey += 1n;
    this.moqCtrlGroup = track.appendGroup({
      payload: encoded,
      timestamp: Time.Timestamp.unscaled(this.moqCtrlGroupKey),
    });
    this.moqCtrlGroupFrames = 1;
  }

  private resolveSnapshotUrl(cfg: NonNullable<RoomSync['lastConnectConfig']>): string | null {
    const cleanBase = cfg.apiBase ? stripTrailingSlashes(cfg.apiBase.trim()) : '';
    const attachBase = (pathOrUrl: string): string => {
      const trimmed = pathOrUrl.trim();
      if (!trimmed) return '';
      if (isHttpUrlString(trimmed)) return trimmed;
      if (cleanBase) return `${cleanBase}/${stripLeadingSlashes(trimmed)}`;
      return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    };

    if (cfg.snapshotUrl?.trim()) {
      return attachBase(cfg.snapshotUrl);
    }
    if (cfg.songId?.trim()) {
      return attachBase(`/api/rooms/${encodeURIComponent(cfg.songId.trim())}/snapshot`);
    }
    if (cfg.wsUrl?.trim()) {
      const rawWs = cfg.wsUrl.trim();
      if (rawWs.startsWith('ws://') || rawWs.startsWith('wss://') || isHttpUrlString(rawWs)) {
        try {
          const parsed = new URL(rawWs);
          if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
          else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
          if (parsed.pathname.endsWith('/ws')) {
            parsed.pathname = `${parsed.pathname.slice(0, -3)}/snapshot`;
          }
          parsed.search = '';
          return parsed.toString();
        } catch (err) {
          console.warn('[room-sync] Could not derive snapshot URL from wsUrl:', err);
        }
      } else if (rawWs.endsWith('/ws')) {
        return attachBase(`${rawWs.slice(0, -3)}/snapshot`);
      }
    }
    return null;
  }

  private async bootstrapViewerSnapshot(gen: number, reason: string): Promise<boolean> {
    const cfg = this.lastConnectConfig;
    if (!cfg || this.revoked || this.closedManually || gen !== this.connectGen) return false;
    if (this.viewerSnapshotInFlight) return false;
    const target = this.resolveSnapshotUrl(cfg);
    if (!target) {
      this.joinSnapshotInFlight = false;
      return false;
    }

    this.viewerSnapshotInFlight = true;
    try {
      const headers: Record<string, string> = {
        ...(cfg.authHeaders ?? {}),
        ...(cfg.ticket ? { 'x-room-ticket': cfg.ticket } : {}),
      };
      let res: Response;
      if (cfg.fetchImpl) {
        res = await cfg.fetchImpl(target, { method: 'GET', headers });
      } else if (isHttpUrlString(target)) {
        res = await fetch(target, { method: 'GET', headers });
      } else {
        res = await api.fetch(target, { method: 'GET', headers });
      }

      if (gen !== this.connectGen || this.closedManually || this.revoked) {
        return false;
      }

      if (res.status === 401 || res.status === 403) {
        this.handleRevoked('Session access revoked');
        return false;
      }
      if (!res.ok) {
        console.warn(`[room-sync] viewer snapshot bootstrap (${reason}) returned HTTP ${res.status}`);
        return false;
      }

      const payload = (await res.json().catch((err) => {
        console.warn('[room-sync] non-JSON viewer snapshot payload:', err);
        return {};
      })) as { snapshotB64?: string | null; seq?: number };

      if (gen !== this.connectGen || this.closedManually || this.revoked) {
        return false;
      }

      if (typeof payload.seq === 'number' && Number.isFinite(payload.seq) && payload.seq > this.lastSeq) {
        this.lastSeq = payload.seq;
      }

      if (typeof payload.snapshotB64 === 'string' && payload.snapshotB64.trim().length > 0) {
        const bytes = base64ToBytes(payload.snapshotB64);
        if (bytes.byteLength > 0) {
          this.importRemoteBytes(bytes, true);
          return true;
        }
      }
      return false;
    } catch (err) {
      console.warn(`[room-sync] viewer snapshot bootstrap (${reason}) failed:`, err);
      return false;
    } finally {
      this.viewerSnapshotInFlight = false;
      this.joinSnapshotInFlight = false;
    }
  }

  private requestSnapshotIfNeeded(reason: string): void {
    if (this.revoked || this.closedManually || !this.isConnected()) return;
    const now = Date.now();
    if (this.joinSnapshotInFlight && now - this.joinSnapshotSentAtMs < SNAPSHOT_REQUEST_COOLDOWN_MS) {
      return;
    }
    if (now - this.lastPendingSnapshotRequestAtMs < SNAPSHOT_REQUEST_COOLDOWN_MS) {
      return;
    }
    this.lastPendingSnapshotRequestAtMs = now;
    console.warn(`[room-sync] missing causal history (${reason}); requesting full snapshot`);
    if (this.transportMode === 'webtransport') {
      if (!this.moqCtrlTrack) {
        void this.bootstrapViewerSnapshot(this.connectGen, reason);
        return;
      }
      void this.sendControl({ type: 'get_snapshot', peer: this.doc.peer }).catch((err) => {
        console.warn('[room-sync] failed to send WebTransport snapshot request:', err);
      });
      return;
    }
    this.sendWsJson({ type: 'get_snapshot', peer: this.doc.peer });
  }

  private publishFullSnapshotThrottled(reason: string): Promise<boolean> {
    if (this.role === 'viewer' || this.revoked || !this.isConnected()) {
      return Promise.resolve(false);
    }
    if (!this.doc.hasOps()) {
      return Promise.resolve(false);
    }
    const now = Date.now();
    if (now - this.lastSnapshotPublishedAtMs < SNAPSHOT_PUBLISH_COOLDOWN_MS) {
      return Promise.resolve(false);
    }
    this.lastSnapshotPublishedAtMs = now;
    return this.publishFullSnapshot().then((sent) => {
      if (sent) {
        this.roomEmptyAwaitingSeed = false;
        this.publishedInitialSnapshot = true;
      } else {
        console.warn(`[room-sync] deferred full snapshot publish (${reason})`);
      }
      return sent;
    });
  }

  private importRemoteBytes(bytes: Uint8Array, isSnapshot = false): void {
    if (bytes.byteLength === 0) return;
    try {
      const canRebase =
        isSnapshot &&
        !this.publishedInitialSnapshot &&
        !this.hasAppliedRemoteState &&
        !this.doc.hasLocalUserEdits();

      const status = canRebase
        ? this.doc.rebaseWithSnapshot(bytes, this.pendingBlobsForRebase)
        : this.doc.importLoroBytes(bytes);

      if (hasSuccessfulImports(status) || (canRebase && this.doc.hasOps())) {
        this.hasAppliedRemoteState = true;
        this.roomEmptyAwaitingSeed = false;
      }

      if (hasPendingImports(status)) {
        if (
          !this.hasAppliedRemoteState &&
          !this.doc.hasLocalUserEdits() &&
          this.pendingBlobsForRebase.length < MAX_PENDING_REBASE_BLOBS
        ) {
          this.pendingBlobsForRebase.push(new Uint8Array(bytes));
        }
        this.requestSnapshotIfNeeded('import-pending');
      } else if (hasSuccessfulImports(status) || canRebase) {
        this.pendingBlobsForRebase = [];
      }
    } catch (err) {
      console.warn('[room-sync] failed to import remote Loro payload:', err);
    }
  }

  private handleMoqFrame(frame: MoqFrame): void {
    if (frame.seq > this.lastSeq) {
      this.lastSeq = frame.seq;
    }
    if (frame.kind === MOQ_FRAME_LORO) {
      if (frame.payload.byteLength > 0) {
        const isKeyframe = (frame.flags & MOQ_FLAG_KEYFRAME) !== 0;
        if ((frame.flags & MOQ_FLAG_CHUNKED) !== 0) {
          const assembled = this.chunkAssembler.push(frame.payload, isKeyframe);
          if (assembled) {
            this.importRemoteBytes(assembled.bytes, assembled.isKeyframe);
          }
          return;
        }
        this.importRemoteBytes(frame.payload, isKeyframe);
      }
      return;
    }
    if (frame.kind === MOQ_FRAME_OPUS) {
      for (const listener of this.opusListeners) {
        try {
          listener(frame);
        } catch (err) {
          console.warn('[room-sync] opus listener error:', err);
        }
      }
      return;
    }
    if (frame.kind === MOQ_FRAME_CONTROL) {
      try {
        const msg = JSON.parse(textDecoder.decode(frame.payload)) as Record<string, unknown>;
        this.handleControlMessage(msg, 'peer');
      } catch (err) {
        console.warn('[room-sync] malformed control frame payload:', err);
      }
    }
  }

  private connectWebSocket(
    cfg: NonNullable<RoomSync['lastConnectConfig']>,
    gen: number,
  ): Promise<void> {
    if (typeof WebSocket === 'undefined' || !cfg.wsUrl) {
      this.transportMode = 'disconnected';
      this.setStatus('error', 'Live transport is unavailable in this environment');
      return Promise.resolve();
    }

    const wsTarget = buildWebSocketUrl(cfg.wsUrl, cfg.ticket, this.doc.peer, this.lastSeq, cfg.apiBase);
    const socket = new WebSocket(wsTarget);
    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      socket.onopen = () => {
        if (gen !== this.connectGen || this.closedManually || this.revoked) {
          try {
            socket.close();
          } catch (err) {
            console.warn('[room-sync] error closing stale WebSocket:', err);
          }
          done();
          return;
        }
        this.reconnectAttempt = 0;
        this.transportMode = 'websocket';
        this.setStatus('connected');
        // Always request room snapshot on join so local sync:init frontiers never block initial convergence
        this.joinSnapshotInFlight = true;
        this.joinSnapshotSentAtMs = Date.now();
        this.sendWsJson({ type: 'get_snapshot', peer: this.doc.peer });
        void this.flushPendingUpdates();
        done();
      };

      socket.onmessage = (event) => {
        if (gen !== this.connectGen || this.revoked) return;
        const data = event.data;
        if (data instanceof ArrayBuffer) {
          this.handleWsBinary(new Uint8Array(data));
          return;
        }
        if (ArrayBuffer.isView(data)) {
          this.handleWsBinary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          return;
        }
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
          void data.arrayBuffer().then((buf) => {
            if (gen === this.connectGen && !this.revoked) {
              this.handleWsBinary(new Uint8Array(buf));
            }
          });
          return;
        }
        if (typeof data === 'string') {
          try {
            const msg = JSON.parse(data) as Record<string, unknown>;
            this.handleControlMessage(msg);
          } catch (err) {
            console.warn('[room-sync] malformed WebSocket JSON message:', err);
          }
        }
      };

      socket.onerror = () => {
        done();
      };

      socket.onclose = (ev) => {
        done();
        if (gen !== this.connectGen || this.closedManually || this.revoked) return;
        this.ws = null;
        this.transportMode = 'disconnected';
        if (REVOKED_CLOSE_CODES.has(ev.code)) {
          this.handleRevoked(ev.reason || 'Session access revoked');
          return;
        }
        this.scheduleReconnect();
      };
    });
  }

  private handleWsBinary(bytes: Uint8Array): void {
    if (bytes.byteLength < 2) return;
    const prefix = bytes[0];
    // 1. Typed WS Opus audio frame (`0x02` + MoQ Opus frame OR raw Opus payload) — NEVER fed into LoroDoc!
    if (prefix === WS_FRAME_OPUS) {
      const inner = bytes.subarray(1);
      const decodedMoq = decodeMoqFrame(inner);
      if (decodedMoq && decodedMoq.kind === MOQ_FRAME_OPUS) {
        this.handleMoqFrame(decodedMoq);
        return;
      }
      const synthetic: MoqFrame = {
        version: MOQ_FRAME_VERSION,
        kind: MOQ_FRAME_OPUS,
        flags: MOQ_FLAG_NONE,
        seq: ++this.lastSeq,
        timestampMs: Date.now() >>> 0,
        payload: inner.slice(),
      };
      this.handleMoqFrame(synthetic);
      return;
    }
    // 2. Typed WS Loro CRDT update frame (`0x01` + Loro binary update)
    if (prefix === WS_FRAME_LORO && isLoroMagicAt(bytes, 1)) {
      this.importRemoteBytes(bytes.subarray(1), false);
      return;
    }
    // 3. Direct MoQ 12-byte framed packet (control / Loro / Opus)
    const maybeMoq = decodeMoqFrame(bytes);
    if (maybeMoq) {
      this.handleMoqFrame(maybeMoq);
      return;
    }
    // 4. Raw unprefixed Loro update (only when carrying authentic `"loro"` magic header)
    if (isLoroMagicAt(bytes, 0)) {
      this.importRemoteBytes(bytes, false);
    }
  }

  private handleControlMessage(msg: Record<string, unknown>, source: 'server' | 'peer' = 'server'): void {
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type ?? '');

    // Server-authoritative revocation & error events must NEVER be forged by another peer over MoQ
    if (type === 'kicked') {
      if (source !== 'server') return;
      this.handleRevoked(
        typeof msg.reason === 'string' && msg.reason ? msg.reason : 'Membership revoked',
      );
      return;
    }

    if (type === 'error') {
      if (source !== 'server') return;
      const code = Number(msg.code ?? 0);
      const errText = String(msg.error ?? '');
      const lowerErr = errText.toLowerCase();
      if (
        code === 401 ||
        (code === 403 && (lowerErr.includes('revok') || lowerErr.includes('access')))
      ) {
        this.handleRevoked(errText || 'Session access revoked');
      }
      return;
    }

    if (type === 'ack') {
      if (typeof msg.seq === 'number' && Number.isFinite(msg.seq) && msg.seq > this.lastSeq) {
        this.lastSeq = msg.seq;
      }
      return;
    }

    if (type === 'get_snapshot') {
      const requester = String(msg.peer ?? msg.clientId ?? '').trim();
      if (requester && requester === this.doc.peer) return;
      if (this.role !== 'viewer' && this.doc.hasOps()) {
        void this.publishFullSnapshotThrottled('peer-get-snapshot');
      }
      return;
    }

    if (type === 'hello') {
      if (source === 'peer') {
        const p = normalizeCursorPresence(msg);
        if (p && p.peer !== this.doc.peer && !this.presence.has(p.peer)) {
          this.presence.set(p.peer, p);
          this.emitPresence();
        }
        return;
      }
      const serverLatestSeq =
        typeof msg.latestSeq === 'number' && Number.isFinite(msg.latestSeq) ? msg.latestSeq : undefined;
      if (serverLatestSeq !== undefined && serverLatestSeq > this.lastSeq) {
        this.lastSeq = serverLatestSeq;
      }
      if (msg.role === 'owner' || msg.role === 'editor' || msg.role === 'viewer') {
        this.role = msg.role;
      }
      if (Array.isArray(msg.presence)) {
        for (const item of msg.presence) {
          if (!item || typeof item !== 'object') continue;
          const p = normalizeCursorPresence(item as Record<string, unknown>);
          if (p && p.peer !== this.doc.peer) {
            this.presence.set(p.peer, p);
          }
        }
        this.emitPresence();
      }
      if (serverLatestSeq === 0 && this.role !== 'viewer') {
        if (this.doc.hasOps()) {
          void this.publishFullSnapshotThrottled('hello-empty-room');
        } else {
          this.roomEmptyAwaitingSeed = true;
        }
      }
      return;
    }

    if (type === 'loro_update') {
      if (typeof msg.seq === 'number' && msg.seq > this.lastSeq) {
        this.lastSeq = msg.seq;
      }
      if (msg.clientId === this.doc.peer) return;
      if (typeof msg.updateB64 === 'string' && msg.updateB64) {
        let bytes: Uint8Array;
        try {
          bytes = base64ToBytes(msg.updateB64);
        } catch (err) {
          console.warn('[room-sync] invalid base64 in loro_update:', err);
          return;
        }
        if (bytes.byteLength > 0) {
          this.importRemoteBytes(bytes, msg.origin === 'snapshot');
        }
      }
      return;
    }

    if (type === 'snapshot') {
      this.joinSnapshotInFlight = false;
      if (typeof msg.seq === 'number' && msg.seq > this.lastSeq) {
        this.lastSeq = msg.seq;
      }
      if (typeof msg.snapshotB64 === 'string' && msg.snapshotB64.trim().length > 0) {
        let bytes: Uint8Array;
        try {
          bytes = base64ToBytes(msg.snapshotB64);
        } catch (err) {
          console.warn('[room-sync] invalid base64 in room snapshot:', err);
          return;
        }
        if (bytes.byteLength > 0) {
          this.importRemoteBytes(bytes, true);
        }
      } else if (this.role !== 'viewer') {
        if (this.doc.hasOps()) {
          void this.publishFullSnapshotThrottled('null-snapshot');
        } else {
          this.roomEmptyAwaitingSeed = true;
        }
      }
      return;
    }

    if (type === 'presence') {
      const rawPresence =
        msg.presence && typeof msg.presence === 'object'
          ? (msg.presence as Record<string, unknown>)
          : msg;
      const p = normalizeCursorPresence(rawPresence);
      if (p && p.peer !== this.doc.peer) {
        this.presence.set(p.peer, p);
        this.emitPresence();
      }
      return;
    }

    if (type === 'member_joined') {
      const p = normalizeCursorPresence(msg);
      if (p && p.peer !== this.doc.peer) {
        this.presence.set(p.peer, p);
        this.emitPresence();
      }
      return;
    }

    if (type === 'member_left') {
      const peerId = String(msg.clientId ?? msg.peer ?? '').trim();
      if (peerId && this.presence.delete(peerId)) {
        this.emitPresence();
      }
    }
  }

  /**
   * Publishes raw Loro binary update/snapshot bytes over the active transport.
   * Blocked automatically when `role === 'viewer'` or revoked.
   */
  public async sendLoroUpdate(bytes: Uint8Array, isKeyframe = false): Promise<boolean> {
    if (this.role === 'viewer' || this.revoked || bytes.byteLength === 0) return false;
    if (bytes.byteLength > MAX_LORO_SNAPSHOT_BYTES) return false;

    if (this.transportMode === 'webtransport' && this.moqLoroTrack) {
      try {
        this.writeMoqLoroFrame(bytes, isKeyframe);
        return true;
      } catch (err) {
        console.warn('[room-sync] MoQ Loro write failed; queueing update:', err);
        this.pendingUpdates.push(new Uint8Array(bytes));
        return false;
      }
    }

    if (this.transportMode === 'websocket' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        if (bytes.byteLength <= MAX_LORO_FRAME_BYTES) {
          const framed = new Uint8Array(1 + bytes.byteLength);
          framed[0] = WS_FRAME_LORO;
          framed.set(bytes, 1);
          this.ws.send(framed);
          return true;
        }
        const chunkedFrames = this.encodeLoroPayloadToMoqBuffers(bytes, isKeyframe);
        if (chunkedFrames.length === 0) return false;
        for (const frameBuf of chunkedFrames) {
          this.ws.send(frameBuf);
        }
        return true;
      } catch (err) {
        console.warn('[room-sync] WebSocket Loro write failed; queueing update:', err);
        this.pendingUpdates.push(new Uint8Array(bytes));
        return false;
      }
    }

    this.pendingUpdates.push(new Uint8Array(bytes));
    return false;
  }

  /**
   * Sends a low-latency unreliable Opus audio frame over WebTransport MoQ datagrams (`MOQ_FRAME_OPUS`).
   * Blocked automatically for `viewer` role or oversized frames (`> 4096` bytes).
   */
  public async sendOpusDatagram(payload: Uint8Array, timestampMs = Date.now() >>> 0): Promise<boolean> {
    if (this.role === 'viewer' || this.revoked) return false;
    if (payload.byteLength === 0 || payload.byteLength > MAX_OPUS_DATAGRAM_BYTES) return false;

    const frame = encodeMoqFrame({
      kind: MOQ_FRAME_OPUS,
      flags: MOQ_FLAG_NONE,
      seq: ++this.outboundSeq,
      timestampMs,
      payload,
    });

    if (this.transportMode === 'webtransport' && this.moqOpusTrack) {
      try {
        this.moqOpusTrack.write({
          timestamp: Time.Timestamp.unscaled(++this.moqOpusSeq),
          payload: frame,
        });
        return true;
      } catch (err) {
        console.warn('[room-sync] MoQ Opus datagram write failed:', err);
        return false;
      }
    }

    if (this.transportMode === 'websocket' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        const framed = new Uint8Array(1 + frame.byteLength);
        framed[0] = WS_FRAME_OPUS;
        framed.set(frame, 1);
        this.ws.send(framed);
        return true;
      } catch (err) {
        console.warn('[room-sync] WebSocket Opus write failed:', err);
        return false;
      }
    }

    return false;
  }

  private async sendControl(payload: Record<string, unknown>): Promise<boolean> {
    if (this.revoked) return false;
    if (this.transportMode === 'webtransport') {
      if (!this.moqCtrlTrack) return false;
      try {
        this.writeMoqCtrlFrame(payload);
        return true;
      } catch (err) {
        console.warn('[room-sync] MoQ control write failed:', err);
        return false;
      }
    }
    return this.sendWsJson(payload);
  }

  private sendWsJson(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      console.warn('[room-sync] WebSocket JSON send failed:', err);
      return false;
    }
  }

  private async flushPendingUpdates(): Promise<void> {
    if (this.role === 'viewer' || this.pendingUpdates.length === 0) return;
    const queued = this.pendingUpdates.splice(0);
    for (let i = 0; i < queued.length; i++) {
      const ok = await this.sendLoroUpdate(queued[i]);
      if (!ok) {
        // sendLoroUpdate re-queued queued[i] at the tail; move queued[i] + remaining unsent items
        // back to the head in strict FIFO order without losing or duplicating any update!
        const reQueuedIdx = this.pendingUpdates.length - 1;
        if (reQueuedIdx >= 0) {
          this.pendingUpdates.pop();
        }
        this.pendingUpdates.unshift(...queued.slice(i));
        break;
      }
    }
  }

  public broadcastPresence(
    label: string,
    playheadSec: number,
    selectedTrackId: string,
    extra?: {
      playing?: boolean;
      bpm?: number;
      selection?: { start: number; end: number } | null;
      color?: string;
    },
  ): void {
    if (this.revoked || this.transportMode === 'disconnected') return;
    const info: RoomPresence = {
      peer: this.doc.peer,
      label,
      role: this.role,
      playheadSec: Math.max(0, Number.isFinite(playheadSec) ? playheadSec : 0),
      selectedTrackId: selectedTrackId || 'master',
      ...(extra?.color ? { color: extra.color } : {}),
      ...(extra?.selection !== undefined ? { selection: extra.selection } : {}),
      ...(typeof extra?.playing === 'boolean' ? { playing: extra.playing } : {}),
      ...(typeof extra?.bpm === 'number' && Number.isFinite(extra.bpm) ? { bpm: extra.bpm } : {}),
      updatedAt: Date.now(),
    };

    if (this.transportMode === 'webtransport') {
      void this.sendControl({
        type: 'presence',
        peer: this.doc.peer,
        displayName: info.label,
        trackId: info.selectedTrackId,
        cursorSec: info.playheadSec,
        playing: info.playing,
        bpm: info.bpm,
        selection: info.selection ?? null,
        presence: info,
      });
      return;
    }

    this.sendWsJson({
      type: 'presence',
      clientId: this.doc.peer,
      displayName: info.label,
      cursorSec: info.playheadSec,
      trackId: info.selectedTrackId,
      playing: info.playing,
      bpm: info.bpm,
      selection: info.selection ?? null,
    });
  }

  /**
   * Sends a full compacted snapshot keyframe (e.g. after branch merge or initial host join).
   */
  public async publishFullSnapshot(): Promise<boolean> {
    if (this.role === 'viewer' || this.revoked) return false;
    const snap = this.doc.exportLoroSnapshot();
    if (snap.byteLength === 0) return false;
    let sent = false;
    if (
      this.transportMode === 'websocket' &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN &&
      snap.byteLength <= MAX_LORO_FRAME_BYTES
    ) {
      sent = this.sendWsJson({
        type: 'loro_update',
        clientId: this.doc.peer,
        updateB64: bytesToBase64(snap),
        origin: 'snapshot',
      });
    } else {
      sent = await this.sendLoroUpdate(snap, true);
    }
    if (sent) {
      this.lastSnapshotPublishedAtMs = Date.now();
      this.roomEmptyAwaitingSeed = false;
      this.publishedInitialSnapshot = true;
    }
    return sent;
  }

  private scheduleReconnect(): void {
    const cfg = this.lastConnectConfig;
    if (!cfg || this.closedManually || this.revoked) return;
    this.clearReconnectTimer();
    const delayMs = Math.min(
      cfg.reconnectMaxMs,
      Math.round(cfg.reconnectBaseMs * Math.pow(2, this.reconnectAttempt)),
    );
    this.reconnectAttempt += 1;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.establishTransport();
    }, delayMs);
    if (typeof (this.reconnectTimer as unknown as { unref?: () => void }).unref === 'function') {
      (this.reconnectTimer as unknown as { unref: () => void }).unref();
    }
  }

  private teardownTransports(): void {
    if (this.moqConnectAbort) {
      try {
        this.moqConnectAbort.abort();
      } catch (err) {
        console.warn('[room-sync] failed to abort MoQ connect:', err);
      }
      this.moqConnectAbort = null;
    }
    if (this.moqAnnounced) {
      try {
        this.moqAnnounced.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ announce stream:', err);
      }
      this.moqAnnounced = null;
    }
    for (const path of Array.from(this.moqPeerSubs.keys())) {
      this.detachMoqPeer(path);
    }
    if (this.moqLoroGroup) {
      try {
        this.moqLoroGroup.finish();
      } catch (err) {
        console.warn('[room-sync] failed to finish MoQ Loro group:', err);
      }
      this.moqLoroGroup = null;
    }
    if (this.moqCtrlGroup) {
      try {
        this.moqCtrlGroup.finish();
      } catch (err) {
        console.warn('[room-sync] failed to finish MoQ control group:', err);
      }
      this.moqCtrlGroup = null;
    }
    if (this.moqLoroTrack) {
      try {
        this.moqLoroTrack.finish();
        this.moqLoroTrack.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ Loro track:', err);
      }
      this.moqLoroTrack = null;
    }
    if (this.moqCtrlTrack) {
      try {
        this.moqCtrlTrack.finish();
        this.moqCtrlTrack.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ control track:', err);
      }
      this.moqCtrlTrack = null;
    }
    if (this.moqOpusTrack) {
      try {
        this.moqOpusTrack.finish();
        this.moqOpusTrack.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ Opus track:', err);
      }
      this.moqOpusTrack = null;
    }
    if (this.moqSelfRoute) {
      try {
        this.moqSelfRoute.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ self route:', err);
      }
      this.moqSelfRoute = null;
    }
    if (this.moqPublishOrigin) {
      try {
        this.moqPublishOrigin.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ publish origin:', err);
      }
      this.moqPublishOrigin = null;
    }
    if (this.moqConsumeOrigin) {
      try {
        this.moqConsumeOrigin.close();
      } catch (err) {
        console.warn('[room-sync] failed to close MoQ consume origin:', err);
      }
      this.moqConsumeOrigin = null;
    }
    if (this.moqSession) {
      try {
        this.moqSession.abort();
      } catch (err) {
        console.warn('[room-sync] failed to abort MoQ session:', err);
      }
      this.moqSession = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch (err) {
        console.warn('[room-sync] failed to close WebSocket:', err);
      }
      this.ws = null;
    }
    this.chunkAssembler.clear();
  }

  public disconnect(): void {
    this.closedManually = true;
    this.connectGen += 1;
    this.clearReconnectTimer();
    this.unsubLocal?.();
    this.unsubLocal = null;
    this.teardownTransports();
    this.pendingUpdates = [];
    this.pendingBlobsForRebase = [];
    this.joinSnapshotInFlight = false;
    this.joinSnapshotSentAtMs = 0;
    this.lastSnapshotPublishedAtMs = 0;
    this.lastPendingSnapshotRequestAtMs = 0;
    this.hasAppliedRemoteState = false;
    this.publishedInitialSnapshot = false;
    this.roomEmptyAwaitingSeed = false;
    this.presence.clear();
    this.transportMode = 'disconnected';
    this.setStatus('disconnected');
    this.emitPresence();
  }
}

export interface LiveOpusBusOptions {
  sampleRate?: number;
  channels?: 1 | 2;
  bitrate?: number;
  frameDurationUs?: number;
  jitterBufferSec?: number;
  audioContext?: AudioContext;
}

/**
 * Real WebCodecs `AudioEncoder` / `AudioDecoder` low-latency Opus live audio bus
 * over `RoomSync` (`sendOpusDatagram` / `onOpusFrame`).
 * Encodes stereo 48 kHz 20 ms Opus frames and decodes incoming peer frames into an
 * `AudioContext` jitter-buffered monitor stream (zero mocks, zero fallback).
 */
export class LiveOpusBus {
  private encoder: AudioEncoder | null = null;
  private decoder: AudioDecoder | null = null;
  private unsubOpus: (() => void) | null = null;
  private nextPlayTime = 0;
  private timestampUs = 0;
  private readonly sampleRate: number;
  private readonly channels: 1 | 2;
  private readonly bitrate: number;
  private readonly frameDurationUs: number;
  private readonly jitterBufferSec: number;
  private audioCtx: AudioContext | null;
  private running = false;

  constructor(
    private readonly sync: RoomSync,
    opts: LiveOpusBusOptions = {},
  ) {
    this.sampleRate = opts.sampleRate ?? 48000;
    this.channels = opts.channels ?? 2;
    this.bitrate = opts.bitrate ?? 96_000;
    this.frameDurationUs = opts.frameDurationUs ?? 20_000;
    this.jitterBufferSec = Math.max(0.02, Math.min(0.25, opts.jitterBufferSec ?? 0.06));
    this.audioCtx = opts.audioContext ?? null;
  }

  public static isSupported(): boolean {
    const g = globalThis as unknown as {
      AudioEncoder?: typeof AudioEncoder;
      AudioDecoder?: typeof AudioDecoder;
      AudioData?: typeof AudioData;
      EncodedAudioChunk?: typeof EncodedAudioChunk;
    };
    return Boolean(
      typeof g.AudioEncoder === 'function' &&
        typeof g.AudioDecoder === 'function' &&
        typeof g.AudioData === 'function' &&
        typeof g.EncodedAudioChunk === 'function',
    );
  }

  public isRunning(): boolean {
    return this.running;
  }

  public startPublisher(): void {
    if (!LiveOpusBus.isSupported()) {
      throw new Error('Live audio streaming is not supported in this browser');
    }
    this.stopPublisher();
    this.timestampUs = 0;
    const encoder = new AudioEncoder({
      output: (chunk) => {
        const out = new Uint8Array(chunk.byteLength);
        chunk.copyTo(out);
        if (out.byteLength > 0 && out.byteLength <= MAX_OPUS_DATAGRAM_BYTES) {
          const tsMs = Math.max(0, Math.round(chunk.timestamp / 1000)) >>> 0;
          void this.sync.sendOpusDatagram(out, tsMs);
        }
      },
      error: () => {
        this.stopPublisher();
      },
    });
    encoder.configure({
      codec: 'opus',
      sampleRate: this.sampleRate,
      numberOfChannels: this.channels,
      bitrate: this.bitrate,
      opus: { frameDuration: this.frameDurationUs },
    } as AudioEncoderConfig);
    this.encoder = encoder;
    this.running = true;
  }

  public encodePcmFrame(left: Float32Array, right?: Float32Array): void {
    if (!this.encoder || this.encoder.state !== 'configured' || left.length === 0) return;
    const frames = right ? Math.min(left.length, right.length) : left.length;
    const planar = new Float32Array(frames * this.channels);
    planar.set(left.subarray(0, frames), 0);
    if (this.channels === 2) {
      planar.set((right ?? left).subarray(0, frames), frames);
    }
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: this.sampleRate,
      numberOfFrames: frames,
      numberOfChannels: this.channels,
      timestamp: this.timestampUs,
      data: planar,
    });
    this.timestampUs += Math.round((frames / this.sampleRate) * 1_000_000);
    try {
      this.encoder.encode(audioData);
    } finally {
      audioData.close();
    }
  }

  public startSubscriber(audioContext?: AudioContext): void {
    if (!LiveOpusBus.isSupported()) {
      throw new Error('Live audio playback is not supported in this browser');
    }
    this.stopSubscriber();
    if (audioContext) this.audioCtx = audioContext;
    this.nextPlayTime = 0;

    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          this.scheduleDecodedData(audioData);
        } finally {
          audioData.close();
        }
      },
      error: () => {
        this.stopSubscriber();
      },
    });
    decoder.configure({
      codec: 'opus',
      sampleRate: this.sampleRate,
      numberOfChannels: this.channels,
    });
    this.decoder = decoder;
    this.unsubOpus = this.sync.onOpusFrame((frame) => {
      if (!this.decoder || this.decoder.state !== 'configured' || frame.payload.byteLength === 0) {
        return;
      }
      const chunk = new EncodedAudioChunk({
        type: 'key',
        timestamp: frame.timestampMs * 1000,
        data: frame.payload,
      });
      this.decoder.decode(chunk);
    });
    this.running = true;
  }

  private scheduleDecodedData(audioData: AudioData): void {
    const ctx = this.audioCtx;
    if (!ctx || typeof ctx.createBuffer !== 'function') return;
    const frames = audioData.numberOfFrames;
    const chCount = Math.min(2, Math.max(1, audioData.numberOfChannels));
    const buf = ctx.createBuffer(chCount, frames, audioData.sampleRate || this.sampleRate);
    for (let ch = 0; ch < chCount; ch++) {
      const dst = buf.getChannelData(ch);
      audioData.copyTo(dst, { planeIndex: ch, format: 'f32-planar' });
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (this.nextPlayTime < now || this.nextPlayTime > now + 0.5) {
      this.nextPlayTime = now + this.jitterBufferSec;
    }
    src.start(this.nextPlayTime);
    this.nextPlayTime += frames / buf.sampleRate;
  }

  public stopPublisher(): void {
    if (this.encoder) {
      try {
        if (this.encoder.state !== 'closed') this.encoder.close();
      } catch (err) {
        console.warn('[live-bus] publisher close error:', err);
      }
      this.encoder = null;
    }
    if (!this.decoder) this.running = false;
  }

  public stopSubscriber(): void {
    this.unsubOpus?.();
    this.unsubOpus = null;
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch (err) {
        console.warn('[live-bus] subscriber close error:', err);
      }
      this.decoder = null;
    }
    if (!this.encoder) this.running = false;
  }

  public stop(): void {
    this.stopPublisher();
    this.stopSubscriber();
    this.running = false;
  }
}
