/**
 * Dedicated Static Vite `?worker` — Multi-Tab Safe 16-Shard OPFS Packfile Pool (`worker/opfs.ts`)
 * - 16-shard packfile pool (`rc-pack-00.bin .. rc-pack-15.bin` + `rc-pack-index.json`)
 * - Zero idle cached `FileSystemSyncAccessHandle`s: every file access acquires a scoped Web Lock
 *   (`navigator.locks.request('rawchunks-opfs:' + packId | 'rawchunks-opfs:index', ...)`),
 *   opens the sync handle, executes the atomic read/write/flush, and closes in `finally`
 * - Multi-tab mutation coordination via `navigator.locks.request('rawchunks-opfs-pack', ...)`
 *   + `BroadcastChannel('rawchunks-opfs-events')` index invalidation
 * - Live-record compaction + `SyncAccessHandle.truncate(newOffset)` on `delete` / `gc`
 * - Clean deterministic memory backing when OPFS is absent (Node/jsdom)
 */

import {
  WASM_URL,
  blake3DigestSync,
  bytesToHex as dspBytesToHex,
  instantiateEngine,
  type WasmExports,
} from '@rawchunks/dsp';

export const PACK_COUNT = 16;
export const PACK_INDEX_FILE = 'rc-pack-index.json';
export const OPFS_LOCK_NAME = 'rawchunks-opfs-pack';
export const OPFS_LOCK_PREFIX = 'rawchunks-opfs:';
export const OPFS_INDEX_LOCK_NAME = `${OPFS_LOCK_PREFIX}index`;
export const OPFS_CHANNEL_NAME = 'rawchunks-opfs-events';
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB soft cap
const COMPACT_DEAD_BYTES_THRESHOLD = 65_536; // Compact on delete once >= 25% dead or >= 64 KiB dead
const COMPACT_COPY_CHUNK_BYTES = 262_144; // 256 KiB streaming copy buffer during compaction

export function packLockName(packId: number): string {
  const shard = ((packId | 0) % PACK_COUNT + PACK_COUNT) % PACK_COUNT;
  return `${OPFS_LOCK_PREFIX}${shard}`;
}

// Per-lock in-process queue used when `navigator.locks` is unavailable (Node/jsdom tests).
const localLockQueues = new Map<string, Promise<void>>();

export function packShardFileName(packId: number): string {
  const shard = ((packId | 0) % PACK_COUNT + PACK_COUNT) % PACK_COUNT;
  return `rc-pack-${String(shard).padStart(2, '0')}.bin`;
}

export interface PackEntry {
  key: string;
  hash: string;
  packId: number;
  offset: number;
  byteLength: number;
  contentType: string;
  updatedAt: number;
}

export function detectJspiSupport(): boolean {
  const wasm =
    typeof WebAssembly !== 'undefined'
      ? (WebAssembly as unknown as { Suspending?: unknown; promising?: unknown })
      : undefined;
  return typeof wasm?.Suspending === 'function' && typeof wasm?.promising === 'function';
}

export interface OpfsStat {
  backend: 'opfs' | 'memory';
  entryCount: number;
  totalBytes: number;
  packCount: number;
  openHandles: number;
  peakOpenHandles: number;
  maxOpenHandles: number;
  jspi: boolean;
}

export type OpfsWorkerRequest =
  | { id: number; kind: 'put'; key: string; bytes: ArrayBuffer; contentType?: string }
  | { id: number; kind: 'get'; key: string }
  | { id: number; kind: 'readRange'; key: string; byteOffset: number; byteLen: number }
  | { id: number; kind: 'delete'; key: string }
  | { id: number; kind: 'list' }
  | { id: number; kind: 'stat' }
  | { id: number; kind: 'gc'; maxBytes?: number };

export type OpfsWorkerResponse =
  | { id: number; ok: true; kind: 'put'; entry: PackEntry }
  | { id: number; ok: true; kind: 'get'; bytes: ArrayBuffer | null; entry: PackEntry | null }
  | {
      id: number;
      ok: true;
      kind: 'readRange';
      bytes: ArrayBuffer | null;
      entry: PackEntry | null;
      byteOffset: number;
      totalBytes: number;
    }
  | { id: number; ok: true; kind: 'delete'; deleted: boolean }
  | { id: number; ok: true; kind: 'list'; entries: PackEntry[] }
  | { id: number; ok: true; kind: 'stat'; stat: OpfsStat }
  | { id: number; ok: true; kind: 'gc'; evicted: number; totalBytes: number }
  | { id: number; ok: false; error: string };

export interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

export interface FileHandleWithSync {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
}

export interface DirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleWithSync>;
}

interface PackIndexDisk {
  version: 2;
  entries: Record<string, PackEntry>;
  packTails: number[];
}

let blake3WasmPromise: Promise<WasmExports> | null = null;

async function loadBlake3Engine(): Promise<WasmExports> {
  if (!blake3WasmPromise) {
    blake3WasmPromise = (async () => {
      if (typeof process !== 'undefined' && process.versions?.node) {
        const fsSpec = 'node:' + 'fs';
        const modSpec = 'node:' + 'module';
        const fs = (await import(/* @vite-ignore */ fsSpec)) as typeof import('node:fs');
        const mod = (await import(/* @vite-ignore */ modSpec)) as typeof import('node:module');
        const req = mod.createRequire(import.meta.url);
        const wasmPath = req.resolve('@rawchunks/dsp/engine.wasm');
        const bytes = fs.readFileSync(wasmPath);
        return await instantiateEngine(bytes);
      }
      return await instantiateEngine(WASM_URL);
    })();
    blake3WasmPromise.catch((err) => {
      console.warn('[opfs] BLAKE3 WASM initialization failed:', err);
      blake3WasmPromise = null;
    });
  }
  return blake3WasmPromise;
}

/**
 * Streaming BLAKE3-256 hex digest via `@rawchunks/dsp` `engine.wasm` (`blake3_new`/`update`/`finalize`/`free`).
 * Zero input byte cap (handles 100+ MiB WAV/FLAC assets over the pre-allocated 256 KiB transfer slab).
 */
export async function computeStreamingBlake3Hex(data: Uint8Array): Promise<string> {
  const exports = await loadBlake3Engine();
  return dspBytesToHex(blake3DigestSync(exports, data));
}

async function hashBytesInternal(data: Uint8Array): Promise<string> {
  return computeStreamingBlake3Hex(data);
}

function stripeForHash(hash: string): number {
  const b = parseInt(hash.slice(0, 2), 16);
  return Number.isFinite(b) ? b % PACK_COUNT : 0;
}

export interface PackfileEngineOptions {
  getRootDirectory?: () => Promise<DirectoryHandleLike>;
  tabId?: string;
}

export class PackfileEngine {
  private backend: 'opfs' | 'memory' = 'memory';
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private indexDirtyFromPeer = false;
  private rootDir: DirectoryHandleLike | null = null;
  private entries = new Map<string, PackEntry>();
  private hashIndex = new Map<string, PackEntry>();
  private packTails = new Array<number>(PACK_COUNT).fill(0);
  private memBlobs = new Map<string, Uint8Array>();
  private channel: BroadcastChannel | null = null;
  private readonly tabId: string;
  private readonly customGetRoot?: () => Promise<DirectoryHandleLike>;

  // Atomic transient SyncAccessHandle tracking (0 open handles at rest; strictly <= 1 per op)
  private activeHandleCount = 0;
  private peakOpenHandles = 0;

