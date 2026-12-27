/**
 * Static Vite `?worker` Pool & Typed RPC Dispatch (`worker/pool.ts`)
 * - Lazy-instantiates 4 dedicated ES module Workers (`bounce`, `spectral`, `mir`, `opfs`)
 * - Zero `.toString()` Blob hacks, zero CSP `blob:` requirements
 * - Clean in-process execution in headless Node/jsdom Vitest when `Worker` is absent
 */

import type { BounceWorkerRequest, BounceWorkerResponse } from './bounce';
import {
  handleMirRequest,
  type MirWorkerRequest,
  type MirWorkerResponse,
} from './mir';
import {
  detectJspiSupport,
  handleOpfsRequest,
  type OpfsWorkerRequest,
  type OpfsWorkerResponse,
} from './opfs';

export { detectJspiSupport };
import {
  handleSpectralRequest,
  type SpectralWorkerRequest,
  type SpectralWorkerResponse,
} from './spectral';

type WorkerChannelName = 'bounce' | 'spectral' | 'mir' | 'opfs';

interface WorkerChannel<Res extends { id: number; ok: boolean; error?: string }> {
  worker: Worker | null;
  loading: Promise<Worker | null> | null;
  failed: boolean;
  seq: number;
  pending: Map<number, { resolve: (res: Res) => void; reject: (err: Error) => void }>;
}

function createChannel<Res extends { id: number; ok: boolean; error?: string }>(): WorkerChannel<Res> {
  return {
    worker: null,
    loading: null,
    failed: false,
    seq: 0,
    pending: new Map(),
  };
}

const bounceCh = createChannel<BounceWorkerResponse>();
const spectralCh = createChannel<SpectralWorkerResponse>();
const mirCh = createChannel<MirWorkerResponse>();
const opfsCh = createChannel<OpfsWorkerResponse>();

function canUseWorkers(): boolean {
  return typeof Worker !== 'undefined' && typeof window !== 'undefined';
}

async function spawnWorker(name: WorkerChannelName): Promise<Worker | null> {
  if (!canUseWorkers()) return null;
  try {
    switch (name) {
      case 'bounce': {
        const { default: BounceWorker } = await import('./bounce?worker');
        return new BounceWorker();
      }
      case 'spectral': {
        const { default: SpectralWorker } = await import('./spectral?worker');
        return new SpectralWorker();
      }
      case 'mir': {
        const { default: MirWorker } = await import('./mir?worker');
        return new MirWorker();
      }
      case 'opfs': {
        const { default: OpfsWorker } = await import('./opfs?worker');
        return new OpfsWorker();
      }
    }
  } catch (err) {
    console.warn(`[worker/pool] Failed to spawn ${name} worker, running in-process:`, err);
    return null;
  }
}

async function ensureChannelWorker<
  Res extends { id: number; ok: boolean; error?: string },
>(
  name: WorkerChannelName,
  ch: WorkerChannel<Res>,
): Promise<Worker | null> {
  if (ch.worker) return ch.worker;
  if (ch.failed || !canUseWorkers()) return null;
  if (ch.loading) return ch.loading;

  ch.loading = spawnWorker(name)
    .then((worker) => {
      ch.loading = null;
      if (!worker) {
        ch.failed = true;
        return null;
      }
      worker.onmessage = (ev: MessageEvent<Res>) => {
        const msg = ev.data;
        if (!msg || typeof msg.id !== 'number') return;
        const entry = ch.pending.get(msg.id);
        if (!entry) return;
        ch.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          entry.reject(new Error(msg.error || 'Audio processing failed'));
        }
      };
      worker.onerror = () => {
        ch.worker = null;
        ch.failed = true;
        for (const [, p] of ch.pending.entries()) {
          p.reject(new Error('Audio processing was interrupted'));
        }
        ch.pending.clear();
      };
      ch.worker = worker;
      return worker;
    })
    .catch((err) => {
      console.warn(`[worker/pool] Worker channel ${name} init failed:`, err);
      ch.loading = null;
      ch.failed = true;
      return null;
    });

  return ch.loading;
}

function sendViaChannel<
  Req extends { id: number },
  Res extends { id: number; ok: boolean; error?: string },
