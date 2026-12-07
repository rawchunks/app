/**
 * OPFS Chunked PCM Packfile Cache
 * Strictly multiplexes cached PCM chunks across at most 16 packfiles (`pack-00.bin` .. `pack-15.bin`)
 * so active `FileSystemSyncAccessHandle` descriptors stay far below Safari 27.2's 252-handle limit.
 */

export const MAX_OPFS_PACKFILES = 16;
export const SAFARI_SYNC_HANDLE_CAP = 252;

export interface ChunkEntry {
  chunkId: string;
  packIndex: number;
  byteOffset: number;
  byteLength: number;
  sampleRate: number;
  channels: number;
  frames: number;
  lastUsedAt: number;
}

export interface PcmChunkPayload {
  chunkId: string;
  sampleRate: number;
  channels: number;
  frames: number;
  data: Float32Array;
}

interface PackHandleLike {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

export class OpfsPcmCache {
  private readonly maxPackfiles: number;
  private readonly maxMemoryBytes: number;
  private index = new Map<string, ChunkEntry>();
  private packSizes = new Uint32Array(MAX_OPFS_PACKFILES);
  private openHandles = new Map<number, PackHandleLike>();
  private memoryFallback = new Map<string, { meta: ChunkEntry; bytes: Uint8Array }>();
  private memoryBytes = 0;
  private opfsDir: FileSystemDirectoryHandle | null = null;

  constructor(opts?: { maxPackfiles?: number; maxMemoryBytes?: number }) {
    this.maxPackfiles = Math.max(1, Math.min(MAX_OPFS_PACKFILES, opts?.maxPackfiles ?? MAX_OPFS_PACKFILES));
    this.maxMemoryBytes = Math.max(1024 * 1024, opts?.maxMemoryBytes ?? 48 * 1024 * 1024);
  }

  public getMaxPackfiles(): number {
    return this.maxPackfiles;
  }

  public getOpenHandleCount(): number {
    return this.openHandles.size;
  }

  public async init(): Promise<boolean> {
    if (this.opfsDir) return true;
    try {
      const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
      if (!storage || typeof storage.getDirectory !== 'function') return false;
      const root = await storage.getDirectory();
      this.opfsDir = await root.getDirectoryHandle('pcm-packs', { create: true });
      return true;
    } catch {
      this.opfsDir = null;
      return false;
    }
  }

