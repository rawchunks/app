/**
 * Content-Addressed Audio Storage Client (`cas.ts`)
 * - Streaming BLAKE3-256 digests via `@rawchunks/dsp` (`blake3_new`/`update`/`finalize`/`free`) — zero size cap
 * - Authenticated `api.fetch` deduplicated chunk upload and download against `/api/storage/chunks/*`
 * - Local 16-shard OPFS cache (`cas:<hash>`) with fail-closed BLAKE3 integrity verification on every read
 */

import { api } from '../api/client';
import type { ClipCasManifest } from './types';
import { computeStreamingBlake3Hex } from './worker/opfs';
import { opfsStore } from './worker/pool';

export const CAS_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB chunk boundary for large assets

export interface CasUploadResult {
  hash: string;
  url: string;
  deduplicated: boolean;
  byteLength: number;
  contentType: string;
}

export interface CasAssetManifest {
  hash: string;
  totalBytes: number;
  contentType: string;
  chunkSize: number;
  chunks: CasUploadResult[];
}

function isValidHex64(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = value.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

type Presence =
  | boolean
  | {
      exists?: boolean;
      url?: string;
      size?: number;
      etag?: string;
    };

function resolvePresence(entry: Presence | undefined): { exists: boolean; url?: string } {
  if (entry === true) return { exists: true };
  if (entry && typeof entry === 'object' && entry.exists === true) {
    return {
      exists: true,
      url: typeof entry.url === 'string' && entry.url.trim().length > 0 ? entry.url.trim() : undefined,
    };
  }
  return { exists: false };
}

async function readErrorMessage(res: Response, defaultMessage: string): Promise<string> {
  if (res.status >= 500) return defaultMessage;
  const contentType = res.headers?.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) return defaultMessage;
  try {
    const parsed = (await res.json()) as { error?: unknown };
    if (typeof parsed?.error === 'string' && parsed.error.trim().length > 0) {
      return parsed.error.trim();
    }
  } catch (err) {
    console.warn('[cas] failed to parse error response:', err);
  }
  return defaultMessage;
}

export async function computeBlake3Hex(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return computeStreamingBlake3Hex(view);
}

export async function checkCasChunks(
  hashes: readonly string[],
  songId?: string,
  opts?: { signal?: AbortSignal },
): Promise<Record<string, boolean>> {
  const normalized = hashes
    .map((h) => h.trim().toLowerCase())
    .filter((h) => isValidHex64(h));
  if (normalized.length === 0) return {};
  const trimmedSongId = songId?.trim() ?? '';
  const res = await api.fetch('/api/storage/chunks/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts?.signal,
    body: JSON.stringify({
      hashes: normalized,
      ...(trimmedSongId ? { songId: trimmedSongId } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not check audio storage status'));
  }
  const data = (await res.json()) as {
    existing?: Record<string, Presence>;
    chunks?: Record<string, Presence>;
  };
  const raw = data.existing ?? data.chunks ?? {};
  const result: Record<string, boolean> = {};
  for (const hash of normalized) {
    if (resolvePresence(raw[hash]).exists) {
      result[hash] = true;
    }
  }
  return result;
}

export async function uploadCasChunk(
  songId: string,
  input: Uint8Array | ArrayBuffer,
  contentType = 'audio/wav',
  opts?: { signal?: AbortSignal },
): Promise<CasUploadResult> {
  const trimmedSongId = songId.trim();
  if (!trimmedSongId) {
    throw new Error('Project ID is required to upload audio');
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength === 0) {
    throw new Error('Cannot upload empty audio data');
  }

  const hash = await computeBlake3Hex(bytes);

  const checkRes = await api.fetch('/api/storage/chunks/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts?.signal,
    body: JSON.stringify({
      hashes: [hash],
      songId: trimmedSongId,
    }),
  });
  if (!checkRes.ok) {
    throw new Error(await readErrorMessage(checkRes, 'Could not check audio storage status'));
  }
  const checked = (await checkRes.json()) as {
    existing?: Record<string, Presence>;
    chunks?: Record<string, Presence>;
  };
  const presence = resolvePresence((checked.existing ?? checked.chunks ?? {})[hash]);
  if (presence.exists) {
    void opfsStore.put(`cas:${hash}`, bytes, contentType).catch((err) => {
      console.warn('[cas] local audio cache write failed:', err);
    });
    return {
      hash,
      url: presence.url || `cas://${hash}`,
      deduplicated: true,
      byteLength: bytes.byteLength,
      contentType,
    };
  }

  const bodyCopy = new Uint8Array(bytes.byteLength);
  bodyCopy.set(bytes);
  const putRes = await api.fetch(
    `/api/storage/chunks/${encodeURIComponent(hash)}?songId=${encodeURIComponent(trimmedSongId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: bodyCopy,
      signal: opts?.signal,
    },
  );
  if (!putRes.ok) {
    throw new Error(await readErrorMessage(putRes, 'Could not upload audio chunk'));
  }
  if (putRes.status === 202) {
    throw new Error('Audio verification is still in progress');
  }

  const stored = (await putRes.json()) as {
    hash?: string;
    url?: string;
    deduplicated?: boolean;
  };
  const resolvedHash =
    typeof stored.hash === 'string' && isValidHex64(stored.hash.trim().toLowerCase())
      ? stored.hash.trim().toLowerCase()
      : hash;
  if (resolvedHash !== hash) {
    throw new Error('Uploaded audio integrity check failed');
  }
  const storedUrl =
    typeof stored.url === 'string' && stored.url.trim().length > 0 ? stored.url.trim() : `cas://${resolvedHash}`;

  void opfsStore.put(`cas:${hash}`, bytes, contentType).catch((err) => {
    console.warn('[cas] local audio cache write failed:', err);
  });

  return {
    hash: resolvedHash,
    url: storedUrl,
    deduplicated: Boolean(stored.deduplicated),
    byteLength: bytes.byteLength,
    contentType,
  };
}

export async function uploadChunkedAsset(
  songId: string,
  input: Uint8Array | ArrayBuffer,
  contentType = 'audio/wav',
  chunkSize = CAS_CHUNK_BYTES,
  opts?: { signal?: AbortSignal },
): Promise<CasAssetManifest> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const safeChunk = Math.max(65_536, Math.round(chunkSize));
  const fullHash = await computeBlake3Hex(bytes);
  const slices: Uint8Array[] = [];
  if (bytes.byteLength <= safeChunk) {
    slices.push(bytes);
  } else {
    for (let offset = 0; offset < bytes.byteLength; offset += safeChunk) {
      slices.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + safeChunk)));
    }
  }

  // Pre-check remote deduplication status for multi-chunk uploads
  let existingMap: Record<string, boolean> = {};
  if (slices.length > 1) {
    const hashes = await Promise.all(slices.map((s) => computeBlake3Hex(s)));
    try {
      existingMap = await checkCasChunks(hashes, songId, opts);
    } catch (err) {
      console.warn('[cas] chunk existence pre-check unavailable, proceeding with upload:', err);
    }
  }

  const chunks: CasUploadResult[] = [];
  for (const slice of slices) {
    const chunkHash = await computeBlake3Hex(slice);
    if (existingMap[chunkHash]) {
      void opfsStore.put(`cas:${chunkHash}`, slice, contentType).catch((err) => {
        console.warn('[cas] local audio cache write failed:', err);
      });
      chunks.push({
        hash: chunkHash,
        url: `cas://${chunkHash}`,
        deduplicated: true,
        byteLength: slice.byteLength,
        contentType,
      });
      continue;
    }
    chunks.push(await uploadCasChunk(songId, slice, contentType, opts));
  }
  return {
    hash: fullHash,
    totalBytes: bytes.byteLength,
    contentType,
    chunkSize: safeChunk,
    chunks,
  };
}

