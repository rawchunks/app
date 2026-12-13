/**
 * Real Loro CRDT v1.18.0 Document & Scoped UndoManager (`doc/index.ts`)
 * - Backed directly by Rust/WASM `LoroDoc` + `UndoManager` from `loro-crdt@1.18.0`
 * - Deterministic mergeable maps (`ensureMergeableMap`) for concurrent peer edits
 * - Strict event origin distinction (`by: 'local' | 'import' | 'checkout'`) to prevent remote-echo storms
 * - Scoped local `UndoManager` that undoes ONLY this peer's local transactions while preserving remote edits
 * - Real binary snapshot & incremental delta sync (`exportLoroSnapshot`, `exportLoroUpdates`, `importLoroBytes`)
 */

import {
  LoroDoc,
  UndoManager,
  VersionVector,
  type ImportStatus,
  type LoroEventBatch,
  type LoroMap,
  type PeerID,
  type Value,
} from 'loro-crdt';
import { resolveLaneToken, tokenColor } from '../theme';
import {
  DEFAULT_BUS,
  DEFAULT_FX,
  DEFAULT_SPATIAL,
  createDefaultBus,
  createDefaultControlRoomState,
  createDefaultSpatial,
  createDefaultWaveSculpt,
  type AutomationLane,
  type AuxReturns,
  type Bus,
  type ControlRoomState,
  type DAWClip,
  type DAWTrack,
  type Device,
  type EditGroup,
  type Freeze,
  type GlobalModRoute,
  type GlobalModSource,
  type Marker,
  type MeterNode,
  type ModRoute,
  type PianoRollNote,
  type PitchBlob,
  type ReviewComment,
  type SamplerZone,
  type SectionEditRegion,
  type SequencerVoice,
  type Spatial,
  type TakeLane,
  type TempoNode,
  type VcaStrip,
  type WaveSculptState,
} from '../types';

export interface LoroFrontier {
  peer: PeerID;
  counter: number;
}

export type DocChangeOriginKind = 'local' | 'import' | 'checkout';

export interface DawDocChangeEvent {
  by: DocChangeOriginKind;
  origin?: string;
  frontiers: LoroFrontier[];
  events: LoroEventBatch['events'];
  updateBytes?: Uint8Array;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  order: number;
  deleted: boolean;
  meta: Record<string, unknown>;
}

export interface LoroProjectState {
  songId: string;
  bpm: number;
  duration?: number;
  timeSignature?: [number, number];
  tracks: DAWTrack[];
  sectionEdits?: SectionEditRegion[];
  automationLanes?: AutomationLane[];
  modRoutes?: ModRoute[];
  auxReturns?: AuxReturns;
  auxBuses?: Record<number, string>;
  metronomeEnabled?: boolean;
  dimSolo?: boolean;
  monoMaster?: boolean;
  controlRoom?: ControlRoomState;
  tempoMap?: TempoNode[];
  meterMap?: MeterNode[];
  markers?: Marker[];
  vcaGroups?: VcaStrip[];
  modMacros?: [number, number, number, number];
  modSources?: GlobalModSource[];
  globalModRoutes?: GlobalModRoute[];
  editGroups?: EditGroup[];
  reviewComments?: ReviewComment[];
}

const EXCLUDED_UNDO_ORIGIN_PREFIXES = ['sync:', 'hydrate:'];
const U64_MASK = 0xffff_ffff_ffff_ffffn;
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

function makePeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `peer-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Deterministically maps an arbitrary client/peer identifier into a valid non-zero u64 Loro PeerID.
 */
export function peerStringToLoroPeerId(peer: string): PeerID {
  const clean = peer.trim();
  let allDigits = clean.length > 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean.charCodeAt(i);
    if (c < 48 || c > 57) {
      allDigits = false;
      break;
    }
  }
  if (allDigits) {
    try {
      const parsed = BigInt(clean);
      if (parsed > 0n && parsed <= U64_MASK) {
        return parsed.toString() as PeerID;
      }
    } catch (err) {
      console.warn('[daw-doc] numeric peer id parse failed; hashing instead:', err);
    }
  }
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < clean.length; i++) {
    hash ^= BigInt(clean.charCodeAt(i));
    hash = (hash * FNV_PRIME) & U64_MASK;
  }
  if (hash === 0n) hash = 1n;
  return hash.toString() as PeerID;
}

/**
 * Recursively strips `undefined`, functions, symbols, and non-serializable host objects (e.g. `AudioBuffer`)
 * so every value written into Loro containers is strictly valid Loro `Value`.
 */
function sanitizeForLoro(value: unknown, depth = 0): Value {
  if (depth > 24 || value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value as Value;
  if (t === 'number') return Number.isFinite(value as number) ? (value as number) : 0;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const arr = Array.from(value as unknown as ArrayLike<number>);
    return arr.map((v) => (Number.isFinite(v) ? v : 0));
  }
  if (Array.isArray(value)) {
    const out: Value[] = [];
    for (const item of value) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      out.push(sanitizeForLoro(item, depth + 1));
    }
    return out;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    // Never serialize Web Audio AudioBuffer handles into CRDT state
    if (typeof obj.getChannelData === 'function' && typeof obj.sampleRate === 'number') {
      return null;
    }
    const out: Record<string, Value> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'buffer' || v === undefined || typeof v === 'function' || typeof v === 'symbol') {
        continue;
      }
      out[k] = sanitizeForLoro(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Uint8Array) return JSON.stringify(Array.from(value));
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.trim();
  if (!clean) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(clean, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function stripTrackClipsForDoc(clips: readonly DAWClip[] | undefined): DAWClip[] {
  if (!Array.isArray(clips)) return [];
  return clips.map((clip) => {
    const { buffer: _buf, ...rest } = clip;
    return rest;
  });
}

/**
 * Local-first collaborative DAW document backed by real `loro-crdt@1.18.0` (`LoroDoc` + scoped `UndoManager`).
 */
export class DawDoc {
  public readonly peer: string;
  private currentPeerId: PeerID;
  private resetEpoch = 0;
  private doc!: LoroDoc;
  private undoMgr!: UndoManager;
  private unsubDoc: (() => void) | null = null;
  private unsubLocal: (() => void) | null = null;
  private changeListeners = new Set<(event: DawDocChangeEvent) => void>();
  private localUpdateListeners = new Set<(bytes: Uint8Array, origin?: string) => void>();
  private pendingLocalBytesQueue: Uint8Array[] = [];
  private lastLocalOrigin: string | undefined;
  private localUserEdited = false;
  private readonly undoMergeIntervalMs: number;

  constructor(peer = makePeerId(), opts?: { mergeIntervalMs?: number }) {
    this.peer = peer;
    this.currentPeerId = peerStringToLoroPeerId(peer);
    this.undoMergeIntervalMs = Math.max(0, Math.round(opts?.mergeIntervalMs ?? 0));
    this.initInnerDoc();
  }

  public get numericPeerId(): PeerID {
    return this.currentPeerId;
  }

  private initInnerDoc(): void {
    this.teardownInnerDoc();
    this.pendingLocalBytesQueue = [];
    const doc = new LoroDoc();
    doc.setPeerId(this.numericPeerId);
    doc.setRecordTimestamp(true);
    const undoMgr = new UndoManager(doc, {
      mergeInterval: this.undoMergeIntervalMs,
      maxUndoSteps: 100,
      excludeOriginPrefixes: [...EXCLUDED_UNDO_ORIGIN_PREFIXES],
    });
    this.doc = doc;
    this.undoMgr = undoMgr;

    this.unsubLocal = doc.subscribeLocalUpdates((bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes);
      this.pendingLocalBytesQueue.push(copy);
      const origin = this.lastLocalOrigin;
      for (const listener of this.localUpdateListeners) {
        try {
          listener(copy, origin);
        } catch (err) {
          console.warn('[daw-doc] local update listener error:', err);
        }
      }
    });

    this.unsubDoc = doc.subscribe((batch: LoroEventBatch) => {
      const by: DocChangeOriginKind =
        batch.by === 'import' || batch.by === 'checkout' ? batch.by : 'local';
      const updateBytes = by === 'local' ? this.pendingLocalBytesQueue.shift() : undefined;
      if (by === 'local' && this.pendingLocalBytesQueue.length === 0) {
        this.lastLocalOrigin = undefined;
      }
      const evt: DawDocChangeEvent = {
        by,
        origin: batch.origin,
        frontiers: this.getLoroFrontiers(),
        events: batch.events,
        ...(updateBytes ? { updateBytes } : {}),
      };
      for (const listener of this.changeListeners) {
        try {
          listener(evt);
        } catch (err) {
          console.warn('[daw-doc] change listener error:', err);
        }
      }
    });
  }

  private teardownInnerDoc(): void {
    try {
      this.unsubLocal?.();
    } catch (err) {
      console.warn('[daw-doc] failed to unsubscribe local updates:', err);
    }
    try {
      this.unsubDoc?.();
    } catch (err) {
      console.warn('[daw-doc] failed to unsubscribe doc changes:', err);
    }
    this.unsubLocal = null;
    this.unsubDoc = null;
    try {
      this.undoMgr?.free();
    } catch (err) {
      console.warn('[daw-doc] failed to free undo manager:', err);
    }
    try {
      this.doc?.free();
    } catch (err) {
      console.warn('[daw-doc] failed to free inner doc:', err);
    }
  }

  public get loro(): LoroDoc {
    return this.doc;
  }

  public get undoManager(): UndoManager {
    return this.undoMgr;
  }

  /**
   * Resets the underlying `LoroDoc` and `UndoManager` to a clean empty state (preserving subscribers).
   */
  public reset(): void {
    this.localUserEdited = false;
    this.pendingLocalBytesQueue = [];
    this.lastLocalOrigin = undefined;
    this.resetEpoch += 1;
    let nextPeerId = peerStringToLoroPeerId(`${this.peer}:${this.resetEpoch}:${makePeerId()}`);
    while (nextPeerId === this.currentPeerId) {
      nextPeerId = peerStringToLoroPeerId(
        `${this.peer}:${this.resetEpoch}:${makePeerId()}:${Math.random()}`,
      );
    }
    this.currentPeerId = nextPeerId;
    this.initInnerDoc();
  }

  public dispose(): void {
    this.changeListeners.clear();
    this.localUpdateListeners.clear();
    this.teardownInnerDoc();
  }

  /**
   * Subscribe to all committed document changes with strict origin distinction (`by: 'local' | 'import' | 'checkout'`).
   */
  public subscribe(listener: (event: DawDocChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Subscribe strictly to local binary delta updates (NEVER fires on remote `importLoroBytes`).
   */
  public subscribeLocalUpdates(listener: (bytes: Uint8Array, origin?: string) => void): () => void {
    this.localUpdateListeners.add(listener);
    return () => {
      this.localUpdateListeners.delete(listener);
    };
  }

  /**
   * Subscribe strictly to remote import/checkout events (`by === 'import' || by === 'checkout'`).
   */
  public subscribeRemoteUpdates(listener: (event: DawDocChangeEvent) => void): () => void {
    return this.subscribe((evt) => {
      if (evt.by === 'import' || evt.by === 'checkout') {
        listener(evt);
      }
    });
  }

  private commitTx(recordUndo: boolean, origin?: string): void {
    const baseOrigin = origin?.trim() || (recordUndo ? 'local' : 'sync:internal');
    const resolvedOrigin =
      !recordUndo && !EXCLUDED_UNDO_ORIGIN_PREFIXES.some((prefix) => baseOrigin.startsWith(prefix))
        ? `sync:${baseOrigin}`
        : baseOrigin;
    if (recordUndo) {
      this.localUserEdited = true;
    }
    this.lastLocalOrigin = resolvedOrigin;
    this.doc.commit({ origin: resolvedOrigin });
  }

  private getOrCreateMap(path: string): LoroMap {
    return this.doc.getMap(path);
  }

  public setMap(
    path: string,
    key: string,
    value: unknown,
    recordUndo = true,
    origin?: string,
  ): void {
    const clean = sanitizeForLoro(value);
    const map = this.getOrCreateMap(path);
    const current = map.get(key);
    if (current !== undefined && stableJson(current) === stableJson(clean)) {
      return;
    }
    map.set(key, clean);
    this.commitTx(recordUndo, origin);
  }

  public deleteMap(path: string, key: string, recordUndo = true, origin?: string): void {
    const map = this.getOrCreateMap(path);
    if (map.get(key) === undefined) return;
    map.delete(key);
    this.commitTx(recordUndo, origin);
  }

  public getMap<T = unknown>(path: string, key: string): T | undefined {
    const map = this.getOrCreateMap(path);
    const val = map.get(key);
    if (val === undefined) return undefined;
    return structuredClone(val) as T;
  }

  public getMapAll(path: string): Record<string, unknown> {
    const json = this.getOrCreateMap(path).toJSON();
    return json && typeof json === 'object' ? (structuredClone(json) as Record<string, unknown>) : {};
  }

  private getNodesRoot(): LoroMap {
    return this.doc.getMap('nodes');
  }

  private writeNodeFields(
    nodeId: string,
    parentId: string | null,
    order: number,
    meta: Record<string, unknown>,
  ): boolean {
    const root = this.getNodesRoot();
    const nodeMap = root.ensureMergeableMap(nodeId);
    let dirty = false;

    const setIfChanged = (target: LoroMap, key: string, val: Value) => {
      const cur = target.get(key);
      if (cur === undefined || stableJson(cur) !== stableJson(val)) {
        target.set(key, val);
        dirty = true;
      }
    };

    setIfChanged(nodeMap, 'id', nodeId);
    setIfChanged(nodeMap, 'parentId', parentId ?? null);
    setIfChanged(nodeMap, 'order', Number.isFinite(order) ? order : 0);
    setIfChanged(nodeMap, 'deleted', false);

    const metaMap = nodeMap.ensureMergeableMap('meta');
    const cleanMeta = sanitizeForLoro(meta) as Record<string, Value>;
    const existingKeys = new Set<string>(metaMap.keys().map(String));
    for (const [k, v] of Object.entries(cleanMeta)) {
      setIfChanged(metaMap, k, v);
      existingKeys.delete(k);
    }
    for (const staleKey of existingKeys) {
      metaMap.delete(staleKey);
      dirty = true;
    }

    return dirty;
  }

  public upsertTreeNode(
    nodeId: string,
    parentId: string | null,
    order: number,
    meta: Record<string, unknown>,
    recordUndo = true,
    origin?: string,
  ): void {
    const dirty = this.writeNodeFields(nodeId, parentId, order, meta);
    if (dirty) {
      this.commitTx(recordUndo, origin);
    }
  }

  public moveTreeNode(
    nodeId: string,
    parentId: string | null,
    order: number,
    recordUndo = true,
    origin?: string,
  ): boolean {
    const root = this.getNodesRoot();
    const existing = root.get(nodeId);
    if (!existing) return false;
    const nodeMap = root.ensureMergeableMap(nodeId);
    if (nodeMap.get('deleted') === true) return false;
    let dirty = false;
    const nextParent = parentId ?? null;
    const nextOrder = Number.isFinite(order) ? order : 0;
    if (nodeMap.get('parentId') !== nextParent) {
      nodeMap.set('parentId', nextParent);
      dirty = true;
    }
    if (nodeMap.get('order') !== nextOrder) {
      nodeMap.set('order', nextOrder);
      dirty = true;
    }
    if (dirty) {
      this.commitTx(recordUndo, origin);
    }
    return true;
  }

  public deleteTreeNode(nodeId: string, recordUndo = true, origin?: string): boolean {
    const root = this.getNodesRoot();
    const existing = root.get(nodeId);
    if (!existing) return false;
    const nodeMap = root.ensureMergeableMap(nodeId);
    if (nodeMap.get('deleted') === true) return false;
    nodeMap.set('deleted', true);
    this.commitTx(recordUndo, origin);
    return true;
  }

  public getChildren(parentId: string | null): TreeNode[] {
    const raw = this.getNodesRoot().toJSON() as Record<string, Record<string, unknown>> | null;
    if (!raw || typeof raw !== 'object') return [];
    const out: TreeNode[] = [];
    for (const [key, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.deleted === true) continue;
      const entryParent =
        entry.parentId === null || entry.parentId === undefined ? null : String(entry.parentId);
      if (entryParent !== parentId) continue;
      const metaRaw =
        entry.meta && typeof entry.meta === 'object' ? (entry.meta as Record<string, unknown>) : {};
      out.push({
        id: typeof entry.id === 'string' && entry.id ? entry.id : key,
        parentId: entryParent,
        order: typeof entry.order === 'number' && Number.isFinite(entry.order) ? entry.order : 0,
        deleted: false,
        meta: structuredClone(metaRaw),
      });
    }
    out.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
    return out;
  }

  public undo(): boolean {
    if (!this.undoMgr.canUndo()) return false;
    this.lastLocalOrigin = 'undo';
    const ok = this.undoMgr.undo();
    if (ok) this.localUserEdited = true;
    return ok;
  }

  public redo(): boolean {
    if (!this.undoMgr.canRedo()) return false;
    this.lastLocalOrigin = 'redo';
    const ok = this.undoMgr.redo();
    if (ok) this.localUserEdited = true;
    return ok;
  }

  public canUndo(): boolean {
    return this.undoMgr.canUndo();
  }

  public canRedo(): boolean {
    return this.undoMgr.canRedo();
  }

  public hasLocalUserEdits(): boolean {
    return this.localUserEdited || this.undoMgr.canUndo() || this.undoMgr.canRedo();
  }

  public hasOps(): boolean {
    return this.doc.opCount() > 0 || this.doc.frontiers().length > 0;
  }

  public getLocalPeerOpCount(): number {
    const vv = this.doc.version();
    try {
      return vv.get(this.numericPeerId) ?? 0;
    } finally {
      try {
        vv.free();
      } catch (err) {
        console.warn('[daw-doc] failed to free version vector:', err);
      }
    }
  }

  public clearUndoHistory(): void {
    this.undoMgr.clear();
  }

  // ---------- Genuine Binary Loro CRDT Wire & Snapshot Serialization ----------

  public exportLoroSnapshot(): Uint8Array {
    return this.doc.export({ mode: 'snapshot' });
  }

  public exportLoroSnapshotBase64(): string {
    return bytesToBase64(this.exportLoroSnapshot());
  }

  public exportLoroUpdates(from?: VersionVector | Uint8Array): Uint8Array {
    if (!from) {
      return this.doc.export({ mode: 'update' });
    }
    const owned = from instanceof Uint8Array;
    const vv = owned ? VersionVector.decode(from) : from;
    try {
      return this.doc.export({ mode: 'update', from: vv });
    } finally {
      if (owned) {
        try {
          vv.free();
        } catch (err) {
          console.warn('[daw-doc] failed to free decoded version vector:', err);
        }
      }
    }
  }

  public exportVersionVector(): Uint8Array {
    const vv = this.doc.version();
    try {
      return vv.encode();
    } finally {
      try {
        vv.free();
      } catch (err) {
        console.warn('[daw-doc] failed to free version vector:', err);
      }
    }
  }

  public importLoroBytes(bytes: Uint8Array): ImportStatus | null {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return null;
    return this.doc.import(bytes);
  }

  public importLoroBase64(b64: string): boolean {
    const bytes = base64ToBytes(b64);
    if (bytes.byteLength === 0) return false;
    this.doc.import(bytes);
    return true;
  }

  /**
   * Cleanly replaces an unedited local doc with an authoritative room snapshot (plus any
   * previously parked remote updates) while preserving subscribers and firing zero local updates.
   */
  public rebaseWithSnapshot(
    snapshotBytes: Uint8Array,
    extraBlobs: readonly Uint8Array[] = [],
  ): ImportStatus | null {
    if (!(snapshotBytes instanceof Uint8Array) || snapshotBytes.byteLength === 0) return null;
    const probe = new LoroDoc();
    try {
      probe.import(snapshotBytes);
      if (probe.opCount() === 0 && probe.frontiers().length === 0) {
        return null;
      }
    } finally {
      try {
        probe.free();
      } catch (err) {
        console.warn('[daw-doc] failed to free snapshot probe doc:', err);
      }
    }

    this.localUserEdited = false;
    this.pendingLocalBytesQueue = [];
    this.lastLocalOrigin = undefined;
    this.initInnerDoc();

    let status = this.doc.import(snapshotBytes);
    for (const blob of extraBlobs) {
      if (!(blob instanceof Uint8Array) || blob.byteLength === 0) continue;
      try {
        status = this.doc.import(blob);
      } catch (err) {
        console.warn('[daw-doc] skipped malformed pending update during rebase:', err);
      }
    }
    return status;
  }

  public getLoroFrontiers(): LoroFrontier[] {
    return this.doc.frontiers().map((f) => ({ peer: f.peer, counter: f.counter }));
  }

  /**
   * Synchronizes the full DAW project snapshot into `LoroDoc` as a SINGLE atomic transaction.
   * Only writes changed fields so repeated calls with identical state produce zero commits / zero network traffic.
   */
  public syncFromProjectState(
    state: {
      songId: string;
      bpm: number;
      duration?: number;
      timeSignature?: [number, number];
      tracks: DAWTrack[];
      sectionEdits?: SectionEditRegion[];
      automationLanes?: AutomationLane[];
      modRoutes?: ModRoute[];
      auxReturns?: AuxReturns;
      auxBuses?: Record<number, string>;
      metronomeEnabled?: boolean;
      dimSolo?: boolean;
      monoMaster?: boolean;
      controlRoom?: ControlRoomState;
      tempoMap?: TempoNode[];
      meterMap?: MeterNode[];
      markers?: Marker[];
      vcaGroups?: VcaStrip[];
      modMacros?: [number, number, number, number];
      modSources?: GlobalModSource[];
      globalModRoutes?: GlobalModRoute[];
      editGroups?: EditGroup[];
      reviewComments?: ReviewComment[];
    },
    opts?: { recordUndo?: boolean; origin?: string },
  ): boolean {
    const proj = this.getOrCreateMap('project');
    let dirty = false;

    const setProjectKey = (key: string, raw: unknown) => {
      if (raw === undefined) return;
      const clean = sanitizeForLoro(raw);
      const cur = proj.get(key);
      if (cur === undefined || stableJson(cur) !== stableJson(clean)) {
        proj.set(key, clean);
        dirty = true;
      }
    };

    setProjectKey('songId', state.songId);
    setProjectKey('bpm', state.bpm);
    if (typeof state.duration === 'number' && Number.isFinite(state.duration)) {
      setProjectKey('duration', state.duration);
    }
    if (Array.isArray(state.timeSignature) && state.timeSignature.length === 2) {
      setProjectKey('timeSignature', state.timeSignature);
    }
    if (state.sectionEdits) setProjectKey('sectionEdits', state.sectionEdits);
    if (state.automationLanes) setProjectKey('automationLanes', state.automationLanes);
    if (state.modRoutes) setProjectKey('modRoutes', state.modRoutes);
    if (state.auxReturns) setProjectKey('auxReturns', state.auxReturns);
    if (state.auxBuses) setProjectKey('auxBuses', state.auxBuses);
    if (typeof state.metronomeEnabled === 'boolean') setProjectKey('metronomeEnabled', state.metronomeEnabled);
    if (typeof state.dimSolo === 'boolean') setProjectKey('dimSolo', state.dimSolo);
    if (typeof state.monoMaster === 'boolean') setProjectKey('monoMaster', state.monoMaster);
    if (state.controlRoom) setProjectKey('controlRoom', state.controlRoom);
    if (Array.isArray(state.tempoMap)) setProjectKey('tempoMap', state.tempoMap);
    if (Array.isArray(state.meterMap)) setProjectKey('meterMap', state.meterMap);
    if (Array.isArray(state.markers)) setProjectKey('markers', state.markers);
    if (Array.isArray(state.vcaGroups)) setProjectKey('vcaGroups', state.vcaGroups);
    if (Array.isArray(state.modMacros)) setProjectKey('modMacros', state.modMacros);
    if (Array.isArray(state.modSources)) setProjectKey('modSources', state.modSources);
    if (Array.isArray(state.globalModRoutes)) setProjectKey('globalModRoutes', state.globalModRoutes);
    if (Array.isArray(state.editGroups)) setProjectKey('editGroups', state.editGroups);
    if (Array.isArray(state.reviewComments)) setProjectKey('reviewComments', state.reviewComments);

    const activeTrackIds = new Set<string>();
    state.tracks.forEach((track, idx) => {
      activeTrackIds.add(track.id);
      const vol = track.mixer?.volume ?? track.volume;
      const pan = track.mixer?.pan ?? track.pan;
      const muted = Boolean(track.mixer?.muted ?? track.muted);
      const solo = Boolean(track.mixer?.solo ?? track.solo);
      const normalizedMixer = { volume: vol, pan, muted, solo };
      const normalizedFx = track.fx ? { ...DEFAULT_FX, ...track.fx } : structuredClone(DEFAULT_FX);
      const normalizedBus = track.bus ? { ...DEFAULT_BUS, ...track.bus } : createDefaultBus();
      const normalizedSpatial = track.spatial
        ? { ...DEFAULT_SPATIAL, ...track.spatial }
        : createDefaultSpatial();
      const meta: Record<string, unknown> = {
        id: track.id,
        name: track.name,
        type: track.type,
        ...(track.kind ? { kind: track.kind } : {}),
        ...(track.instrumentKind ? { instrumentKind: track.instrumentKind } : {}),
        color: track.color,
        volume: vol,
        pan,
        muted,
        solo,
        ...(track.mounted !== undefined ? { mounted: track.mounted } : {}),
        ...(track.originalUrl ? { originalUrl: track.originalUrl } : {}),
        ...(track.layerName ? { layerName: track.layerName } : {}),
        ...(track.stemId ? { stemId: track.stemId } : {}),
        mixer: normalizedMixer,
        fx: normalizedFx,
        bus: normalizedBus as Bus,
        spatial: normalizedSpatial as Spatial,
        devices: (track.devices ?? []) as Device[],
        clips: stripTrackClipsForDoc(track.clips),
        ...(track.pianoRollNotes ? { pianoRollNotes: track.pianoRollNotes as PianoRollNote[] } : {}),
        ...(track.midiNotes ? { midiNotes: track.midiNotes as PianoRollNote[] } : {}),
        ...(track.sequencerVoices ? { sequencerVoices: track.sequencerVoices as SequencerVoice[] } : {}),
        ...(track.drumPattern ? { drumPattern: track.drumPattern as SequencerVoice[] } : {}),
        ...(track.samplerZones ? { samplerZones: track.samplerZones as SamplerZone[] } : {}),
        ...(typeof track.strudelCode === 'string' ? { strudelCode: track.strudelCode } : {}),
        ...(typeof track.patternCode === 'string' ? { patternCode: track.patternCode } : {}),
        sculpt: (track.sculpt ?? createDefaultWaveSculpt()) as WaveSculptState,
        ...(Array.isArray(track.pitchBlobs) ? { pitchBlobs: track.pitchBlobs as PitchBlob[] } : {}),
        ...(track.takeLanes ? { takeLanes: track.takeLanes as TakeLane[] } : {}),
        ...(typeof track.autoMode === 'string' ? { autoMode: track.autoMode } : {}),
        ...(typeof track.armed === 'boolean' ? { armed: track.armed } : {}),
        ...(typeof track.monitor === 'string' ? { monitor: track.monitor } : {}),
        ...(typeof track.inputChannel === 'string' ? { inputChannel: track.inputChannel } : {}),
        ...(track.frozen
          ? {
              frozen: {
                ...(track.frozen.opfsKey ? { opfsKey: track.frozen.opfsKey } : {}),
                clips: stripTrackClipsForDoc(track.frozen.clips),
                devices: track.frozen.devices,
              },
            }
          : {}),
      };
      if (this.writeNodeFields(track.id, 'tracks', idx, meta)) {
        dirty = true;
      }
    });

    const nodesRoot = this.getNodesRoot();
    for (const existing of this.getChildren('tracks')) {
      if (!activeTrackIds.has(existing.id)) {
        const nodeMap = nodesRoot.ensureMergeableMap(existing.id);
        if (nodeMap.get('deleted') !== true) {
          nodeMap.set('deleted', true);
          dirty = true;
        }
      }
    }

    if (dirty) {
      const recordUndo = opts?.recordUndo ?? false;
      this.commitTx(recordUndo, opts?.origin ?? (recordUndo ? 'local:project' : 'sync:project'));
    }
    return dirty;
  }

  /**
   * Extracts a clean structured DAW project snapshot from the current `LoroDoc` state
   * for hydrating Zustand + `dawEngine` / `dspHost` / `wclapHost`.
   */
  public extractProjectState(): LoroProjectState | null {
    const project = this.getMapAll('project');
    const trackNodes = this.getChildren('tracks');
    const hasProjectKeys = Object.keys(project).length > 0;
    if (!hasProjectKeys && trackNodes.length === 0) return null;

    const tracks: DAWTrack[] = trackNodes.map((node) => {
      const m = node.meta;
      const vol = typeof m.volume === 'number' && Number.isFinite(m.volume) ? m.volume : 1;
      const pan = typeof m.pan === 'number' && Number.isFinite(m.pan) ? m.pan : 0;
      const muted = Boolean(m.muted);
      const solo = Boolean(m.solo);
      const rawMixer =
        m.mixer && typeof m.mixer === 'object' ? (m.mixer as Record<string, unknown>) : undefined;
      return {
        id: String(m.id ?? node.id),
        name: String(m.name ?? node.id),
        type: (typeof m.type === 'string' ? m.type : 'stem') as DAWTrack['type'],
        ...(m.kind === 'bus' ? { kind: 'bus' as const } : {}),
        ...(typeof m.instrumentKind === 'string'
          ? { instrumentKind: m.instrumentKind as DAWTrack['instrumentKind'] }
          : {}),
        color:
          typeof m.color === 'string'
            ? m.color
            : tokenColor(resolveLaneToken(String(m.name ?? m.type ?? ''))),
        volume: vol,
        pan,
        muted,
        solo,
        mixer: {
          volume: typeof rawMixer?.volume === 'number' ? rawMixer.volume : vol,
          pan: typeof rawMixer?.pan === 'number' ? rawMixer.pan : pan,
          muted: typeof rawMixer?.muted === 'boolean' ? rawMixer.muted : muted,
          solo: typeof rawMixer?.solo === 'boolean' ? rawMixer.solo : solo,
        },
        ...(typeof m.mounted === 'boolean' ? { mounted: m.mounted } : {}),
        ...(typeof m.originalUrl === 'string' ? { originalUrl: m.originalUrl } : {}),
        ...(typeof m.layerName === 'string' ? { layerName: m.layerName } : {}),
        ...(typeof m.stemId === 'string' ? { stemId: m.stemId } : {}),
        fx:
          m.fx && typeof m.fx === 'object'
            ? { ...DEFAULT_FX, ...(m.fx as DAWTrack['fx']) }
            : structuredClone(DEFAULT_FX),
        bus:
          m.bus && typeof m.bus === 'object'
            ? { ...DEFAULT_BUS, ...(m.bus as Bus) }
            : createDefaultBus(),
        spatial:
          m.spatial && typeof m.spatial === 'object'
            ? { ...DEFAULT_SPATIAL, ...(m.spatial as Spatial) }
            : createDefaultSpatial(),
        devices: Array.isArray(m.devices) ? (m.devices as Device[]) : [],
        clips: Array.isArray(m.clips) ? (m.clips as DAWClip[]) : [],
        ...(Array.isArray(m.pianoRollNotes) ? { pianoRollNotes: m.pianoRollNotes as PianoRollNote[] } : {}),
        ...(Array.isArray(m.midiNotes) ? { midiNotes: m.midiNotes as PianoRollNote[] } : {}),
        ...(Array.isArray(m.sequencerVoices)
          ? { sequencerVoices: m.sequencerVoices as SequencerVoice[] }
          : {}),
        ...(Array.isArray(m.drumPattern) ? { drumPattern: m.drumPattern as SequencerVoice[] } : {}),
        ...(Array.isArray(m.samplerZones) ? { samplerZones: m.samplerZones as SamplerZone[] } : {}),
        ...(typeof m.strudelCode === 'string' ? { strudelCode: m.strudelCode } : {}),
        ...(typeof m.patternCode === 'string' ? { patternCode: m.patternCode } : {}),
        ...(m.sculpt && typeof m.sculpt === 'object' ? { sculpt: m.sculpt as WaveSculptState } : {}),
        ...(Array.isArray(m.pitchBlobs) ? { pitchBlobs: m.pitchBlobs as PitchBlob[] } : {}),
        ...(Array.isArray(m.takeLanes) ? { takeLanes: m.takeLanes as TakeLane[] } : {}),
        ...(typeof m.autoMode === 'string' ? { autoMode: m.autoMode as DAWTrack['autoMode'] } : {}),
        ...(typeof m.armed === 'boolean' ? { armed: m.armed, recordArmed: m.armed } : {}),
        ...(typeof m.monitor === 'string' ? { monitor: m.monitor as DAWTrack['monitor'] } : {}),
        ...(m.inputChannel === 'stereo' || m.inputChannel === 'left' || m.inputChannel === 'right'
          ? { inputChannel: m.inputChannel }
          : {}),
        ...(m.frozen && typeof m.frozen === 'object' ? { frozen: m.frozen as Freeze } : {}),
      };
    });

    const tsRaw = project.timeSignature;
    const timeSignature: [number, number] | undefined =
      Array.isArray(tsRaw) &&
      tsRaw.length === 2 &&
      typeof tsRaw[0] === 'number' &&
      typeof tsRaw[1] === 'number'
        ? [tsRaw[0], tsRaw[1]]
        : undefined;

    return {
      songId: typeof project.songId === 'string' ? project.songId : '',
      bpm: typeof project.bpm === 'number' && Number.isFinite(project.bpm) ? project.bpm : 120,
      ...(typeof project.duration === 'number' && Number.isFinite(project.duration)
        ? { duration: project.duration }
        : {}),
      ...(timeSignature ? { timeSignature } : {}),
      tracks,
      ...(Array.isArray(project.sectionEdits)
        ? { sectionEdits: project.sectionEdits as SectionEditRegion[] }
        : {}),
      ...(Array.isArray(project.automationLanes)
        ? { automationLanes: project.automationLanes as AutomationLane[] }
        : {}),
      ...(Array.isArray(project.modRoutes) ? { modRoutes: project.modRoutes as ModRoute[] } : {}),
      ...(project.auxReturns && typeof project.auxReturns === 'object'
        ? { auxReturns: project.auxReturns as AuxReturns }
        : {}),
      ...(project.auxBuses && typeof project.auxBuses === 'object'
        ? { auxBuses: project.auxBuses as Record<number, string> }
        : {}),
      ...(typeof project.metronomeEnabled === 'boolean' ? { metronomeEnabled: project.metronomeEnabled } : {}),
      ...(typeof project.dimSolo === 'boolean' ? { dimSolo: project.dimSolo } : {}),
      ...(typeof project.monoMaster === 'boolean' ? { monoMaster: project.monoMaster } : {}),
      ...(project.controlRoom && typeof project.controlRoom === 'object'
        ? {
            controlRoom: {
              ...createDefaultControlRoomState(),
              ...(project.controlRoom as Partial<ControlRoomState>),
            },
          }
        : {}),
      ...(Array.isArray(project.tempoMap) ? { tempoMap: project.tempoMap as TempoNode[] } : {}),
      ...(Array.isArray(project.meterMap) ? { meterMap: project.meterMap as MeterNode[] } : {}),
      ...(Array.isArray(project.markers) ? { markers: project.markers as Marker[] } : {}),
      ...(Array.isArray(project.vcaGroups) ? { vcaGroups: project.vcaGroups as VcaStrip[] } : {}),
      ...(Array.isArray(project.modMacros) && project.modMacros.length === 4
        ? { modMacros: project.modMacros as [number, number, number, number] }
        : {}),
      ...(Array.isArray(project.modSources)
        ? { modSources: project.modSources as GlobalModSource[] }
        : {}),
      ...(Array.isArray(project.globalModRoutes)
        ? { globalModRoutes: project.globalModRoutes as GlobalModRoute[] }
        : {}),
      ...(Array.isArray(project.editGroups) ? { editGroups: project.editGroups as EditGroup[] } : {}),
      ...(Array.isArray(project.reviewComments)
        ? { reviewComments: project.reviewComments as ReviewComment[] }
        : {}),
    };
  }
}

export function hasPendingImports(status: ImportStatus | null | undefined): boolean {
  if (!status || !status.pending) return false;
  if (status.pending instanceof Map) return status.pending.size > 0;
  return Object.keys(status.pending as Record<string, unknown>).length > 0;
}

export function hasSuccessfulImports(status: ImportStatus | null | undefined): boolean {
  if (!status || !status.success) return false;
  if (status.success instanceof Map) return status.success.size > 0;
  return Object.keys(status.success as Record<string, unknown>).length > 0;
}

export function createDawDoc(peer?: string, opts?: { mergeIntervalMs?: number }): DawDoc {
  return new DawDoc(peer, opts);
}

export type { ImportStatus };
export * from './sync';
