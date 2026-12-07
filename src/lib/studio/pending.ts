import { canonical } from '@/lib/address';
import type { Track } from '@/lib/schema';
import { write as writeStorage } from '@/lib/storage/quota';

export interface Batch {
  taskId: string;
  songId: string;
  baseTitle: string;
  pairSlots: Array<{ id: string; variation: 1 | 2; title: string }>;
  placeholders: Track[];
  genAlbumId: string | null;
  resolvedTrackCover: string;
  createdAt: number;
}

const PENDING_GEN_TTL_MS = 15 * 60_000;

function pendingKey(addr: string): string {
  return `pending-gen:${canonical(addr) || addr}`;
}

export function readPending(addr: string): Batch[] {
  if (typeof localStorage === 'undefined' || !addr) return [];
  try {
    const raw = localStorage.getItem(pendingKey(addr));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - PENDING_GEN_TTL_MS;
    return parsed.filter(
      (item): item is Batch =>
        Boolean(
          item &&
            typeof item.taskId === 'string' &&
            typeof item.songId === 'string' &&
            typeof item.createdAt === 'number' &&
            item.createdAt > cutoff &&
            Array.isArray(item.placeholders) &&
            item.placeholders.length > 0,
        ),
    );
  } catch {
    return [];
  }
}

export function writePending(addr: string, items: Batch[]): void {
  if (typeof localStorage === 'undefined' || !addr) return;
  try {
    if (items.length === 0) {
      localStorage.removeItem(pendingKey(addr));
    } else {
      writeStorage(localStorage, pendingKey(addr), JSON.stringify(items));
    }
  } catch {
    // Storage persistence is best-effort
  }
}

export function addPending(addr: string, batch: Batch): void {
  writePending(addr, [batch, ...readPending(addr).filter((item) => item.taskId !== batch.taskId)]);
}

export function removePending(addr: string, taskId: string): void {
  writePending(addr, readPending(addr).filter((item) => item.taskId !== taskId));
}
