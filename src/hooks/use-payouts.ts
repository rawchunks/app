import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSelectedUserAddress } from './use-address';
import type { UserProfile } from './use-profile';
import { canonical } from '@/lib/address';
import { keys } from '@/lib/api/keys';
import { readCachedProfile, writeCachedProfile } from '@/lib/storage/catalog';
import {
  getPayoutStatus,
  onboardCreator,
  updatePayoutMethod,
  uploadCreatorDocument,
  withdrawRoyalties,
  type CreatorOnboardPayload,
  type CreatorOnboardResponse,
  type PayoutAccountStatus,
  type PayoutItem,
  type PayoutMethod,
  type PayoutStatusResponse,
  type UpdatePayoutMethodResponse,
  type UploadCreatorDocumentInput,
  type UploadCreatorDocumentResponse,
} from '@/lib/payouts';

export type {
  CreatorOnboardPayload,
  CreatorOnboardResponse,
  PayoutAccountStatus,
  PayoutItem,
  PayoutMethod,
  PayoutStatusResponse,
  UpdatePayoutMethodResponse,
  UploadCreatorDocumentInput,
  UploadCreatorDocumentResponse,
};

const PAYOUTS_STALE_MS = 30_000;

export function payoutsQueryKey(owner?: string | null) {
  return ['payouts', owner ? canonical(owner) : null] as const;
}

