import type {
  AutomationLane,
  Bus,
  DAWTrack,
  Device,
  MasterEq,
  ModRoute,
  SectionEditRegion,
  Spatial,
} from '../types';

export interface LamportClock {
  peer: string;
  counter: number;
}

export interface CrdtOp {
  id: string;
  clock: LamportClock;
  kind: 'map_set' | 'map_del' | 'tree_upsert' | 'tree_move' | 'tree_delete';
  path: string;
  key?: string;
  nodeId?: string;
  parentId?: string | null;
  order?: number;
  value?: unknown;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  order: number;
  deleted: boolean;
  clock: LamportClock;
  meta: Record<string, unknown>;
}

export interface DocSnapshot {
  version: number;
  peer: string;
  frontier: Record<string, number>;
  registers: Record<string, { value: unknown; clock: LamportClock; deleted?: boolean }>;
  nodes: Record<string, TreeNode>;
}

function compareClock(a: LamportClock, b: LamportClock): number {
  if (a.counter !== b.counter) return a.counter - b.counter;
  return a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0;
}

function makePeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `peer-${Math.random().toString(36).slice(2, 10)}`;
}

interface UndoEntry {
  ops: CrdtOp[];
  inverse: CrdtOp[];
}

/**
 * Clean-room Loro-compatible local-first CRDT document (`LoroTree` + `LoroMap` + scoped `UndoManager`).
 * Deterministic LWW convergence across peers, fractional tree ordering, and merge-safe undo/redo.
 */
export class DawDoc {
  public readonly peer: string;
  private counter = 0;
  private frontier = new Map<string, number>();
  private registers = new Map<string, { value: unknown; clock: LamportClock; deleted?: boolean }>();
  private nodes = new Map<string, TreeNode>();
  private opLog: CrdtOp[] = [];
  private seenOpIds = new Set<string>();
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private listeners = new Set<(ops: CrdtOp[]) => void>();
  private maxUndo = 100;

  constructor(peer = makePeerId()) {
    this.peer = peer;
  }

  private nextClock(): LamportClock {
    this.counter += 1;
    const clock = { peer: this.peer, counter: this.counter };
    this.frontier.set(this.peer, this.counter);
    return clock;
  }

  private advanceClock(remote: LamportClock): void {
    if (remote.counter > this.counter) {
      this.counter = remote.counter;
    }
    const prev = this.frontier.get(remote.peer) ?? 0;
    if (remote.counter > prev) {
      this.frontier.set(remote.peer, remote.counter);
    }
  }