/**
 * Streams a large audio asset directly from local OPFS in chunks via `openVirtualSampleStream`,
 * pre-checking deduplicated chunk hashes and uploading missing chunks without monolithic RAM copies.
 */
export async function uploadOpfsAssetToCas(
  songId: string,
  opfsKey: string,
  contentType = 'audio/wav',
  chunkSize = CAS_CHUNK_BYTES,
  opts?: { signal?: AbortSignal },
): Promise<CasAssetManifest> {
  const safeChunk = Math.max(65_536, Math.round(chunkSize));
  const stream = opfsStore.openVirtualSampleStream(opfsKey, safeChunk);
  const chunkSlices: Array<{ offset: number; length: number; hash: string }> = [];
  let totalBytes = 0;
  for (;;) {
    const startOffset = stream.offset;
    const block = await stream.readNext(safeChunk);
    if (!block || block.byteLength === 0) break;
    const hash = await computeBlake3Hex(block);
    chunkSlices.push({ offset: startOffset, length: block.byteLength, hash });
    totalBytes += block.byteLength;
  }
  if (chunkSlices.length === 0 || totalBytes === 0) {
    throw new Error('Saved local audio asset is empty or unavailable');
  }

  let existingMap: Record<string, boolean> = {};
  try {
    existingMap = await checkCasChunks(
      chunkSlices.map((c) => c.hash),
      songId,
      opts,
    );
  } catch (err) {
    console.warn('[cas] OPFS chunk existence check unavailable, proceeding with upload:', err);
  }

  const uploaded: CasUploadResult[] = [];
  for (const meta of chunkSlices) {
    if (existingMap[meta.hash]) {
      uploaded.push({
        hash: meta.hash,
        url: `cas://${meta.hash}`,
        deduplicated: true,
        byteLength: meta.length,
        contentType,
      });
      continue;
    }
    const ranged = await opfsStore.readRange(opfsKey, meta.offset, meta.length);
    if (!ranged.bytes || ranged.bytes.byteLength === 0) {
      throw new Error('Failed to read local audio chunk for upload');
    }
    uploaded.push(await uploadCasChunk(songId, ranged.bytes, contentType, opts));
  }

  const rootSeed = new TextEncoder().encode(chunkSlices.map((c) => c.hash).join(':'));
  const manifestHash = chunkSlices.length === 1 ? chunkSlices[0].hash : await computeBlake3Hex(rootSeed);
  return {
    hash: manifestHash,
    totalBytes,
    contentType,
    chunkSize: safeChunk,
    chunks: uploaded,
  };
}