export function usePayouts(enabled = true) {
  const queryClient = useQueryClient();
  const { userAddress, readAddress, evmAddress, svmAddress, accountId } = useSelectedUserAddress();
  const effectiveAddress = userAddress ?? readAddress ?? null;
  const rawOwner = accountId ?? effectiveAddress ?? null;
  const owner = rawOwner ? canonical(rawOwner) : null;
  const queryEnabled = Boolean(enabled && owner);

  const [isOnboarding, setIsOnboarding] = useState(false);
  const [isUpdatingMethod, setIsUpdatingMethod] = useState(false);
  const [isUploadingDocument, setIsUploadingDocument] = useState(false);
  const [isWithdrawing, setIsWithdrawing] = useState(false);

  const knownAddresses = useMemo(() => {
    const set = new Set<string>();
    for (const candidate of [owner, effectiveAddress, evmAddress, svmAddress]) {
      if (candidate && candidate.trim()) {
        set.add(canonical(candidate) || candidate.trim());
      }
    }
    return Array.from(set);
  }, [owner, effectiveAddress, evmAddress, svmAddress]);

  const syncedCreatorOwnerRef = useRef<string | null>(null);

  const syncCreatorProfileCache = useCallback(
    (isActive: boolean) => {
      if (knownAddresses.length === 0) return;
      let changed = false;
      for (const addr of knownAddresses) {
        const cached = readCachedProfile(addr);
        if (Boolean(cached?.isCreator) !== isActive) {
          changed = true;
        }
        writeCachedProfile(addr, { isCreator: isActive });
        queryClient.setQueryData<UserProfile | undefined>(keys.profile.user(addr), (prev) =>
          prev ? (Boolean(prev.isCreator) === isActive ? prev : { ...prev, isCreator: isActive }) : prev,
        );
      }
      if (changed) {
        void queryClient.invalidateQueries({ queryKey: keys.profile.all });
      }
    },
    [knownAddresses, queryClient],
  );

  const query = useQuery<PayoutStatusResponse, Error>({
    queryKey: payoutsQueryKey(owner),
    enabled: queryEnabled,
    staleTime: PAYOUTS_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: () => getPayoutStatus(false),
  });

  useEffect(() => {
    if (!owner || !query.data) return;
    const active = query.data.status === 'active' || query.data.isCreator;
    const syncKey = `${owner}:${active ? '1' : '0'}`;
    if (syncedCreatorOwnerRef.current !== syncKey) {
      syncedCreatorOwnerRef.current = syncKey;
      syncCreatorProfileCache(active);
    }
  }, [owner, query.data, syncCreatorProfileCache]);

  const applyStatusSnapshot = useCallback(
    (next: PayoutStatusResponse) => {
      if (owner) {
        queryClient.setQueryData(payoutsQueryKey(owner), next);
        const active = next.status === 'active' || next.isCreator;
        syncedCreatorOwnerRef.current = `${owner}:${active ? '1' : '0'}`;
        syncCreatorProfileCache(active);
      }
    },
    [owner, queryClient, syncCreatorProfileCache],
  );

  const refresh = useCallback(
    async (fresh = true): Promise<PayoutStatusResponse | null> => {
      if (!owner) return null;
      const next = await getPayoutStatus(fresh);
      applyStatusSnapshot(next);
      void queryClient.invalidateQueries({ queryKey: ['payouts'] });
      void queryClient.invalidateQueries({ queryKey: ['credits'] });
      void queryClient.invalidateQueries({ queryKey: keys.profile.all });
      return next;
    },
    [owner, applyStatusSnapshot, queryClient],
  );

  const onboard = useCallback(
    async (payload: CreatorOnboardPayload): Promise<CreatorOnboardResponse> => {
      setIsOnboarding(true);
      try {
        const result = await onboardCreator(payload);
        applyStatusSnapshot(result);
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: ['payouts'] }),
          queryClient.invalidateQueries({ queryKey: ['credits'] }),
          queryClient.invalidateQueries({ queryKey: keys.profile.all }),
        ]);
        return result;
      } finally {
        setIsOnboarding(false);
      }
    },
    [applyStatusSnapshot, queryClient],
  );

  const updateMethod = useCallback(
    async (externalAccountToken: string): Promise<UpdatePayoutMethodResponse> => {
      setIsUpdatingMethod(true);
      try {
        const result = await updatePayoutMethod(externalAccountToken);
        if (owner) {
          queryClient.setQueryData<PayoutStatusResponse | undefined>(
            payoutsQueryKey(owner),
            (prev) =>
              prev
                ? {
                    ...prev,
                    payoutMethod: result.payoutMethod ?? prev.payoutMethod,
                    status: result.status,
                    isCreator: result.status === 'active',
                    currentlyDue: result.currentlyDue,
                  }
                : prev,
          );
        }
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: ['payouts'] }),
          queryClient.invalidateQueries({ queryKey: keys.profile.all }),
        ]);
        return result;
      } finally {
        setIsUpdatingMethod(false);
      }
    },
    [owner, queryClient],
  );

  const uploadDocument = useCallback(
    async (input: UploadCreatorDocumentInput): Promise<UploadCreatorDocumentResponse> => {
      setIsUploadingDocument(true);
      try {
        const result = await uploadCreatorDocument(input);
        if (owner) {
          const active = result.status === 'active';
          syncedCreatorOwnerRef.current = `${owner}:${active ? '1' : '0'}`;
          syncCreatorProfileCache(active);
        }
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: ['payouts'] }),
          queryClient.invalidateQueries({ queryKey: keys.profile.all }),
        ]);
        return result;
      } finally {
        setIsUploadingDocument(false);
      }
    },
    [owner, queryClient, syncCreatorProfileCache],
  );

  const withdraw = useCallback(
    async (amountAtomics: string): Promise<{ ok: boolean; payout: PayoutItem }> => {
      setIsWithdrawing(true);
      try {
        const result = await withdrawRoyalties(amountAtomics);
        await Promise.allSettled([
          queryClient.invalidateQueries({ queryKey: ['payouts'] }),
          queryClient.invalidateQueries({ queryKey: ['credits'] }),
          queryClient.invalidateQueries({ queryKey: keys.profile.all }),
        ]);
        return result;
      } finally {
        setIsWithdrawing(false);
      }
    },
    [queryClient],
  );

  return {
    data: query.data ?? null,
    isLoading: queryEnabled && query.isPending,
    error: query.error ? query.error.message : null,
    refresh,
    onboard,
    updateMethod,
    uploadDocument,
    withdraw,
    isOnboarding,
    isUpdatingMethod,
    isUploadingDocument,
    isWithdrawing,
  };
}