  private pickPackIndex(chunkId: string): number {
    let hash = 2166136261;
    for (let i = 0; i < chunkId.length; i++) {
      hash ^= chunkId.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % this.maxPackfiles;
  }

  private async getOrOpenPackHandle(packIndex: number): Promise<PackHandleLike | null> {
    const existing = this.openHandles.get(packIndex);
    if (existing) return existing;
    if (!this.opfsDir) return null;

    // Enforce hard packfile handle ceiling (<= 16 << 252 Safari limit)
    if (this.openHandles.size >= this.maxPackfiles) {
      const oldestKey = this.openHandles.keys().next().value;
      if (oldestKey !== undefined) {
        try {
          this.openHandles.get(oldestKey)?.close();
        } catch {}
        this.openHandles.delete(oldestKey);
      }
    }

    try {
      const filename = `pack-${String(packIndex).padStart(2, '0')}.bin`;
      const fh = (await this.opfsDir.getFileHandle(filename, { create: true })) as FileSystemFileHandle & {
        createSyncAccessHandle?: () => Promise<PackHandleLike>;
      };
      if (typeof fh.createSyncAccessHandle === 'function') {
        const handle = await fh.createSyncAccessHandle();
        this.openHandles.set(packIndex, handle);
        this.packSizes[packIndex] = handle.getSize();
        return handle;
      }
    } catch {
      // Main-thread OPFS without SyncAccessHandle falls back cleanly to bounded memory / writable stream
    }
    return null;
  }

  public async putChunk(payload: PcmChunkPayload): Promise<ChunkEntry> {
    const byteView = new Uint8Array(
      payload.data.buffer,
      payload.data.byteOffset,
      payload.data.byteLength,
    );
    const packIndex = this.pickPackIndex(payload.chunkId);
    const handle = await this.getOrOpenPackHandle(packIndex);

    if (handle) {
      const offset = this.packSizes[packIndex];
      handle.write(byteView, { at: offset });
      handle.flush();
      this.packSizes[packIndex] = offset + byteView.byteLength;
      const entry: ChunkEntry = {
        chunkId: payload.chunkId,
        packIndex,
        byteOffset: offset,
        byteLength: byteView.byteLength,
        sampleRate: payload.sampleRate,
        channels: payload.channels,
        frames: payload.frames,
        lastUsedAt: Date.now(),
      };
      this.index.set(payload.chunkId, entry);
      return entry;
    }

    // Bounded memory fallback when SyncAccessHandle is unavailable (e.g., main thread or jsdom)
    const copy = new Uint8Array(byteView.byteLength);
    copy.set(byteView);
    this.evictMemoryIfNeeded(copy.byteLength);

    const prev = this.memoryFallback.get(payload.chunkId);
    if (prev) {
      this.memoryBytes = Math.max(0, this.memoryBytes - prev.bytes.byteLength);
      this.memoryFallback.delete(payload.chunkId);
    }

    const entry: ChunkEntry = {
      chunkId: payload.chunkId,
      packIndex,
      byteOffset: 0,
      byteLength: copy.byteLength,
      sampleRate: payload.sampleRate,
      channels: payload.channels,
      frames: payload.frames,
      lastUsedAt: Date.now(),
    };
    this.memoryFallback.set(payload.chunkId, { meta: entry, bytes: copy });
    this.memoryBytes += copy.byteLength;
    this.index.set(payload.chunkId, entry);
    return entry;
  }

  public async getChunk(chunkId: string): Promise<PcmChunkPayload | null> {
    const entry = this.index.get(chunkId);
    if (!entry) return null;
    entry.lastUsedAt = Date.now();

    const mem = this.memoryFallback.get(chunkId);
    if (mem) {
      // Refresh LRU order
      this.memoryFallback.delete(chunkId);
      this.memoryFallback.set(chunkId, mem);
      const copy = new Float32Array(mem.bytes.byteLength / 4);
      new Uint8Array(copy.buffer).set(mem.bytes);
      return {
        chunkId,
        sampleRate: entry.sampleRate,
        channels: entry.channels,
        frames: entry.frames,
        data: copy,
      };
    }

    const handle = await this.getOrOpenPackHandle(entry.packIndex);
    if (!handle) return null;

    const out = new Float32Array(entry.byteLength / 4);
    handle.read(new Uint8Array(out.buffer), { at: entry.byteOffset });
    return {
      chunkId,
      sampleRate: entry.sampleRate,
      channels: entry.channels,
      frames: entry.frames,
      data: out,
    };
  }

  public hasChunk(chunkId: string): boolean {
    return this.index.has(chunkId);
  }

  public listEntries(): ChunkEntry[] {
    return Array.from(this.index.values());
  }

  private evictMemoryIfNeeded(incomingBytes: number): void {
    while (this.memoryBytes + incomingBytes > this.maxMemoryBytes && this.memoryFallback.size > 0) {
      const oldestKey = this.memoryFallback.keys().next().value;
      if (oldestKey === undefined) break;
      const item = this.memoryFallback.get(oldestKey);
      this.memoryFallback.delete(oldestKey);
      this.index.delete(oldestKey);
      if (item) this.memoryBytes = Math.max(0, this.memoryBytes - item.bytes.byteLength);
    }
  }

  public clear(): void {
    for (const handle of this.openHandles.values()) {
      try {
        handle.truncate(0);
        handle.flush();
        handle.close();
      } catch {}
    }
    this.openHandles.clear();
    this.packSizes.fill(0);
    this.index.clear();
    this.memoryFallback.clear();
    this.memoryBytes = 0;
  }
}

export const opfsCache = new OpfsPcmCache();
