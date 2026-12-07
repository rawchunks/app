import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useActiveWallet, useAdminWallet } from 'thirdweb/react';
import { useSelectedUserAddress } from './use-address';
import { canonical } from '@/lib/address';
import { api } from '@/lib/api/client';
import { keys } from '@/lib/api/keys';
import { onCreditCharge } from '@/lib/bus';
import {
  readCachedWalletAuthToken,
  writeCachedWalletAuthToken,
} from '@/lib/storage/account';
import {
  readCachedCredits,
  readCachedPayPalClientId,
  writeCachedCredits,
  writeCachedPayPalClientId,
} from '@/lib/storage/catalog';
import { creditsApi, DEFAULT_PAYPAL_CLIENT_ID, purchaseCacheKey, zeroCredits, type CreditBalance } from '@/lib/credits';

const CREDITS_STALE_MS = 30_000;
const CREDITS_POLL_MS = 60_000;
const PROMO_STALE_MS = 5 * 60_000;

export interface CompletedTopUp {
  status: string;
  network?: string;
  walletAddress?: string;
  deliveredAtomics?: string;
  txHash?: string;
}

function normalizeBalance(raw: Partial<CreditBalance> | null | undefined, owner: string | null): CreditBalance {
  const cachedPayPal = readCachedPayPalClientId();
  const base = owner ? zeroCredits : zeroCredits;
  return {
    ...base,
    ...raw,
    availableAtomics: raw?.availableAtomics ?? base.availableAtomics,
    promo: raw?.promo ?? cachedPayPal?.promo,
    packs: raw?.packs?.length ? raw.packs : (cachedPayPal?.packs ?? []),
    paypalClientId: raw?.paypalClientId || cachedPayPal?.paypalClientId || DEFAULT_PAYPAL_CLIENT_ID,
    environment: raw?.environment || cachedPayPal?.environment || 'sandbox',
  };
}

