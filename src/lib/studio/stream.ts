import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { canonical } from '@/lib/address';
import { api } from '@/lib/api/client';
import { StreamError, watch } from '@/lib/api/stream';
import type { Song } from '@/lib/schema';
import { readSongs, writeSongs } from '@/lib/storage/catalog';
import { store } from '@/lib/store';
import { removePending, type Batch } from './pending';

class TerminalGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalGenerationError';
  }
}

export interface FollowBatchOptions {
  batch: Batch;
  address: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  queryClient: QueryClient;
  resolveCover?: () => string;
  coverPendingAtStart?: boolean;
  onPendingCoverSongId?: (songId: string) => void;
  withUserHeader?: boolean;
  errorFallback?: string;
}

/**
 * Unified SSE watcher & finalizer for both newly dispatched Studio generations and
 * crash-resumed PendingBatch entries.
 */
export async function followGenerationBatch({
  batch,
  address,
  signal,
  isCurrent,
  queryClient,
  resolveCover,
  coverPendingAtStart = false,
  onPendingCoverSongId,
  withUserHeader = false,
  errorFallback = 'Could not follow generation',
}: FollowBatchOptions): Promise<boolean> {
  let settled = false;

  try {
    await watch(
      `/api/generation/events/${encodeURIComponent(batch.taskId)}?songId=${encodeURIComponent(batch.songId)}`,
      signal,
      async (result) => {
        if (!isCurrent()) return true;
        if (!result.status) return false;

        if (result.status === 'ready') {
          settled = true;
          removePending(address, batch.taskId);

          const returnedSongs: Array<{
            id: string;
            variation: 1 | 2;
            title: string;
            url: string;
            duration?: number;
          }> =
            Array.isArray(result.songs) && result.songs.length
              ? result.songs
              : Array.isArray(result.audioUrls)
                ? result.audioUrls.map((url: string, idx: number) => ({
                    id: idx === 0 ? result.songAId : result.songBId,
                    variation: (idx + 1) as 1 | 2,
                    title: batch.pairSlots[idx]?.title || `${batch.baseTitle} (#${idx + 1})`,
                    url,
                    duration: result.durations?.[idx],
                  }))
                : [];

          if (
            !returnedSongs.length ||
            returnedSongs.some((item) => !item.id || typeof item.url !== 'string' || !item.url)
          ) {
            throw new TerminalGenerationError('Generation returned no audio');
          }

          const finalCover =
            (resolveCover ? resolveCover() : batch.resolvedTrackCover) ||
            batch.resolvedTrackCover ||
            '';
          const finalizedSongs: Song[] = [];

          for (let index = 0; index < returnedSongs.length; index++) {
            const item = returnedSongs[index];
            if (coverPendingAtStart && !finalCover) {
              onPendingCoverSongId?.(item.id);
            }
            const targetPlaceholder = batch.placeholders[index];
            const song: Song = {
              ...(targetPlaceholder?.song ?? batch.placeholders[0].song),
              id: item.id,
              url: item.url,
              duration: item.duration ?? result.durations?.[index],
              title: item.title || `${batch.baseTitle} (#${index + 1})`,
              image: finalCover || targetPlaceholder?.song.image || '',
              album_ids: batch.genAlbumId ? [batch.genAlbumId] : [],
            };
            finalizedSongs.push(song);

            if (targetPlaceholder) {
              store.updateTrack(targetPlaceholder.id, { status: 'ready', progress: 100, song });
            } else {
              store.addTracks([
                {
                  id: `${batch.placeholders[0].id}-${index + 1}`,
                  batchId: batch.taskId,
                  song,
                  variation: (index + 1) as 1 | 2,
                  status: 'ready',
                  progress: 100,
                },
              ]);
            }

            if (coverPendingAtStart && finalCover) {
              void api
                .fetch(`/api/songs/${encodeURIComponent(item.id)}`, {
                  method: 'PATCH',
                  userAddress: address,
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ image: finalCover }),
                })
                .catch((coverErr) => {
                  console.warn('[studio] Could not attach cover to finalized song:', coverErr);
                });
            }
          }

          const cached = readSongs(address) ?? [];
          const nextSongs = [
            ...finalizedSongs,
            ...cached.filter((s) => !finalizedSongs.some((done) => done.id === s.id)),
          ];
          writeSongs(nextSongs, address);

          const canon = canonical(address);
          if (canon) {
            queryClient.setQueriesData<Song[]>(
              { queryKey: ['songs', 'creator', canon] },
              () => nextSongs,
            );
            void queryClient.invalidateQueries({ queryKey: ['songs', 'creator', canon] });
          }

          toast.success(`${batch.baseTitle} ready`);
          return true;
        }

        if (result.status === 'error') {
          settled = true;
          removePending(address, batch.taskId);
          throw new TerminalGenerationError(result.error || 'Generation failed');
        }

        for (const p of batch.placeholders) {
          store.updateTrack(p.id, { progress: result.progress ?? 0 });
        }
        return false;
      },
      withUserHeader ? { userAddress: address } : undefined,
    );
  } catch (error) {
    if (!isCurrent() || signal.aborted) return false;
    const isTerminal =
      settled ||
      error instanceof TerminalGenerationError ||
      (error instanceof StreamError && error.terminal);
    if (isTerminal) {
      settled = true;
      removePending(address, batch.taskId);
      for (const p of batch.placeholders) {
        store.updateTrack(p.id, { status: 'error', progress: 0 });
      }
      toast.error(error instanceof Error ? error.message : errorFallback);
      return true;
    }
    // Transient stream drop or server restart: preserve pending batch in localStorage
    // so reconnect or reload recovers the finished songs without data loss.
    console.warn('[studio] Transient generation stream interruption; preserving pending batch:', error);
    toast.warning('Connection interrupted — still tracking your generation in the background.');
    return false;
  }

  return settled;
}