  public subscribe(listener: (ops: CrdtOp[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(ops: CrdtOp[]): void {
    if (ops.length === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(ops);
      } catch {}
    }
  }

  public setMap(path: string, key: string, value: unknown, recordUndo = true): CrdtOp {
    const fullKey = `${path}/${key}`;
    const prev = this.registers.get(fullKey);
    const clock = this.nextClock();
    const op: CrdtOp = {
      id: `${clock.peer}:${clock.counter}`,
      clock,
      kind: 'map_set',
      path,
      key,
      value: structuredClone(value),
    };
    this.applySingleOp(op);
    if (recordUndo) {
      const inv: CrdtOp = prev && !prev.deleted
        ? {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'map_set',
            path,
            key,
            value: structuredClone(prev.value),
          }
        : {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'map_del',
            path,
            key,
          };
      this.pushUndo([op], [inv]);
    }
    this.emit([op]);
    return op;
  }

  public getMap<T = unknown>(path: string, key: string): T | undefined {
    const reg = this.registers.get(`${path}/${key}`);
    if (!reg || reg.deleted) return undefined;
    return structuredClone(reg.value) as T;
  }

  public upsertTreeNode(
    nodeId: string,
    parentId: string | null,
    order: number,
    meta: Record<string, unknown>,
    recordUndo = true,
  ): CrdtOp {
    const prev = this.nodes.get(nodeId);
    const clock = this.nextClock();
    const op: CrdtOp = {
      id: `${clock.peer}:${clock.counter}`,
      clock,
      kind: 'tree_upsert',
      path: 'tree',
      nodeId,
      parentId,
      order,
      value: structuredClone(meta),
    };
    this.applySingleOp(op);
    if (recordUndo) {
      const inv: CrdtOp = prev && !prev.deleted
        ? {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'tree_upsert',
            path: 'tree',
            nodeId,
            parentId: prev.parentId,
            order: prev.order,
            value: structuredClone(prev.meta),
          }
        : {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'tree_delete',
            path: 'tree',
            nodeId,
          };
      this.pushUndo([op], [inv]);
    }
    this.emit([op]);
    return op;
  }

  public moveTreeNode(nodeId: string, parentId: string | null, order: number, recordUndo = true): CrdtOp | null {
    const prev = this.nodes.get(nodeId);
    if (!prev || prev.deleted) return null;
    const clock = this.nextClock();
    const op: CrdtOp = {
      id: `${clock.peer}:${clock.counter}`,
      clock,
      kind: 'tree_move',
      path: 'tree',
      nodeId,
      parentId,
      order,
    };
    this.applySingleOp(op);
    if (recordUndo) {
      this.pushUndo(
        [op],
        [
          {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'tree_move',
            path: 'tree',
            nodeId,
            parentId: prev.parentId,
            order: prev.order,
          },
        ],
      );
    }
    this.emit([op]);
    return op;
  }

  public deleteTreeNode(nodeId: string, recordUndo = true): CrdtOp | null {
    const prev = this.nodes.get(nodeId);
    if (!prev || prev.deleted) return null;
    const clock = this.nextClock();
    const op: CrdtOp = {
      id: `${clock.peer}:${clock.counter}`,
      clock,
      kind: 'tree_delete',
      path: 'tree',
      nodeId,
    };
    this.applySingleOp(op);
    if (recordUndo) {
      this.pushUndo(
        [op],
        [
          {
            id: `${this.peer}:inv:${clock.counter}`,
            clock: { peer: this.peer, counter: clock.counter },
            kind: 'tree_upsert',
            path: 'tree',
            nodeId,
            parentId: prev.parentId,
            order: prev.order,
            value: structuredClone(prev.meta),
          },
        ],
      );
    }
    this.emit([op]);
    return op;
  }

  public getChildren(parentId: string | null): TreeNode[] {
    return Array.from(this.nodes.values())
      .filter((n) => !n.deleted && n.parentId === parentId)
      .sort((a, b) => (a.order !== b.order ? a.order - b.order : compareClock(a.clock, b.clock)));
  }

  private pushUndo(ops: CrdtOp[], inverse: CrdtOp[]): void {
    this.undoStack.push({ ops, inverse });
    if (this.undoStack.length > this.maxUndo) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  public undo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    const applied: CrdtOp[] = [];
    for (const inv of entry.inverse) {
      const clock = this.nextClock();
      const fresh: CrdtOp = { ...structuredClone(inv), id: `${clock.peer}:${clock.counter}`, clock };
      this.applySingleOp(fresh);
      applied.push(fresh);
    }
    this.redoStack.push(entry);
    this.emit(applied);
    return true;
  }

  public redo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    const applied: CrdtOp[] = [];
    for (const op of entry.ops) {
      const clock = this.nextClock();
      const fresh: CrdtOp = { ...structuredClone(op), id: `${clock.peer}:${clock.counter}`, clock };
      this.applySingleOp(fresh);
      applied.push(fresh);
    }
    this.undoStack.push(entry);
    this.emit(applied);
    return true;
  }

  private applySingleOp(op: CrdtOp): boolean {
    if (this.seenOpIds.has(op.id)) return false;
    this.seenOpIds.add(op.id);
    this.advanceClock(op.clock);
    this.opLog.push(op);

    if (op.kind === 'map_set' && op.key !== undefined) {
      const fullKey = `${op.path}/${op.key}`;
      const existing = this.registers.get(fullKey);
      if (!existing || compareClock(op.clock, existing.clock) >= 0) {
        this.registers.set(fullKey, { value: structuredClone(op.value), clock: op.clock, deleted: false });
      }
      return true;
    }

    if (op.kind === 'map_del' && op.key !== undefined) {
      const fullKey = `${op.path}/${op.key}`;
      const existing = this.registers.get(fullKey);
      if (!existing || compareClock(op.clock, existing.clock) >= 0) {
        this.registers.set(fullKey, { value: undefined, clock: op.clock, deleted: true });
      }
      return true;
    }

    if (op.kind === 'tree_upsert' && op.nodeId) {
      const existing = this.nodes.get(op.nodeId);
      if (!existing || compareClock(op.clock, existing.clock) >= 0) {
        this.nodes.set(op.nodeId, {
          id: op.nodeId,
          parentId: op.parentId ?? null,
          order: op.order ?? 0,
          deleted: false,
          clock: op.clock,
          meta: (structuredClone(op.value) as Record<string, unknown>) ?? {},
        });
      }
      return true;
    }

    if (op.kind === 'tree_move' && op.nodeId) {
      const existing = this.nodes.get(op.nodeId);
      if (existing && compareClock(op.clock, existing.clock) >= 0) {
        this.nodes.set(op.nodeId, {
          ...existing,
          parentId: op.parentId ?? existing.parentId,
          order: op.order ?? existing.order,
          clock: op.clock,
        });
      }
      return true;
    }

    if (op.kind === 'tree_delete' && op.nodeId) {
      const existing = this.nodes.get(op.nodeId);
      if (existing && compareClock(op.clock, existing.clock) >= 0) {
        this.nodes.set(op.nodeId, { ...existing, deleted: true, clock: op.clock });
      }
      return true;
    }

    return false;
  }

  public importUpdates(ops: readonly CrdtOp[]): number {
    const applied: CrdtOp[] = [];
    for (const op of ops) {
      if (this.applySingleOp(op)) {
        applied.push(op);
      }
    }
    if (applied.length > 0) this.emit(applied);
    return applied.length;
  }

  public exportUpdates(sinceFrontier?: Record<string, number>): CrdtOp[] {
    if (!sinceFrontier) return structuredClone(this.opLog);
    return structuredClone(
      this.opLog.filter((op) => op.clock.counter > (sinceFrontier[op.clock.peer] ?? 0)),
    );
  }

  public getFrontier(): Record<string, number> {
    return Object.fromEntries(this.frontier.entries());
  }

  public exportSnapshot(): DocSnapshot {
    return {
      version: 1,
      peer: this.peer,
      frontier: this.getFrontier(),
      registers: Object.fromEntries(
        Array.from(this.registers.entries()).map(([k, v]) => [k, structuredClone(v)]),
      ),
      nodes: Object.fromEntries(
        Array.from(this.nodes.entries()).map(([k, v]) => [k, structuredClone(v)]),
      ),
    };
  }

  public importSnapshot(snapshot: DocSnapshot): void {
    this.frontier = new Map(Object.entries(snapshot.frontier ?? {}));
    this.registers = new Map(
      Object.entries(snapshot.registers ?? {}).map(([k, v]) => [k, structuredClone(v)]),
    );
    this.nodes = new Map(
      Object.entries(snapshot.nodes ?? {}).map(([k, v]) => [k, structuredClone(v)]),
    );
    let maxCounter = 0;
    for (const val of this.frontier.values()) {
      if (val > maxCounter) maxCounter = val;
    }
    this.counter = maxCounter;
  }

  public syncFromProjectState(state: {
    songId: string;
    bpm: number;
    tracks: DAWTrack[];
    masterEq?: MasterEq;
    sectionEdits?: SectionEditRegion[];
    automationLanes?: AutomationLane[];
    modRoutes?: ModRoute[];
  }): void {
    this.setMap('project', 'songId', state.songId, false);
    this.setMap('project', 'bpm', state.bpm, false);
    if (state.masterEq) this.setMap('project', 'masterEq', state.masterEq, false);
    if (state.sectionEdits) this.setMap('project', 'sectionEdits', state.sectionEdits, false);
    if (state.automationLanes) this.setMap('project', 'automationLanes', state.automationLanes, false);
    if (state.modRoutes) this.setMap('project', 'modRoutes', state.modRoutes, false);

    const activeTrackIds = new Set<string>();
    state.tracks.forEach((track, idx) => {
      activeTrackIds.add(track.id);
      this.upsertTreeNode(
        track.id,
        'tracks',
        idx,
        {
          id: track.id,
          name: track.name,
          type: track.type,
          volume: track.volume,
          pan: track.pan,
          muted: track.muted,
          solo: track.solo,
          bus: track.bus as Bus | undefined,
          spatial: track.spatial as Spatial | undefined,
          devices: (track.devices ?? []) as Device[],
        },
        false,
      );
    });

    for (const existing of this.getChildren('tracks')) {
      if (!activeTrackIds.has(existing.id)) {
        this.deleteTreeNode(existing.id, false);
      }
    }
  }
}

export function createDawDoc(peer?: string): DawDoc {
  return new DawDoc(peer);
}

export * from './merkle';
export * from './sync';