export function useCreditAccount() {
  const queryClient = useQueryClient();
  const admin = useAdminWallet();
  const active = useActiveWallet();
  const isExternalBrowserWallet = Boolean(
    active && active.id !== 'inApp' && active.id !== 'embedded' && active.id !== 'smart' && !active.getAdminAccount?.()
  );
  const wallet = active?.getAuthToken ? active : (admin ?? active);
  const { userAddress, readAddress, accountId, isReconnecting } = useSelectedUserAddress();
  const effectiveAddress = userAddress ?? readAddress ?? null;
  const rawOwner = accountId ?? effectiveAddress ?? null;
  const owner = rawOwner ? canonical(rawOwner) : null;
  const liveAuthToken = isExternalBrowserWallet ? null : (wallet?.getAuthToken?.() ?? null);
  const authToken = isExternalBrowserWallet ? null : (liveAuthToken ?? readCachedWalletAuthToken(owner));

  useEffect(() => {
    if (owner && liveAuthToken) {
      writeCachedWalletAuthToken(owner, liveAuthToken);
    }
  }, [owner, liveAuthToken]);

  const identity = owner ?? 'anon';
  const latest = useRef({ identity, owner, effectiveAddress, authToken });
  latest.current = { identity, owner, effectiveAddress, authToken };

  const enabled = Boolean(owner && effectiveAddress);
  const canFetchBalance =
    enabled && (!isReconnecting || Boolean(authToken) || Boolean(api.getSignedSessionToken(effectiveAddress)));
  const cachedSnap = useMemo(() => (owner ? readCachedCredits(owner) : null), [owner]);

  const balanceQuery = useQuery<CreditBalance, Error>({
    queryKey: keys.credits.account(owner),
    enabled: canFetchBalance,
    staleTime: CREDITS_STALE_MS,
    refetchInterval: canFetchBalance ? CREDITS_POLL_MS : false,
    refetchOnWindowFocus: false,
    retry: false,
    initialData: () => (cachedSnap?.balance ? normalizeBalance(cachedSnap.balance, owner) : undefined),
    initialDataUpdatedAt: cachedSnap?.updatedAt ?? 0,
    queryFn: async (): Promise<CreditBalance> => {
      const { owner: reqOwner, effectiveAddress: reqAddr, authToken: reqToken } = latest.current;
      if (!reqOwner || !reqAddr) return normalizeBalance(null, null);
      const rawBalance = await creditsApi<CreditBalance>('balance', undefined, undefined, {
        userAddress: reqAddr,
        authToken: reqToken,
      });
      const balance = normalizeBalance(rawBalance, reqOwner);
      writeCachedCredits(reqOwner, balance);
      writeCachedPayPalClientId(
        balance.paypalClientId,
        balance.environment || 'sandbox',
        balance.packs,
        balance.promo,
      );
      return balance;
    },
  });

  const promoQuery = useQuery<CreditBalance, Error>({
    queryKey: keys.credits.promo,
    enabled: !enabled,
    staleTime: PROMO_STALE_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async (): Promise<CreditBalance> => {
      const data = await creditsApi<Partial<CreditBalance>>('promo');
      const normalized = normalizeBalance(data, null);
      writeCachedPayPalClientId(
        normalized.paypalClientId,
        normalized.environment || 'sandbox',
        normalized.packs,
        normalized.promo,
      );
      return normalized;
    },
  });

  const refresh = useCallback(async (_force = true): Promise<void> => {
    const { owner: reqOwner, effectiveAddress: reqAddr } = latest.current;
    if (!reqOwner || !reqAddr) return;
    await queryClient.refetchQueries({
      queryKey: keys.credits.account(reqOwner),
      exact: true,
    });
  }, [queryClient]);

  useEffect(() => {
    if (!enabled || !owner) return;
    let chargeTimer: ReturnType<typeof setTimeout> | null = null;
    const handleCharge = () => {
      if (chargeTimer) clearTimeout(chargeTimer);
      chargeTimer = setTimeout(() => {
        chargeTimer = null;
        void refresh(true);
      }, 250);
    };
    const unsubCharge = onCreditCharge(handleCharge);
    return () => {
      if (chargeTimer) clearTimeout(chargeTimer);
      unsubCharge();
    };
  }, [refresh, enabled, owner]);

  const completePurchase = useCallback(async (operationId: string): Promise<CompletedTopUp> => {
    const { effectiveAddress: reqAddr, authToken: reqToken, owner: reqOwner } = latest.current;
    const operation = await creditsApi<CompletedTopUp>(`operations/${operationId}`, undefined, undefined, {
      userAddress: reqAddr,
      authToken: reqToken,
    });
    if (operation.status !== 'completed') throw new Error('Payment is still being confirmed');
    await refresh(true);
    if (reqOwner) localStorage.removeItem(purchaseCacheKey(reqOwner));
    return operation;
  }, [refresh]);

  useEffect(() => {
    if (!enabled || !owner) return;
    let cancelled = false;
    const recover = async () => {
      const operationId = localStorage.getItem(purchaseCacheKey(owner));
      if (!operationId) return;
      try {
        if (!cancelled) await completePurchase(operationId);
      } catch {
        /* Backend reconciliation and the next poll recover a pending capture. */
      }
    };
    void recover();
    const timer = setInterval(() => void recover(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [identity, enabled, owner, completePurchase]);

  const claimPromo = useCallback(async () => {
    const { effectiveAddress: reqAddr, authToken: reqToken, owner: reqOwner } = latest.current;
    const liveToken = wallet?.getAuthToken?.() ?? reqToken;
    if (!enabled || !reqAddr || !reqOwner) throw new Error('Connect your account first');
    if (!liveToken) throw new Error('A verified email or social account is required to claim Campaign Credits');
    const rawBalance = await creditsApi<CreditBalance>('promo/claim', {}, crypto.randomUUID(), {
      userAddress: reqAddr,
      authToken: liveToken,
    });
    if (latest.current.identity !== identity) throw new Error('The account changed');
    const balance = normalizeBalance(rawBalance, reqOwner);
    writeCachedCredits(reqOwner, balance);
    queryClient.setQueryData(keys.credits.account(reqOwner), balance);
  }, [enabled, identity, wallet, queryClient]);

  const fallbackBalance = useMemo(() => normalizeBalance(cachedSnap?.balance, owner), [cachedSnap, owner]);
  const balance = enabled
    ? (balanceQuery.data ?? fallbackBalance)
    : (promoQuery.data ?? fallbackBalance);

  const loading = enabled
    ? (balanceQuery.isPending && !cachedSnap)
    : promoQuery.isPending;

  const error = enabled && balanceQuery.error
    ? (balanceQuery.error.message || 'Credits unavailable')
    : null;

  return {
    owner,
    authToken,
    enabled,
    balance,
    error,
    loading,
    refresh,
    claimPromo,
    completePurchase,
  };
}