/**
 * Fetches a content-addressed audio chunk from local OPFS (streamed via `openVirtualSampleStream`)
 * or authenticated chunk stream (`GET /api/storage/chunks/:hash?songId=...`), verifying its 64-hex
 * BLAKE3 digest fail-closed before returning bytes.
 */
export async function fetchCasChunk(
  hash: string,
  songId?: string,
  opts?: { signal?: AbortSignal },
): Promise<ArrayBuffer> {
  const normalized = hash.trim().toLowerCase();
  if (!isValidHex64(normalized)) {
    throw new Error('Invalid audio content hash');
  }

  const opfsKey = `cas:${normalized}`;
  const streamed = await opfsStore.readStreamed(opfsKey, 262_144);
  let cachedBytes: ArrayBuffer | null = null;
  if (streamed && streamed.byteLength > 0) {
    const copy = new Uint8Array(streamed.byteLength);
    copy.set(streamed);
    cachedBytes = copy.buffer;
  } else {
    cachedBytes = (await opfsStore.get(opfsKey)).bytes;
  }
  if (cachedBytes && cachedBytes.byteLength > 0) {
    const verified = await computeBlake3Hex(cachedBytes);
    if (verified === normalized) {
      return cachedBytes;
    }
    void opfsStore.delete(opfsKey).catch((err) => {
      console.warn('[cas] failed to evict corrupted local audio cache:', err);
    });
  }

  const trimmedSongId = songId?.trim() ?? '';
  if (!trimmedSongId) {
    throw new Error('Project ID is required to access stored audio chunk');
  }

  const downloadRes = await api.fetch(
    `/api/storage/chunks/${encodeURIComponent(normalized)}?songId=${encodeURIComponent(trimmedSongId)}`,
    {
      method: 'GET',
      signal: opts?.signal,
    },
  );
  if (!downloadRes.ok) {
    throw new Error('Could not download stored audio chunk');
  }
  const ab = await downloadRes.arrayBuffer();
  const actualHash = await computeBlake3Hex(ab);
  if (actualHash !== normalized) {
    throw new Error('Audio integrity check failed');
  }
  void opfsStore
    .put(opfsKey, ab, downloadRes.headers.get('content-type') || 'audio/wav')
    .catch((err) => {
      console.warn('[cas] local audio cache write failed:', err);
    });
  return ab;
}

export type CasAssetKind = 'spectral' | 'freeze' | 'pitch';

const syncedOpfsManifests = new Map<string, ClipCasManifest>();

/**
 * Syncs a local OPFS audio asset (spectral edit, frozen track bounce, or pitch-resynthed clip)
 * to R2 Content-Addressed Storage, deduplicating identical hashes and returning a serializable
 * `ClipCasManifest` suitable for Loro CRDT cross-peer hydration.
 */
export async function syncOpfsAssetToCas(
  songId: string,
  opfsKey: string,
  _kind: CasAssetKind,
  contentType = 'audio/wav',
  opts?: { signal?: AbortSignal },
): Promise<ClipCasManifest | null> {
  const trimmedSong = songId.trim();
  const trimmedKey = opfsKey.trim();
  if (!trimmedSong || !trimmedKey) return null;
  const cacheKey = `${trimmedSong}:${trimmedKey}`;
  const cached = syncedOpfsManifests.get(cacheKey);
  if (cached) return cached;

  const uploaded = await uploadOpfsAssetToCas(
    trimmedSong,
    trimmedKey,
    contentType,
    CAS_CHUNK_BYTES,
    opts,
  );
  const manifest: ClipCasManifest = {
    hash: uploaded.hash,
    totalBytes: uploaded.totalBytes,
    contentType: uploaded.contentType,
    chunkSize: uploaded.chunkSize,
    chunkHashes: uploaded.chunks.map((c) => c.hash),
  };
  syncedOpfsManifests.set(cacheKey, manifest);
  return manifest;
}

/**
 * Reconstructs a multi-chunk CAS asset into local OPFS from a peer's `ClipCasManifest`,
 * verifying every chunk's BLAKE3 digest fail-closed via `fetchCasChunk`.
 */
export async function hydrateOpfsAssetFromCas(
  opfsKey: string,
  manifest: ClipCasManifest,
  songId: string,
  opts?: { signal?: AbortSignal },
): Promise<ArrayBuffer> {
  const existing = await opfsStore.get(opfsKey);
  if (existing.bytes && existing.bytes.byteLength === manifest.totalBytes) {
    return existing.bytes;
  }
  const buffers: Uint8Array[] = [];
  let total = 0;
  for (const chunkHash of manifest.chunkHashes) {
    const ab = await fetchCasChunk(chunkHash, songId, opts);
    const u8 = new Uint8Array(ab);
    buffers.push(u8);
    total += u8.byteLength;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const part of buffers) {
    merged.set(part, off);
    off += part.byteLength;
  }
  await opfsStore.put(opfsKey, merged, manifest.contentType || 'audio/wav');
  return merged.buffer;
}
