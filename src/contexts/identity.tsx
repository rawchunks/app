import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useActiveAccount, useActiveWallet, useActiveWalletConnectionStatus, useAdminWallet } from "thirdweb/react";
import { QueryClientContext } from '@tanstack/react-query';
import { useChain } from "@/contexts/network";
import { isEvmNetwork } from "@/lib/chain/registry";
import { useSolanaSmartAccount } from "@/hooks/use-svm";
import { useScopeGuard } from "@/hooks/use-guard";
import { getSmartAccountAdminWallet } from "@/lib/evm/wallet";
import { isSolanaBrowserAccount } from "@/lib/svm/wallet";
import { cachedAddress, clearCachedAccount, clearWorkstationSong, readCachedAccount, readCachedWalletAuthToken, writeCachedAccount } from '@/lib/storage/account';
import { writeCachedProfile } from '@/lib/storage/catalog';
import { purge } from '@/lib/storage/quota';
import { api, API_URL } from '@/lib/api/client';
import { bus } from '@/lib/bus';
import { store } from '@/lib/store';
import { resolveSigner, type Signer } from '@/lib/terms';

const SYNC_TTL_MS = 30 * 60_000;
const AUTH_FAILURE_COOLDOWN_MS = 60_000;
const SESSION_PROBE_COOLDOWN_MS = 15_000;
const PAIR_SYNC_DEBOUNCE_MS = 350;
const MOUNT_RECONNECT_GRACE_MS = 1500;
const syncedWalletPairs = new Set<string>();
const inFlightWalletPairSyncs = new Set<string>();
const syncedSessionCookies = new Set<string>();
const inFlightSessionHandshakes = new Map<string, Promise<string | null>>();
const declinedChallengeAddresses = new Set<string>();
const attemptedInteractiveAddresses = new Set<string>();
const failedAuthUntil = new Map<string, number>();
const probedSessionUntil = new Map<string, number>();

interface SessionUserSnapshot {
  evmAddress?: string | null;
  svmAddress?: string | null;
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  isAdmin?: boolean;
  isWriter?: boolean;
}

function isFreshSessionSync(prefix: string, key: string): boolean {
  try {
    const raw = sessionStorage.getItem(`${prefix}:${key}`);
    if (!raw) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && Date.now() - ts < SYNC_TTL_MS;
  } catch (err) {
    console.warn('[identity] Failed to read session sync timestamp:', err);
    return false;
  }
}

function markSessionSync(prefix: string, key: string): void {
  try {
    sessionStorage.setItem(`${prefix}:${key}`, String(Date.now()));
  } catch (err) {
    console.warn('[identity] Failed to write session sync timestamp:', err);
  }
}

function clearSessionSyncs(): void {
  syncedWalletPairs.clear();
  inFlightWalletPairSyncs.clear();
  syncedSessionCookies.clear();
  inFlightSessionHandshakes.clear();
  declinedChallengeAddresses.clear();
  attemptedInteractiveAddresses.clear();
  failedAuthUntil.clear();
  probedSessionUntil.clear();
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && (k.startsWith('rc_sync_pair:') || k.startsWith('rc_sync_cookie:'))) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) sessionStorage.removeItem(k);
  } catch (err) {
    console.warn('[identity] Failed to clear session sync markers:', err);
  }
}

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch (err) {
    console.warn('[identity] Failed to parse auth JSON response:', err);
    return null;
  }
}

function useOptionalQueryClient() {
  return useContext(QueryClientContext) ?? null;
}