  constructor(opts: PackfileEngineOptions = {}) {
    this.customGetRoot = opts.getRootDirectory;
    this.tabId =
      opts.tabId ||
      `tab-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
  }

  private ensureChannel(): BroadcastChannel | null {
    if (this.channel) return this.channel;
    if (typeof BroadcastChannel === 'undefined') return null;
    try {
      this.channel = new BroadcastChannel(OPFS_CHANNEL_NAME);
      this.channel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; tabId?: string } | null;
        if (!msg || msg.tabId === this.tabId) return;
        // Another tab updated packfiles: mark cached index stale so next read/write reloads atomically
        this.indexDirtyFromPeer = true;
      };
      return this.channel;
    } catch (err) {
      console.warn('[opfs] BroadcastChannel unavailable:', err);
      this.channel = null;
      return null;
    }
  }

  private broadcast(type: 'put' | 'delete' | 'gc' | 'lease-release', key?: string): void {
    const ch = this.ensureChannel();
    try {
      ch?.postMessage({ type, key, tabId: this.tabId, ts: Date.now() });
    } catch (err) {
      console.warn('[opfs] BroadcastChannel post failed:', err);
    }
  }

  private async withNamedLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
    const locks =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { locks?: LockManager }).locks
        : undefined;
    if (locks && typeof locks.request === 'function') {
      return locks.request(lockName, { mode: 'exclusive' }, fn);
    }
    const prev = localLockQueues.get(lockName) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    localLockQueues.set(lockName, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (localLockQueues.get(lockName) === tail) {
        localLockQueues.delete(lockName);
      }
    }
  }

  private async withWriterLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.withNamedLock(OPFS_LOCK_NAME, fn);
  }

  private trackHandleOpen(): void {
    this.activeHandleCount += 1;
    if (this.activeHandleCount > this.peakOpenHandles) {
      this.peakOpenHandles = this.activeHandleCount;
    }
  }

  private trackHandleClose(): void {
    this.activeHandleCount = Math.max(0, this.activeHandleCount - 1);
  }

  private async withPackLocks<T>(packIds: readonly number[], fn: () => Promise<T>): Promise<T> {
    const uniqueSorted = Array.from(new Set(packIds)).sort((a, b) => a - b);
    const acquire = (idx: number): Promise<T> => {
      if (idx >= uniqueSorted.length) return fn();
      return this.withNamedLock(packLockName(uniqueSorted[idx]), () => acquire(idx + 1));
    };
    return acquire(0);
  }

  private async openPackHandleUnlocked<T>(
    packId: number,
    create: boolean,
    fn: (sync: SyncAccessHandleLike) => T | Promise<T>,
  ): Promise<T> {
    if (!this.rootDir) {
      throw new Error('Local storage directory is unavailable');
    }
    const fh = await this.rootDir.getFileHandle(packShardFileName(packId), { create });
    if (typeof fh.createSyncAccessHandle !== 'function') {
      throw new Error('Synchronous file access is unavailable');
    }
    const sync = await fh.createSyncAccessHandle();
    this.trackHandleOpen();
    try {
      return await fn(sync);
    } finally {
      try {
        sync.close();
      } finally {
        this.trackHandleClose();
      }
    }
  }

  private async withPackHandle<T>(
    packId: number,
    create: boolean,
    fn: (sync: SyncAccessHandleLike) => T | Promise<T>,
  ): Promise<T> {
    return this.withNamedLock(packLockName(packId), () =>
      this.openPackHandleUnlocked(packId, create, fn),
    );
  }

  private async readIndexOpfs(dir: DirectoryHandleLike): Promise<boolean> {
    return this.withNamedLock(OPFS_INDEX_LOCK_NAME, async () => {
      const probeHandle = await dir.getFileHandle(PACK_INDEX_FILE, { create: true });
      if (typeof probeHandle.createSyncAccessHandle !== 'function') {
        return false;
      }
      const sync = await probeHandle.createSyncAccessHandle();
      this.trackHandleOpen();
      try {
        this.entries.clear();
        this.hashIndex.clear();
        this.packTails.fill(0);
        const size = sync.getSize();
        if (size > 0) {
          const buf = new Uint8Array(size);
          sync.read(buf, { at: 0 });
          const parsed = JSON.parse(new TextDecoder().decode(buf)) as Partial<PackIndexDisk>;
          if (parsed && parsed.entries && typeof parsed.entries === 'object') {
            for (const [k, entry] of Object.entries(parsed.entries)) {
              this.entries.set(k, entry);
              this.hashIndex.set(entry.hash, entry);
            }
          }
          if (Array.isArray(parsed.packTails) && parsed.packTails.length === PACK_COUNT) {
            this.packTails = parsed.packTails.map((n) => (Number.isFinite(n) && n >= 0 ? n : 0));
          }
        }
        this.indexDirtyFromPeer = false;
        return true;
      } catch (err) {
        console.warn('[opfs] Failed to parse pack index, reinitializing index table:', err);
        this.indexDirtyFromPeer = false;
        return true;
      } finally {
        try {
          sync.close();
        } finally {
          this.trackHandleClose();
        }
      }
    });
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) {
      if (this.indexDirtyFromPeer && this.backend === 'opfs' && this.rootDir) {
        await this.readIndexOpfs(this.rootDir);
      }
      return;
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.ensureChannel();
        try {
          let root: DirectoryHandleLike | null = null;
          if (this.customGetRoot) {
            root = await this.customGetRoot();
          } else {
            const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
            if (storage && typeof storage.getDirectory === 'function') {
              root = (await storage.getDirectory()) as unknown as DirectoryHandleLike;
            }
          }
          if (!root) {
            this.backend = 'memory';
            return;
          }
          const dir = await root.getDirectoryHandle('rawchunks-cas', { create: true });
          const ok = await this.readIndexOpfs(dir);
          if (!ok) {
            this.backend = 'memory';
            return;
          }
          this.rootDir = dir;
          this.backend = 'opfs';
        } catch (err) {
          console.warn('[opfs] Falling back to in-memory packfile store:', err);
          this.backend = 'memory';
        } finally {
          this.initialized = true;
        }
      })();
    }
    await this.initPromise;
    if (this.indexDirtyFromPeer && this.backend === 'opfs' && this.rootDir) {
      await this.readIndexOpfs(this.rootDir);
    }
  }

  private async flushIndexOpfs(): Promise<void> {
    if (!this.rootDir) return;
    const dir = this.rootDir;
    const payload: PackIndexDisk = {
      version: 2,
      entries: Object.fromEntries(this.entries.entries()),
      packTails: this.packTails,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    await this.withNamedLock(OPFS_INDEX_LOCK_NAME, async () => {
      const handle = await dir.getFileHandle(PACK_INDEX_FILE, { create: true });
      const sync = await handle.createSyncAccessHandle!();
      this.trackHandleOpen();
      try {
        sync.truncate(0);
        sync.write(encoded, { at: 0 });
        sync.flush();
      } finally {
        try {
          sync.close();
        } finally {
          this.trackHandleClose();
        }
      }
    });
  }

  public async put(
    key: string,
    buffer: ArrayBuffer,
    contentType = 'application/octet-stream',
  ): Promise<PackEntry> {
    await this.ensureInit();
    const data = new Uint8Array(buffer);
    const hash = await hashBytesInternal(data);
    const now = Date.now();

    return this.withWriterLock(async () => {
      if (this.indexDirtyFromPeer && this.backend === 'opfs' && this.rootDir) {
        await this.readIndexOpfs(this.rootDir);
      }

      const prevForKey = this.entries.get(key);
      const replacedHash = prevForKey && prevForKey.hash !== hash ? prevForKey : null;

      const resolveReplacedOrphanPackId = (): number | null => {
        if (!replacedHash) return null;
        const remaining = Array.from(this.entries.values()).find((e) => e.hash === replacedHash.hash);
        if (remaining) {
          this.hashIndex.set(replacedHash.hash, remaining);
          return null;
        }
        this.hashIndex.delete(replacedHash.hash);
        this.memBlobs.delete(replacedHash.hash);
        return replacedHash.packId;
      };

      const finishPutWithOptionalCompaction = async (orphanPackId: number | null): Promise<void> => {
        if (orphanPackId !== null) {
          await this.withPackLocks([orphanPackId], async () => {
            await this.compactPackShardLocked(orphanPackId, false);
            if (this.backend === 'opfs') {
              await this.flushIndexOpfs();
            }
            this.broadcast('put', key);
          });
          return;
        }
        if (this.backend === 'opfs') {
          await this.flushIndexOpfs();
        }
        this.broadcast('put', key);
      };

      const existingByHash = this.hashIndex.get(hash);
      if (existingByHash && existingByHash.byteLength === data.byteLength) {
        const entry: PackEntry = {
          ...existingByHash,
          key,
          contentType,
          updatedAt: now,
        };
        this.entries.set(key, entry);
        const orphanPackId = resolveReplacedOrphanPackId();
        if (this.backend === 'memory') {
          this.memBlobs.set(hash, data.slice());
        }
        await finishPutWithOptionalCompaction(orphanPackId);
        return entry;
      }

      const packId = stripeForHash(hash);
      const offset = this.packTails[packId];

      if (this.backend === 'opfs' && this.rootDir) {
        const actualOffset = await this.withPackHandle(packId, true, (sync) => {
          const writeAt = Math.max(offset, sync.getSize());
          sync.write(data, { at: writeAt });
          sync.flush();
          return writeAt;
        });
        this.packTails[packId] = actualOffset + data.byteLength;
        const entry: PackEntry = {
          key,
          hash,
          packId,
          offset: actualOffset,
          byteLength: data.byteLength,
          contentType,
          updatedAt: now,
        };
        this.entries.set(key, entry);
        this.hashIndex.set(hash, entry);
        const orphanPackId = resolveReplacedOrphanPackId();
        await finishPutWithOptionalCompaction(orphanPackId);
        return entry;
      }

      this.packTails[packId] = offset + data.byteLength;
      const entry: PackEntry = {
        key,
        hash,
        packId,
        offset,
        byteLength: data.byteLength,
        contentType,
        updatedAt: now,
      };
      this.memBlobs.set(hash, data.slice());
      this.entries.set(key, entry);
      this.hashIndex.set(hash, entry);
      const orphanPackId = resolveReplacedOrphanPackId();
      await finishPutWithOptionalCompaction(orphanPackId);
      return entry;
    });
  }

  public async getEntry(key: string): Promise<PackEntry | null> {
    await this.ensureInit();
    return this.entries.get(key) ?? null;
  }

  public async readRange(
    key: string,
    byteOffset: number,
    byteLen: number,
  ): Promise<{ bytes: ArrayBuffer | null; entry: PackEntry | null; byteOffset: number; totalBytes: number }> {
    await this.ensureInit();
    let entry = this.entries.get(key) ?? null;
    if (!entry && this.backend === 'opfs' && this.rootDir) {
      await this.readIndexOpfs(this.rootDir);
      entry = this.entries.get(key) ?? null;
    }
    if (!entry) {
      return { bytes: null, entry: null, byteOffset: 0, totalBytes: 0 };
    }
    const safeOffset = Math.max(0, Math.min(entry.byteLength, Math.floor(byteOffset)));
    const safeLen = Math.max(0, Math.min(entry.byteLength - safeOffset, Math.floor(byteLen)));
    if (safeLen === 0) {
      return { bytes: new ArrayBuffer(0), entry, byteOffset: safeOffset, totalBytes: entry.byteLength };
    }

    if (this.backend === 'opfs' && this.rootDir) {
      const readAttempt = async (target: PackEntry): Promise<Uint8Array | null> => {
        const off = Math.max(0, Math.min(target.byteLength, Math.floor(byteOffset)));
        const len = Math.max(0, Math.min(target.byteLength - off, Math.floor(byteLen)));
        return this.withPackHandle(target.packId, false, (sync) => {
          const size = sync.getSize();
          if (target.offset + off + len > size) {
            return null;
          }
          const out = new Uint8Array(len);
          const got = sync.read(out, { at: target.offset + off });
          return got === len ? out : null;
        });
      };

      let out = await readAttempt(entry);
      if (!out) {
        // Peer tab may have compacted this shard concurrently; reload index and retry once
        await this.readIndexOpfs(this.rootDir);
        const refreshed = this.entries.get(key) ?? null;
        if (!refreshed) {
          return { bytes: null, entry: null, byteOffset: 0, totalBytes: 0 };
        }
        entry = refreshed;
        out = await readAttempt(entry);
        if (!out) {
          return { bytes: null, entry: null, byteOffset: 0, totalBytes: 0 };
        }
      }
      entry.updatedAt = Date.now();
      return { bytes: out.buffer as ArrayBuffer, entry, byteOffset: safeOffset, totalBytes: entry.byteLength };
    }

    const mem = this.memBlobs.get(entry.hash);
    if (!mem) return { bytes: null, entry: null, byteOffset: 0, totalBytes: 0 };
    entry.updatedAt = Date.now();
    const slice = mem.slice(safeOffset, safeOffset + safeLen);
    return { bytes: slice.buffer, entry, byteOffset: safeOffset, totalBytes: entry.byteLength };
  }

  public async get(key: string): Promise<{ bytes: ArrayBuffer | null; entry: PackEntry | null }> {
    await this.ensureInit();
    let entry = this.entries.get(key) ?? null;
    if (!entry && this.backend === 'opfs' && this.rootDir) {
      await this.readIndexOpfs(this.rootDir);
      entry = this.entries.get(key) ?? null;
    }
    if (!entry) return { bytes: null, entry: null };
    const ranged = await this.readRange(key, 0, entry.byteLength);
    return { bytes: ranged.bytes, entry: ranged.entry };
  }

  /**
   * Compacts live unique records in pack shard `packId` into a contiguous prefix `[0 .. newOffset)`
   * and truncates the underlying `rc-pack-XX.bin` file via `handle.truncate(newOffset)` whenever
   * dead bytes accumulate (`force = true`, empty shard, >= 25% dead, or >= 64 KiB dead).
   */
  /**
   * Compacts a pack shard in-place while the caller holds `packLockName(packId)` across
   * compaction + `flushIndexOpfs()` + `broadcast()` so concurrent readers never observe a torn index.
   */
  private async compactPackShardLocked(packId: number, force: boolean): Promise<boolean> {
    const liveByHash = new Map<string, { hash: string; offset: number; byteLength: number }>();
    for (const entry of this.entries.values()) {
      if (entry.packId !== packId) continue;
      if (!liveByHash.has(entry.hash)) {
        liveByHash.set(entry.hash, {
          hash: entry.hash,
          offset: entry.offset,
          byteLength: entry.byteLength,
        });
      }
    }

    // Sort ascending by current offset so writeOffset <= rec.offset holds for every record (in-place safe).
    const liveRecords = Array.from(liveByHash.values()).sort((a, b) => a.offset - b.offset);
    let liveBytes = 0;
    for (const rec of liveRecords) liveBytes += rec.byteLength;

    if (this.backend !== 'opfs' || !this.rootDir) {
      const physicalSize = this.packTails[packId];
      const deadBytes = Math.max(0, physicalSize - liveBytes);
      if (deadBytes === 0) return false;
      if (
        !force &&
        liveBytes > 0 &&
        deadBytes * 4 < physicalSize &&
        deadBytes < COMPACT_DEAD_BYTES_THRESHOLD
      ) {
        return false;
      }
      let writeOffset = 0;
      const nextOffsets = new Map<string, number>();
      for (const rec of liveRecords) {
        nextOffsets.set(rec.hash, writeOffset);
        writeOffset += rec.byteLength;
      }
      for (const entry of this.entries.values()) {
        if (entry.packId === packId) {
          const nextOff = nextOffsets.get(entry.hash);
          if (nextOff !== undefined) entry.offset = nextOff;
        }
      }
      for (const [h, nextOff] of nextOffsets.entries()) {
        const idx = this.hashIndex.get(h);
        if (idx) idx.offset = nextOff;
      }
      this.packTails[packId] = writeOffset;
      return true;
    }

    if (this.packTails[packId] === 0 && liveBytes === 0) {
      return false;
    }

    let compacted = false;
    const nextOffsets = new Map<string, number>();
    let finalWriteOffset = liveBytes;
    try {
      compacted = await this.openPackHandleUnlocked(packId, false, (sync) => {
        const fileSize = sync.getSize();
        const physicalSize = Math.max(this.packTails[packId], fileSize);
        const deadBytes = Math.max(0, physicalSize - liveBytes);
        if (deadBytes === 0 && fileSize === liveBytes) {
          this.packTails[packId] = liveBytes;
          return false;
        }
        if (
          !force &&
          liveBytes > 0 &&
          deadBytes * 4 < physicalSize &&
          deadBytes < COMPACT_DEAD_BYTES_THRESHOLD
        ) {
          return false;
        }

        let writeOffset = 0;
        let scratch: Uint8Array | null = null;
        for (const rec of liveRecords) {
          if (writeOffset !== rec.offset && rec.byteLength > 0) {
            const chunkCap = Math.min(COMPACT_COPY_CHUNK_BYTES, rec.byteLength);
            if (!scratch || scratch.byteLength < chunkCap) {
              scratch = new Uint8Array(Math.min(COMPACT_COPY_CHUNK_BYTES, Math.max(chunkCap, 4096)));
            }
            let copied = 0;
            while (copied < rec.byteLength) {
              const take = Math.min(scratch.byteLength, rec.byteLength - copied);
              const view = scratch.subarray(0, take);
              sync.read(view, { at: rec.offset + copied });
              sync.write(view, { at: writeOffset + copied });
              copied += take;
            }
          }
          nextOffsets.set(rec.hash, writeOffset);
          writeOffset += rec.byteLength;
        }

        sync.truncate(writeOffset);
        sync.flush();
        finalWriteOffset = writeOffset;
        return true;
      });
    } catch (err) {
      console.warn(`[opfs] Skipping compaction for missing shard ${packId}:`, err);
      this.packTails[packId] = 0;
      return false;
    }

    if (!compacted) return false;
    this.packTails[packId] = finalWriteOffset;

    for (const entry of this.entries.values()) {
      if (entry.packId === packId) {
        const nextOff = nextOffsets.get(entry.hash);
        if (nextOff !== undefined) entry.offset = nextOff;
      }
    }
    for (const [h, nextOff] of nextOffsets.entries()) {
      const idx = this.hashIndex.get(h);
      if (idx) idx.offset = nextOff;
    }
    return true;
  }

  public async delete(key: string): Promise<boolean> {
    await this.ensureInit();
    return this.withWriterLock(async () => {
      if (this.indexDirtyFromPeer && this.backend === 'opfs' && this.rootDir) {
        await this.readIndexOpfs(this.rootDir);
      }
      const existing = this.entries.get(key);
      if (!existing) return false;
      this.entries.delete(key);
      const remaining = Array.from(this.entries.values()).find((e) => e.hash === existing.hash);
      if (remaining) {
        this.hashIndex.set(existing.hash, remaining);
        if (this.backend === 'opfs') {
          await this.flushIndexOpfs();
        }
        this.broadcast('delete', key);
      } else {
        this.hashIndex.delete(existing.hash);
        this.memBlobs.delete(existing.hash);
        await this.withPackLocks([existing.packId], async () => {
          await this.compactPackShardLocked(existing.packId, false);
          if (this.backend === 'opfs') {
            await this.flushIndexOpfs();
          }
          this.broadcast('delete', key);
        });
      }
      return true;
    });
  }

  public async list(): Promise<PackEntry[]> {
    await this.ensureInit();
    return Array.from(this.entries.values());
  }

  public async stat(): Promise<OpfsStat> {
    await this.ensureInit();
    let totalBytes = 0;
    const seenHashes = new Set<string>();
    for (const entry of this.entries.values()) {
      if (!seenHashes.has(entry.hash)) {
        seenHashes.add(entry.hash);
        totalBytes += entry.byteLength;
      }
    }
    return {
      backend: this.backend,
      entryCount: this.entries.size,
      totalBytes,
      packCount: PACK_COUNT,
      openHandles: this.activeHandleCount,
      peakOpenHandles: this.peakOpenHandles,
      maxOpenHandles: PACK_COUNT,
      jspi: detectJspiSupport(),
    };
  }

  public async gc(maxBytes = DEFAULT_MAX_BYTES): Promise<{ evicted: number; totalBytes: number }> {
    await this.ensureInit();
    const limit = Math.max(0, maxBytes);
    return this.withWriterLock(async () => {
      if (this.indexDirtyFromPeer && this.backend === 'opfs' && this.rootDir) {
        await this.readIndexOpfs(this.rootDir);
      }
      const sorted = Array.from(this.entries.values()).sort((a, b) => a.updatedAt - b.updatedAt);
      const uniqueBytes = () => {
        const seen = new Set<string>();
        let sum = 0;
        for (const e of this.entries.values()) {
          if (!seen.has(e.hash)) {
            seen.add(e.hash);
            sum += e.byteLength;
          }
        }
        return sum;
      };
      let total = uniqueBytes();
      let evicted = 0;
      const affectedPacks = new Set<number>();

      for (const item of sorted) {
        if (total <= limit) break;
        this.entries.delete(item.key);
        const remaining = Array.from(this.entries.values()).find((e) => e.hash === item.hash);
        if (remaining) {
          this.hashIndex.set(item.hash, remaining);
        } else {
          this.hashIndex.delete(item.hash);
          this.memBlobs.delete(item.hash);
          affectedPacks.add(item.packId);
        }
        evicted += 1;
        total = uniqueBytes();
      }

      // Also include any shard carrying dead bytes from prior deletes so gc() always reclaims disk space
      const liveBytesPerPack = new Array<number>(PACK_COUNT).fill(0);
      const seenPerPack = new Set<string>();
      for (const e of this.entries.values()) {
        if (!seenPerPack.has(e.hash)) {
          seenPerPack.add(e.hash);
          liveBytesPerPack[e.packId] += e.byteLength;
        }
      }
      for (let p = 0; p < PACK_COUNT; p++) {
        if (this.packTails[p] > liveBytesPerPack[p]) {
          affectedPacks.add(p);
        }
      }

      const sortedPacks = Array.from(affectedPacks).sort((a, b) => a - b);
      let compactedAny = false;
      if (sortedPacks.length > 0) {
        await this.withPackLocks(sortedPacks, async () => {
          for (const packId of sortedPacks) {
            if (await this.compactPackShardLocked(packId, true)) {
              compactedAny = true;
            }
          }
          if (evicted > 0 || compactedAny) {
            if (this.backend === 'opfs') {
              await this.flushIndexOpfs();
            }
            this.broadcast('gc');
          }
        });
      } else if (evicted > 0) {
        if (this.backend === 'opfs') {
          await this.flushIndexOpfs();
        }
        this.broadcast('gc');
      }
      return { evicted, totalBytes: total };
    });
  }

  public dispose(): void {
    try {
      this.channel?.close();
    } catch (err) {
      console.warn('[opfs] BroadcastChannel close failed:', err);
    }
    this.channel = null;
  }
}

const packEngine = new PackfileEngine();

export async function handleOpfsRequest(
  msg: OpfsWorkerRequest,
): Promise<{ response: OpfsWorkerResponse; transfer: Transferable[] }> {
  try {
    switch (msg.kind) {
      case 'put': {
        const entry = await packEngine.put(msg.key, msg.bytes, msg.contentType);
        return { response: { id: msg.id, ok: true, kind: 'put', entry }, transfer: [] };
      }
      case 'get': {
        const { bytes, entry } = await packEngine.get(msg.key);
        return {
          response: { id: msg.id, ok: true, kind: 'get', bytes, entry },
          transfer: bytes ? [bytes] : [],
        };
      }
      case 'readRange': {
        const res = await packEngine.readRange(msg.key, msg.byteOffset, msg.byteLen);
        return {
          response: { id: msg.id, ok: true, kind: 'readRange', ...res },
          transfer: res.bytes ? [res.bytes] : [],
        };
      }
      case 'delete': {
        const deleted = await packEngine.delete(msg.key);
        return { response: { id: msg.id, ok: true, kind: 'delete', deleted }, transfer: [] };
      }
      case 'list': {
        const entries = await packEngine.list();
        return { response: { id: msg.id, ok: true, kind: 'list', entries }, transfer: [] };
      }
      case 'stat': {
        const stat = await packEngine.stat();
        return { response: { id: msg.id, ok: true, kind: 'stat', stat }, transfer: [] };
      }
      case 'gc': {
        const res = await packEngine.gc(msg.maxBytes);
        return { response: { id: msg.id, ok: true, kind: 'gc', ...res }, transfer: [] };
      }
      default:
        return {
          response: { id: (msg as { id?: number }).id ?? 0, ok: false, error: 'Unknown storage command' },
          transfer: [],
        };
    }
  } catch (err: unknown) {
    return {
      response: {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      transfer: [],
    };
  }
}

const workerSelf =
  typeof self !== 'undefined' && typeof window === 'undefined'
    ? (self as unknown as {
        onmessage: ((ev: MessageEvent<OpfsWorkerRequest>) => void) | null;
        postMessage: (msg: unknown, transfer?: Transferable[]) => void;
      })
    : null;

if (workerSelf && typeof workerSelf.postMessage === 'function') {
  workerSelf.onmessage = (ev: MessageEvent<OpfsWorkerRequest>) => {
    const msg = ev.data;
    if (!msg || typeof msg.id !== 'number') return;
    void handleOpfsRequest(msg).then(({ response, transfer }) => {
      workerSelf.postMessage(response, transfer);
    });
  };
}
