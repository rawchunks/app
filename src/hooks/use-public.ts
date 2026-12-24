import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useActiveAccount } from 'thirdweb/react';
import { toast } from 'sonner';
import { useSelectedUserAddress } from './use-address';
import { useMint } from './use-mint';
import { api } from '@/lib/api/client';
import { keys } from '@/lib/api/keys';
import { normalizeSong } from '@/lib/api/songs';
import type { Pricing } from '@/lib/mint';
import { store } from '@/lib/store';
import type { Song } from '@/lib/schema';

export function usePublic() {
  const queryClient = useQueryClient();
  const account = useActiveAccount();
  const { userAddress } = useSelectedUserAddress();
  const { ensure } = useMint();
  const [pending, setPending] = useState<string | null>(null);

  const toggle = async (song: Song, pricing?: Pricing): Promise<Song | null> => {
    if (pending) return null;
    if (!account || !userAddress) { toast.error('Connect your wallet'); return null; }
    setPending(song.id);
    try {
      const nextPublic = !song.public;
      const current = song.public ? song : await ensure(song, pricing);
      const updates: Partial<Song> = { public: nextPublic };
      const response = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}`, {
        userAddress,
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save song visibility');
      const updatedSong: Song =
        result && typeof result === 'object' && typeof result.id === 'string' && 'url' in result
          ? normalizeSong({ ...current, ...result, ...updates })
          : {
              ...current,
              ...updates,
              ...(result?.creator ? { creator: result.creator } : {}),
              ...(result?.published_at ? { published_at: result.published_at } : {}),
            };
      store.updateSong(song.id, updatedSong);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: keys.songs.public }),
        queryClient.invalidateQueries({ queryKey: keys.songs.creatorAll }),
        queryClient.invalidateQueries({ queryKey: keys.market.all }),
        queryClient.invalidateQueries({ queryKey: keys.songs.paginatedAll }),
        queryClient.invalidateQueries({ queryKey: keys.earnings.all }),
      ]);
      toast.success(updates.public ? 'Song is public' : 'Song is private');
      return updatedSong;
    } catch (error) {
      console.error(error);
      const firstLine = error instanceof Error ? error.message.split('\n')[0]?.trim() : '';
      const detail = firstLine && firstLine.length <= 160 ? firstLine : '';
      toast.error(
        song.public
          ? (detail || 'Could not update song visibility')
          : (detail || 'Publication failed. Try again later.'),
      );
      return null;
    } finally { setPending(null); }
  };
  return { toggle, pending };
}