function useIdentityState() {
  const account = useActiveAccount();
  const activeWallet = useActiveWallet();
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const connectionStatus = useActiveWalletConnectionStatus();
  const queryClient = useOptionalQueryClient();
  const [cached, setCached] = useState(readCachedAccount);
  const [pairedAddresses, setPairedAddresses] = useState<{ evmAddress: string | null; svmAddress: string | null }>({
    evmAddress: null,
    svmAddress: null,
  });
  const {
    paymentNetwork,
    setSelectedNetwork,
    solanaChains,
    evmChains,
    getChainByNetworkId,
  } = useChain();
  const {
    swigAddress,
    evmSignerAddress,
    isActivated: swigActivated,
    isCreating,
    requiredFundingLamports,
    currentFundingLamports,
    error,
    create,
  } = useSolanaSmartAccount();

  const rawAccountAddress = account?.address?.trim() || null;
  const isAccountSvm = Boolean(rawAccountAddress && !rawAccountAddress.startsWith("0x"));
  const liveEvmAddress = rawAccountAddress && !isAccountSvm ? rawAccountAddress : null;
  const liveSvmAddress = isAccountSvm ? rawAccountAddress : (swigAddress ?? null);
  const isActivated = isAccountSvm ? true : swigActivated;

  useEffect(() => {
    const nextCached = readCachedAccount();
    setCached(nextCached);
    if (!liveEvmAddress && !liveSvmAddress) {
      setPairedAddresses({ evmAddress: null, svmAddress: null });
    }
  }, [liveEvmAddress, liveSvmAddress, connectionStatus]);

  const autoSwitchedIdentityRef = useRef<string | null>(null);
  useEffect(() => {
    if (!liveEvmAddress && !liveSvmAddress) {
      autoSwitchedIdentityRef.current = null;
      return;
    }
    if (!paymentNetwork) return;
    const identityKey = `${liveEvmAddress ?? ""}:${liveSvmAddress ?? ""}:${evmSignerAddress ?? ""}`;
    if (autoSwitchedIdentityRef.current === identityKey) return;
    if (liveSvmAddress && !liveEvmAddress && isEvmNetwork(paymentNetwork)) {
      const targetSolana = solanaChains?.[0]?.network;
      if (!targetSolana) return;
      autoSwitchedIdentityRef.current = identityKey;
      setSelectedNetwork?.(targetSolana);
      return;
    }
    if (liveEvmAddress && !liveSvmAddress && !evmSignerAddress && !isEvmNetwork(paymentNetwork)) {
      const targetEvm = evmChains?.[0]?.network;
      if (!targetEvm) return;
      autoSwitchedIdentityRef.current = identityKey;
      setSelectedNetwork?.(targetEvm);
    }
  }, [liveEvmAddress, liveSvmAddress, evmSignerAddress, paymentNetwork, solanaChains, evmChains, setSelectedNetwork]);

  const isEvm = isEvmNetwork(paymentNetwork);
  const hasLiveWallet = Boolean(liveEvmAddress || liveSvmAddress);
  const hadLiveConnectionRef = useRef(false);
  if (hasLiveWallet) {
    hadLiveConnectionRef.current = true;
  }
  const [mountReconnectGrace, setMountReconnectGrace] = useState(() => Boolean(readCachedAccount()));
  useEffect(() => {
    if (hasLiveWallet || !cached) {
      setMountReconnectGrace(false);
      return;
    }
    if (connectionStatus === 'unknown' || connectionStatus === 'connecting') {
      return;
    }
    const timer = setTimeout(() => setMountReconnectGrace(false), MOUNT_RECONNECT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [hasLiveWallet, cached, connectionStatus]);

  const isReconnecting =
    Boolean(cached) &&
    !hasLiveWallet &&
    (connectionStatus === 'unknown' ||
      connectionStatus === 'connecting' ||
      (mountReconnectGrace && !hadLiveConnectionRef.current));
  const evmAddress =
    liveEvmAddress ||
    (liveSvmAddress ? pairedAddresses.evmAddress : null) ||
    (isReconnecting && cached?.address ? cached.address : null);
  const cachedMatchingSvm =
    liveEvmAddress && evmSignerAddress && cached?.address && cached.address.toLowerCase() === liveEvmAddress.toLowerCase()
      ? cached.svmAddress ?? null
      : null;
  const svmAddress =
    liveSvmAddress ||
    (liveEvmAddress ? pairedAddresses.svmAddress || cachedMatchingSvm : null) ||
    (isReconnecting && cached?.svmAddress ? cached.svmAddress : null);
  const userAddress = isEvm
    ? (liveEvmAddress ?? (liveSvmAddress ? (pairedAddresses.evmAddress ?? liveSvmAddress) : null))
    : (liveSvmAddress ?? (liveEvmAddress ? (pairedAddresses.svmAddress ?? svmAddress) : null));
  const readAddress = userAddress ?? liveEvmAddress ?? liveSvmAddress ?? cachedAddress(cached, paymentNetwork ?? '', isEvm, connectionStatus);
  const accountId = evmAddress ? evmAddress.toLowerCase() : (svmAddress ?? userAddress ?? readAddress ?? null);
  const isResolving = isReconnecting || (Boolean(evmSignerAddress) && !isEvm && (!svmAddress || !isActivated || isCreating));

  // Root identity lifecycle purge runs ONLY on an actual live account switch.
  // Transient `isReconnecting` / brief `disconnected` states during page refresh NEVER wipe
  // `rc_session_token`, cached account, or React Query cache; explicit user Logout (`disconnect`)
  // and cross-tab remote logout handle full session teardown.
  const liveCanonicalIdentity = (liveEvmAddress || liveSvmAddress)?.toLowerCase() ?? null;
  const prevKnownIdentityRef = useRef<string | null>(
    (liveEvmAddress || liveSvmAddress || cached?.address || cached?.svmAddress)?.toLowerCase() ?? null,
  );

  useEffect(() => {
    if (!liveCanonicalIdentity) return;
    const prev = prevKnownIdentityRef.current;
    const matchesCachedPair = Boolean(
      prev &&
        (prev === liveCanonicalIdentity ||
          (cached?.address && cached.address.toLowerCase() === prev && liveEvmAddress?.toLowerCase() === prev) ||
          (cached?.svmAddress && cached.svmAddress.toLowerCase() === prev && liveSvmAddress?.toLowerCase() === prev) ||
          (pairedAddresses.evmAddress && pairedAddresses.evmAddress.toLowerCase() === prev) ||
          (pairedAddresses.svmAddress && pairedAddresses.svmAddress.toLowerCase() === prev)),
    );
    if (prev && !matchesCachedPair) {
      api.setSignedSessionToken(null);
      purge();
      setPairedAddresses({ evmAddress: null, svmAddress: null });
      clearSessionSyncs();
      bus.resetSession();
      store.clearUserWorkspace(false);
      queryClient?.clear();
      clearWorkstationSong();
      bus.broadcastAccountSwitch(liveCanonicalIdentity);
    }
    prevKnownIdentityRef.current = liveCanonicalIdentity;
  }, [liveCanonicalIdentity, liveEvmAddress, liveSvmAddress, cached?.address, cached?.svmAddress, pairedAddresses.evmAddress, pairedAddresses.svmAddress, queryClient]);

  // Centralize store.setUserAddress in the root provider
  useEffect(() => {
    const activeAddress = userAddress ?? readAddress ?? '';
    store.setUserAddress(activeAddress, evmAddress, svmAddress);
  }, [userAddress, readAddress, evmAddress, svmAddress]);

  const applySyncedUser = useCallback(
    (data: SessionUserSnapshot | null | undefined, fallbackEvm: string | null, fallbackSvm: string | null) => {
      if (!data) return;
      const rawSvm =
        typeof data.svmAddress === 'string' && data.svmAddress && !data.svmAddress.startsWith('svm_pending_')
          ? data.svmAddress
          : null;
      const resolvedEvm = typeof data.evmAddress === 'string' && data.evmAddress ? data.evmAddress : fallbackEvm;
      const resolvedSvm = rawSvm ?? fallbackSvm;
      if (resolvedEvm || resolvedSvm) {
        setPairedAddresses((prev) =>
          prev.evmAddress === (resolvedEvm ?? null) && prev.svmAddress === (resolvedSvm ?? null)
            ? prev
            : { evmAddress: resolvedEvm ?? null, svmAddress: resolvedSvm ?? null },
        );
        const syncedKey = `${(resolvedEvm ?? '').toLowerCase()}:${resolvedSvm ?? ''}`;
        syncedWalletPairs.add(syncedKey);
        markSessionSync('rc_sync_pair', syncedKey);
      }
      const profile = {
        nickname: data.nickname ?? null,
        avatar: data.avatar ?? null,
        bio: data.bio ?? null,
      };
      if (resolvedEvm) writeCachedProfile(resolvedEvm, profile);
      if (resolvedSvm) writeCachedProfile(resolvedSvm, profile);
      writeCachedAccount(
        resolvedEvm ?? '',
        paymentNetwork ?? '',
        resolvedSvm,
        profile.nickname,
        profile.avatar,
        profile.bio,
        evmSignerAddress,
        { isAdmin: Boolean(data.isAdmin), isWriter: Boolean(data.isWriter) },
      );
      const nextSnap = readCachedAccount();
      setCached((prev) => {
        if (
          prev?.address === nextSnap?.address &&
          prev?.svmAddress === nextSnap?.svmAddress &&
          prev?.nickname === nextSnap?.nickname &&
          prev?.avatar === nextSnap?.avatar &&
          prev?.bio === nextSnap?.bio &&
          prev?.isAdmin === nextSnap?.isAdmin &&
          prev?.isWriter === nextSnap?.isWriter
        ) {
          return prev;
        }
        return nextSnap;
      });
    },
    [paymentNetwork, evmSignerAddress],
  );

  // Establish verified signed session (30-day HttpOnly cookie + x-session-token) for both
  // Thirdweb embedded wallets (via x-wallet-auth-token) and external browser wallets
  // (MetaMask / Phantom / Solflare / Backpack via one-time challenge signature).
  const ensureSignedSession = useCallback(async (targetAddr?: string | null, interactive = false): Promise<string | null> => {
    const sessionAddr = (targetAddr || liveEvmAddress || liveSvmAddress || '').trim();
    if (!sessionAddr) return null;
    const normAddr = sessionAddr.startsWith('0x') ? sessionAddr.toLowerCase() : sessionAddr;

    const existing = api.getSignedSessionToken(normAddr);
    if (existing) return existing;

    const failureUntil = failedAuthUntil.get(normAddr);
    if (failureUntil && Date.now() < failureUntil) return null;

    const inflight = inFlightSessionHandshakes.get(normAddr);
    if (inflight) return inflight;

    const run = (async (): Promise<string | null> => {
      const tokenSource = activeWallet?.getAuthToken ? activeWallet : (rawAdminWallet ?? activeWallet);
      const authToken = tokenSource?.getAuthToken?.() || readCachedWalletAuthToken(accountId ?? sessionAddr);

      // 1. Thirdweb embedded wallet: silent automatic session mint
      if (authToken) {
        let res: Response;
        try {
          res = await fetch(`${API_URL}/api/auth/session`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'content-type': 'application/json',
              'x-session-user-address': sessionAddr,
              'x-wallet-auth-token': authToken,
            },
            body: '{}',
          });
        } catch (err) {
          console.warn('[identity] Embedded session request failed:', err);
          failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
          return null;
        }
        if (res.ok) {
          const data = await readJsonSafe<{ token?: string; user?: SessionUserSnapshot }>(res);
          if (typeof data?.token === 'string' && data.token) {
            api.setSignedSessionToken(data.token);
            failedAuthUntil.delete(normAddr);
            markSessionSync('rc_sync_cookie', `${normAddr}:${authToken.slice(-12)}`);
            applySyncedUser(data.user, liveEvmAddress, liveSvmAddress);
            return data.token;
          }
        }
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }

      // 2. Check whether a 30-day HttpOnly rc_session cookie already exists for this wallet
      const probeUntil = probedSessionUntil.get(normAddr);
      if (!probeUntil || Date.now() >= probeUntil) {
        let probe: Response | null = null;
        try {
          probe = await fetch(`${API_URL}/api/auth/session`, {
            method: 'GET',
            credentials: 'include',
            headers: { 'x-session-user-address': sessionAddr },
          });
        } catch (err) {
          console.warn('[identity] Session cookie probe failed:', err);
          probedSessionUntil.set(normAddr, Date.now() + SESSION_PROBE_COOLDOWN_MS);
        }
        if (probe?.ok) {
          const data = await readJsonSafe<{ token?: string; user?: SessionUserSnapshot }>(probe);
          if (typeof data?.token === 'string' && data.token) {
            const currentToken = api.getSignedSessionToken();
            api.setSignedSessionToken(data.token);
            const matched = api.getSignedSessionToken(normAddr);
            if (matched) {
              probedSessionUntil.delete(normAddr);
              applySyncedUser(data.user, liveEvmAddress, liveSvmAddress);
              return matched;
            }
            // Cookie belongs to a paired primary wallet without this derived address yet:
            // preserve the valid token instead of wiping it!
            if (currentToken && !api.getSignedSessionToken()) {
              api.setSignedSessionToken(currentToken);
            }
            probedSessionUntil.set(normAddr, Date.now() + SESSION_PROBE_COOLDOWN_MS);
          }
        } else if (probe) {
          probedSessionUntil.set(normAddr, Date.now() + SESSION_PROBE_COOLDOWN_MS);
        }
      }

      if (
        !interactive ||
        declinedChallengeAddresses.has(normAddr) ||
        attemptedInteractiveAddresses.has(normAddr)
      ) {
        return null;
      }

      // 3. External EVM or Solana browser wallet: one-time 30-day challenge signature
      const signer = (account && typeof account.signMessage === 'function')
        ? account
        : (adminWallet?.getAccount?.() && typeof adminWallet.getAccount()?.signMessage === 'function'
          ? adminWallet.getAccount()!
          : null);
      if (!signer) return null;
      const signingAddr = signer.address.trim();
      const normSigningAddr = signingAddr.startsWith('0x') ? signingAddr.toLowerCase() : signingAddr;
      if (normSigningAddr !== normAddr) {
        return null;
      }

      attemptedInteractiveAddresses.add(normAddr);

      let challengeRes: Response;
      try {
        challengeRes = await fetch(`${API_URL}/api/auth/challenge`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ address: signingAddr }),
        });
      } catch (err) {
        console.warn('[identity] Auth challenge request failed:', err);
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }
      if (!challengeRes.ok) {
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }
      const challenge = await readJsonSafe<{ message?: string; challengeToken?: string }>(challengeRes);
      if (!challenge?.message || !challenge?.challengeToken) {
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }

      let signature: string;
      try {
        signature = await signer.signMessage({ message: challenge.message });
      } catch (signErr) {
        console.warn('[identity] Wallet sign-in challenge declined or failed:', signErr);
        declinedChallengeAddresses.add(normAddr);
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }

      let sessionRes: Response;
      try {
        sessionRes = await fetch(`${API_URL}/api/auth/session`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            address: signingAddr,
            message: challenge.message,
            signature,
            challengeToken: challenge.challengeToken,
          }),
        });
      } catch (err) {
        console.warn('[identity] Auth session exchange failed:', err);
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }
      if (!sessionRes.ok) {
        failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
        return null;
      }
      const data = await readJsonSafe<{ token?: string; user?: SessionUserSnapshot }>(sessionRes);
      if (typeof data?.token === 'string' && data.token) {
        api.setSignedSessionToken(data.token);
        declinedChallengeAddresses.delete(normAddr);
        failedAuthUntil.delete(normAddr);
        applySyncedUser(data.user, liveEvmAddress, liveSvmAddress);
        return data.token;
      }
      failedAuthUntil.set(normAddr, Date.now() + AUTH_FAILURE_COOLDOWN_MS);
      return null;
    })();

    inFlightSessionHandshakes.set(normAddr, run);
    try {
      return await run;
    } finally {
      inFlightSessionHandshakes.delete(normAddr);
    }
  }, [liveEvmAddress, liveSvmAddress, activeWallet, rawAdminWallet, adminWallet, account, accountId, applySyncedUser]);

  // Background API calls must NEVER pop interactive wallet signMessage prompts.
  useEffect(() => {
    api.registerSessionEnsurer((addr) => ensureSignedSession(addr, false));
    return () => api.registerSessionEnsurer(null);
  }, [ensureSignedSession]);

  useEffect(() => {
    const sessionAddr = rawAccountAddress;
    if (!sessionAddr || isReconnecting) return;
    const normAddr = sessionAddr.startsWith('0x') ? sessionAddr.toLowerCase() : sessionAddr;
    if (api.getSignedSessionToken(normAddr)) return;
    const tokenSource = activeWallet?.getAuthToken ? activeWallet : (rawAdminWallet ?? activeWallet);
    const hasAuthToken = Boolean(tokenSource?.getAuthToken?.() || readCachedWalletAuthToken(accountId ?? sessionAddr));
    // Embedded wallets mint silently; external wallets silently reuse cookie or sign at most once on connect
    void ensureSignedSession(sessionAddr, !hasAuthToken && Boolean(account?.signMessage));
  }, [rawAccountAddress, isReconnecting, activeWallet, rawAdminWallet, account, accountId, ensureSignedSession]);

  // Coalesce wallet pair sync to backend once wallet addresses settle (at most 1 PUT /api/user).
  useEffect(() => {
    if (!liveEvmAddress && !liveSvmAddress) return;
    if (liveEvmAddress && evmSignerAddress && !liveSvmAddress && isCreating) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const sessionAddr = rawAccountAddress || liveEvmAddress || liveSvmAddress || '';
      if (!sessionAddr) return;

      writeCachedAccount(liveEvmAddress ?? '', paymentNetwork ?? '', liveSvmAddress, undefined, undefined, undefined, evmSignerAddress);

      void ensureSignedSession(sessionAddr, false)
        .then(async (tok) => {
          if (cancelled) return;
          const tokenSource = activeWallet?.getAuthToken ? activeWallet : (rawAdminWallet ?? activeWallet);
          const hasAuthToken = Boolean(tokenSource?.getAuthToken?.() || readCachedWalletAuthToken(accountId ?? sessionAddr));
          if (!tok && !hasAuthToken) return;

          const payload = api.getSignedSessionPayload(sessionAddr);
          const sessionProvesBoth = Boolean(
            liveEvmAddress &&
              liveSvmAddress &&
              payload?.evm?.toLowerCase() === liveEvmAddress.toLowerCase() &&
              payload?.svm === liveSvmAddress,
          );
          const alreadyPairedBoth = Boolean(
            liveEvmAddress &&
              liveSvmAddress &&
              pairedAddresses.evmAddress?.toLowerCase() === liveEvmAddress.toLowerCase() &&
              pairedAddresses.svmAddress === liveSvmAddress,
          );

          const syncEvm = liveEvmAddress || null;
          const syncSvm = liveSvmAddress && (!liveEvmAddress || sessionProvesBoth || alreadyPairedBoth)
            ? liveSvmAddress
            : null;
          const syncKey = `${(syncEvm ?? '').toLowerCase()}:${syncSvm ?? ''}`;
          if (!syncEvm && !syncSvm) return;
          if (
            syncedWalletPairs.has(syncKey) ||
            inFlightWalletPairSyncs.has(syncKey) ||
            isFreshSessionSync('rc_sync_pair', syncKey)
          ) {
            syncedWalletPairs.add(syncKey);
            return;
          }

          inFlightWalletPairSyncs.add(syncKey);
          syncedWalletPairs.add(syncKey);
          try {
            const res = await api.fetch('/api/user', {
              method: 'PUT',
              headers: {
                'content-type': 'application/json',
                'x-session-user-address': sessionAddr,
              },
              body: JSON.stringify({
                ...(syncEvm ? { evmAddress: syncEvm } : {}),
                ...(syncSvm ? { svmAddress: syncSvm } : {}),
              }),
            });
            if (!res.ok) {
              if (res.status >= 500) syncedWalletPairs.delete(syncKey);
              return;
            }
            const data = await readJsonSafe<SessionUserSnapshot>(res);
            markSessionSync('rc_sync_pair', syncKey);
            if (!cancelled) {
              applySyncedUser(data, syncEvm, syncSvm);
            }
          } catch (err) {
            console.warn('[identity] Wallet pair sync failed:', err);
            syncedWalletPairs.delete(syncKey);
          } finally {
            inFlightWalletPairSyncs.delete(syncKey);
          }
        });
    }, PAIR_SYNC_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    liveEvmAddress,
    liveSvmAddress,
    rawAccountAddress,
    paymentNetwork,
    evmSignerAddress,
    isCreating,
    pairedAddresses.evmAddress,
    pairedAddresses.svmAddress,
    activeWallet,
    rawAdminWallet,
    accountId,
    ensureSignedSession,
    applySyncedUser,
  ]);

  useEffect(() => {
    const wipeRemoteSession = () => {
      api.setSignedSessionToken(null);
      clearSessionSyncs();
      setPairedAddresses({ evmAddress: null, svmAddress: null });
      setCached(readCachedAccount());
      try { void activeWallet?.disconnect(); } catch { }
      try { void rawAdminWallet?.disconnect(); } catch { }
      bus.resetSession();
      store.clearUserWorkspace(false);
      queryClient?.clear();
      clearWorkstationSong();
    };

    const unsubLogout = bus.onRemoteLogout(() => {
      purge();
      clearCachedAccount();
      wipeRemoteSession();
    });

    const unsubSwitch = bus.onRemoteAccountSwitch((nextAddress) => {
      const currentEvm = liveEvmAddress?.toLowerCase();
      const currentSvm = liveSvmAddress?.toLowerCase();
      const target = nextAddress.toLowerCase();
      if (target !== currentEvm && target !== currentSvm) {
        wipeRemoteSession();
      }
    });

    const handleStorage = (e: StorageEvent) => {
      if (e.key !== 'last_account') return;
      if (!e.newValue) {
        wipeRemoteSession();
        return;
      }
      try {
        const parsed = JSON.parse(e.newValue) as { address?: string; svmAddress?: string } | null;
        const nextEvm = parsed?.address?.toLowerCase();
        const nextSvm = parsed?.svmAddress?.toLowerCase();
        const currentEvm = liveEvmAddress?.toLowerCase();
        const currentSvm = liveSvmAddress?.toLowerCase();
        if ((currentEvm && nextEvm && currentEvm !== nextEvm) || (currentSvm && nextSvm && currentSvm !== nextSvm)) {
          wipeRemoteSession();
        }
      } catch { }
    };

    window.addEventListener('storage', handleStorage);
    return () => {
      unsubLogout();
      unsubSwitch();
      window.removeEventListener('storage', handleStorage);
    };
  }, [activeWallet, rawAdminWallet, liveEvmAddress, liveSvmAddress, queryClient]);

  const disconnect = useCallback(() => {
    api.setSignedSessionToken(null);
    clearSessionSyncs();
    setPairedAddresses({ evmAddress: null, svmAddress: null });
    purge();
    clearCachedAccount();
    setCached(null);
    void fetch(`${API_URL}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    }).catch(() => { });
    bus.resetSession();
    store.clearUserWorkspace(true);
    queryClient?.clear();
    clearWorkstationSong();
    try { void activeWallet?.disconnect(); } catch { }
    try { void rawAdminWallet?.disconnect(); } catch { }
  }, [activeWallet, rawAdminWallet, queryClient]);

  const addresses = useMemo(() => {
    const list: string[] = [];
    const candidates = [
      evmAddress,
      svmAddress,
      userAddress,
      readAddress,
    ];
    for (const item of candidates) {
      if (item && !list.some((existing) => existing.toLowerCase() === item.toLowerCase())) {
        list.push(item);
      }
    }
    return list;
  }, [evmAddress, svmAddress, userAddress, readAddress]);

  const matchesIdentity = useCallback(
    (target?: string | null) => {
      if (!target) return false;
      const clean = target.trim().toLowerCase();
      return addresses.some((addr) => addr.toLowerCase() === clean);
    },
    [addresses],
  );

  const chain = paymentNetwork ? getChainByNetworkId(paymentNetwork) : undefined;
  const operationKey = `${paymentNetwork}:${evmAddress}:${evmSignerAddress}:${svmAddress}:${chain?.rpcUrl}:${chain?.assetAddress}`;
  const guard = useScopeGuard(operationKey);
  const assertCurrent = useCallback(() => guard.assertCurrent(), [guard]);

  const captureSolanaOperation = () => {
    assertCurrent();
    if (isEvm || !chain || !svmAddress) throw new Error("Solana signer or network is not ready");
    if (isAccountSvm && isSolanaBrowserAccount(account) && account.address === svmAddress) {
      const browserAccount = account;
      return {
        chain,
        walletAddress: svmAddress,
        signerAddress: "",
        assertCurrent,
        activate: async () => { assertCurrent(); },
        signMessage: async (message: Uint8Array) => {
          assertCurrent();
          if (account?.address !== browserAccount.address) throw new Error("The Solana wallet changed; retry the operation");
          const signature = await browserAccount.signMessage({ message: { raw: message } });
          assertCurrent();
          return signature;
        },
        signTransaction: async (wireTransactionBytes: Uint8Array) => {
          assertCurrent();
          if (account?.address !== browserAccount.address) throw new Error("The Solana wallet changed; retry the operation");
          const signed = await browserAccount.signSolanaTransaction(wireTransactionBytes);
          assertCurrent();
          return signed;
        },
      };
    }
    const signer = adminWallet?.getAccount();
    if (!signer || signer.address !== evmSignerAddress) throw new Error("Solana signer or network is not ready");
    return {
      chain,
      walletAddress: svmAddress,
      signerAddress: signer.address,
      assertCurrent,
      activate: async () => { assertCurrent(); await create(); assertCurrent(); },
      signMessage: async (message: Uint8Array) => {
        assertCurrent();
        if (adminWallet?.getAccount()?.address !== signer.address) throw new Error("The admin signer changed; retry the operation");
        const signature = await signer.signMessage({ message: { raw: message } });
        assertCurrent();
        return signature;
      },
      signTransaction: undefined as ((wireTransactionBytes: Uint8Array) => Promise<Uint8Array>) | undefined,
    };
  };

  const signer = useMemo<Signer | null>(
    () => resolveSigner(account, adminWallet),
    [account, adminWallet],
  );

  return {
    userAddress,
    readAddress,
    accountId,
    isReconnecting,
    evmAddress,
    svmAddress,
    addresses,
    matchesIdentity,
    disconnect,
    signer,
    evmSignerAddress,
    isActivated,
    isActivating: isCreating,
    activate: create,
    requiredFundingLamports,
    currentFundingLamports,
    paymentNetwork,
    isEvm,
    isResolving,
    error,
    assertCurrent,
    captureSolanaOperation,
  };
}

export type IdentityContextValue = ReturnType<typeof useIdentityState>;

export const IdentityContext = createContext<IdentityContextValue | null>(null);

export function IdentityProvider({ children }: { children: React.ReactNode }) {
  const value = useIdentityState();
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>;
}
