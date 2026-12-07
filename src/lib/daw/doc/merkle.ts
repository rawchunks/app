import type { DocSnapshot } from './index';

export interface MerkleCommit {
  hash: string;
  parents: string[];
  branch: string;
  message: string;
  author: 'human' | 'assistant' | 'gpu';
  createdAt: string;
  snapshot: DocSnapshot;
}

export interface MerkleBranch {
  name: string;
  headHash: string;
  isPreview: boolean;
  createdAt: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Deterministic 64-hex content hash (uses WebCrypto SHA-256 when available, with deterministic FNV/SHA-mix fallback).
 */
export async function hashContentHex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {}
  }
  // Deterministic 256-bit mixing fallback for environments without SubtleCrypto
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  for (let i = 0; i < bytes.length; i++) {
    const lane = i & 7;
    state[lane] = Math.imul(state[lane] ^ bytes[i] ^ (i + 1), 0x01000193) >>> 0;
    state[(lane + 3) & 7] = ((state[(lane + 3) & 7] << 7) | (state[(lane + 3) & 7] >>> 25)) ^ state[lane];
  }
  return Array.from(state, (w) => w.toString(16).padStart(8, '0')).join('');
}

export class MerkleDag {
  private commits = new Map<string, MerkleCommit>();
  private branches = new Map<string, MerkleBranch>();
  private activeBranch = 'main';

  public async commit(opts: {
    snapshot: DocSnapshot;
    message: string;
    author?: 'human' | 'assistant' | 'gpu';
    branch?: string;
    parents?: string[];
  }): Promise<MerkleCommit> {
    const branchName = opts.branch || this.activeBranch;
    const existingBranch = this.branches.get(branchName);
    const parents = opts.parents ?? (existingBranch ? [existingBranch.headHash] : []);
    const createdAt = new Date().toISOString();
    const payload = stableStringify({
      parents,
      branch: branchName,
      message: opts.message,
      author: opts.author ?? 'human',
      snapshot: opts.snapshot,
    });
    const hash = await hashContentHex(payload);
    const entry: MerkleCommit = {
      hash,
      parents,
      branch: branchName,
      message: opts.message,
      author: opts.author ?? 'human',
      createdAt,
      snapshot: structuredClone(opts.snapshot),
    };
    this.commits.set(hash, entry);
    this.branches.set(branchName, {
      name: branchName,
      headHash: hash,
      isPreview: branchName.startsWith('ai-preview/'),
      createdAt: existingBranch?.createdAt ?? createdAt,
    });
    return entry;
  }

  public createBranch(name: string, fromHash?: string): MerkleBranch | null {
    const sourceHash = fromHash ?? this.branches.get(this.activeBranch)?.headHash;
    if (!sourceHash || !this.commits.has(sourceHash)) return null;
    const branch: MerkleBranch = {
      name,
      headHash: sourceHash,
      isPreview: name.startsWith('ai-preview/'),
      createdAt: new Date().toISOString(),
    };
    this.branches.set(name, branch);
    return branch;
  }

  public switchBranch(name: string): MerkleCommit | null {
    const branch = this.branches.get(name);
    if (!branch) return null;
    this.activeBranch = name;
    return this.commits.get(branch.headHash) ?? null;
  }

  public getActiveBranch(): string {
    return this.activeBranch;
  }

  public listBranches(): MerkleBranch[] {
    return Array.from(this.branches.values());
  }

  public getCommit(hash: string): MerkleCommit | undefined {
    return this.commits.get(hash);
  }

  public getHistory(branchName = this.activeBranch, limit = 50): MerkleCommit[] {
    const out: MerkleCommit[] = [];
    const seen = new Set<string>();
    let cursor = this.branches.get(branchName)?.headHash;
    while (cursor && out.length < limit && !seen.has(cursor)) {
      seen.add(cursor);
      const commit = this.commits.get(cursor);
      if (!commit) break;
      out.push(commit);
      cursor = commit.parents[0];
    }
    return out;
  }
}