>(
  worker: Worker,
  ch: WorkerChannel<Res>,
  req: Req,
  transfer: Transferable[],
): Promise<Res> {
  return new Promise<Res>((resolve, reject) => {
    ch.pending.set(req.id, { resolve, reject });
    try {
      worker.postMessage(req, transfer);
    } catch (err: unknown) {
      ch.pending.delete(req.id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;

export async function callBounceWorker<R extends BounceWorkerResponse>(
  payload: DistributiveOmit<BounceWorkerRequest, 'id'>,
  transfer: Transferable[] = [],
): Promise<R> {
  const id = ++bounceCh.seq;
  const req = { ...payload, id } as BounceWorkerRequest;
  const worker = await ensureChannelWorker('bounce', bounceCh);
  if (worker) {
    return (await sendViaChannel(worker, bounceCh, req, transfer)) as R;
  }
  const { handleBounceRequest } = await import('./bounce');
  const { response } = await handleBounceRequest(req);
  if (!response.ok) throw new Error(response.error);
  return response as R;
}

export async function callSpectralWorker<R extends SpectralWorkerResponse>(
  payload: DistributiveOmit<SpectralWorkerRequest, 'id'>,
  transfer: Transferable[] = [],
): Promise<R> {
  const id = ++spectralCh.seq;
  const req = { ...payload, id } as SpectralWorkerRequest;
  const worker = await ensureChannelWorker('spectral', spectralCh);
  if (worker) {
    return (await sendViaChannel(worker, spectralCh, req, transfer)) as R;
  }
  const { response } = await handleSpectralRequest(req);
  if (!response.ok) throw new Error(response.error);
  return response as R;
}

export async function callMirWorker<R extends MirWorkerResponse>(
  payload: DistributiveOmit<MirWorkerRequest, 'id'>,
  transfer: Transferable[] = [],
): Promise<R> {
  const id = ++mirCh.seq;
  const req = { ...payload, id } as MirWorkerRequest;
  const worker = await ensureChannelWorker('mir', mirCh);
  if (worker) {
    return (await sendViaChannel(worker, mirCh, req, transfer)) as R;
  }
  const { response } = await handleMirRequest(req);
  if (!response.ok) throw new Error(response.error);
  return response as R;
}

export async function callOpfsWorker<R extends OpfsWorkerResponse>(
  payload: DistributiveOmit<OpfsWorkerRequest, 'id'>,
  transfer: Transferable[] = [],
): Promise<R> {
  const id = ++opfsCh.seq;
  const req = { ...payload, id } as OpfsWorkerRequest;
  const worker = await ensureChannelWorker('opfs', opfsCh);
  if (worker) {
    return (await sendViaChannel(worker, opfsCh, req, transfer)) as R;
  }
  const { response } = await handleOpfsRequest(req);
  if (!response.ok) throw new Error(response.error);
  return response as R;
}

export function disposeWorkerChannel(name: WorkerChannelName): void {
  const ch =
    name === 'bounce'
      ? bounceCh
      : name === 'spectral'
        ? spectralCh
        : name === 'mir'
          ? mirCh
          : opfsCh;
  if (ch.worker) {
    ch.worker.terminate();
    ch.worker = null;
  }
  ch.loading = null;
  ch.failed = false;
  for (const [, p] of ch.pending.entries()) {
    p.reject(new Error('Audio processing stopped'));
  }
  ch.pending.clear();
}

export function disposeAllWorkers(): void {
  disposeWorkerChannel('bounce');
  disposeWorkerChannel('spectral');
  disposeWorkerChannel('mir');
  disposeWorkerChannel('opfs');
}

export const opfsStore = {
  async put(key: string, bytes: ArrayBuffer | Uint8Array, contentType?: string) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const copy = new ArrayBuffer(view.byteLength);
    new Uint8Array(copy).set(view);
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'put' }>>(
      { kind: 'put', key, bytes: copy, contentType },
      [copy],
    );
    return res.entry;
  },
  async get(key: string) {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'get' }>>({
      kind: 'get',
      key,
    });
    return { bytes: res.bytes, entry: res.entry };
  },
  async readRange(key: string, byteOffset: number, byteLen: number) {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'readRange' }>>({
      kind: 'readRange',
      key,
      byteOffset,
      byteLen,
    });
    return {
      bytes: res.bytes,
      entry: res.entry,
      byteOffset: res.byteOffset,
      totalBytes: res.totalBytes,
    };
  },
  async saveAutosave(songId: string, payload: Uint8Array) {
    return this.put(`autosave:${songId}`, payload, 'application/octet-stream');
  },
  async loadAutosave(songId: string): Promise<Uint8Array | null> {
    const res = await this.get(`autosave:${songId}`);
    return res.bytes && res.bytes.byteLength > 0 ? new Uint8Array(res.bytes) : null;
  },
  openVirtualSampleStream(key: string, chunkBytes = 262_144) {
    let cursor = 0;
    let knownTotal: number | null = null;
    const safeChunk = Math.max(4096, Math.round(chunkBytes));
    const jspi = detectJspiSupport();
    return {
      get offset() {
        return cursor;
      },
      get totalBytes() {
        return knownTotal;
      },
      get jspi() {
        return jspi;
      },
      async readNext(length = safeChunk): Promise<Uint8Array | null> {
        const res = await opfsStore.readRange(key, cursor, Math.max(1, Math.round(length)));
        knownTotal = res.totalBytes;
        if (!res.bytes || res.bytes.byteLength === 0) return null;
        cursor += res.bytes.byteLength;
        return new Uint8Array(res.bytes);
      },
      seek(byteOffset: number) {
        cursor = Math.max(0, Math.round(byteOffset));
      },
    };
  },
  async readStreamed(key: string, chunkBytes = 262_144): Promise<Uint8Array | null> {
    const stream = this.openVirtualSampleStream(key, chunkBytes);
    const first = await stream.readNext();
    if (!first || first.byteLength === 0) return null;
    const total = stream.totalBytes ?? first.byteLength;
    if (first.byteLength >= total) {
      return first;
    }
    const out = new Uint8Array(total);
    out.set(first, 0);
    let offset = first.byteLength;
    while (offset < total) {
      const next = await stream.readNext();
      if (!next || next.byteLength === 0) break;
      const take = Math.min(next.byteLength, total - offset);
      out.set(next.subarray(0, take), offset);
      offset += take;
    }
    return offset === total ? out : out.subarray(0, offset);
  },
  async delete(key: string) {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'delete' }>>({
      kind: 'delete',
      key,
    });
    return res.deleted;
  },
  async list() {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'list' }>>({
      kind: 'list',
    });
    return res.entries;
  },
  async stat() {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'stat' }>>({
      kind: 'stat',
    });
    return res.stat;
  },
  async gc(maxBytes?: number) {
    const res = await callOpfsWorker<Extract<OpfsWorkerResponse, { ok: true; kind: 'gc' }>>({
      kind: 'gc',
      maxBytes,
    });
    return { evicted: res.evicted, totalBytes: res.totalBytes };
  },
};
