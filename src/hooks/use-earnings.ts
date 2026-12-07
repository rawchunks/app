import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api/client';
import { keys } from '../lib/api/keys';
import { canonical } from '../lib/address';
import { readTimed, writeTimed } from '../lib/storage/quota';
import type { NetworkFilter } from '../lib/earnings';
import type { CreatorEarningsResponse } from '../lib/schema';

export function useCreatorEarnings(
  creatorAddress?: string | null,
  _networkFilter?: NetworkFilter,
  enabled = true,
) {
  const addr = canonical(creatorAddress);
  const cacheKey = addr ? `earnings:${addr}` : '';
  const cached = cacheKey ? readTimed<CreatorEarningsResponse>(cacheKey) : null;
  return useQuery({
    queryKey: keys.earnings.creator(addr),
    enabled: Boolean(addr && enabled),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<CreatorEarningsResponse> => {
      const response = await api.fetch(`/api/earnings?creator=${encodeURIComponent(addr!)}`, {
        signal,
        userAddress: addr!,
        headers: { 'x-user-address': addr! },
      });
      if (!response.ok) {
        const err = await response.json().catch(() => null);
        throw new Error(err?.error || `Could not load creator earnings (${response.status})`);
      }
      const data = (await response.json()) as CreatorEarningsResponse;
      if (cacheKey) writeTimed(cacheKey, data);
      return data;
    },
    staleTime: 60_000,
    refetchInterval: enabled ? 60_000 : false,
    refetchOnWindowFocus: false,
    retry: false,
  });
}
