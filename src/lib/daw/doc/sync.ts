import type { CrdtOp, DawDoc } from './index';

export type RoomRole = 'owner' | 'editor' | 'viewer';

export interface RoomPresence {
  peer: string;
  label: string;
  role: RoomRole;
  playheadSec: number;
  selectedTrackId: string;
  updatedAt: number;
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
