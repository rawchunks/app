import { useRef, useState } from 'react';
import { useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import * as thirdwebReact from 'thirdweb/react';
import { useActiveAccount, useAdminWallet } from 'thirdweb/react';
import { readContract, type PreparedTransaction } from 'thirdweb';
import { toast } from 'sonner';
import type { SolanaNetworkId } from '@compose-market/sdk/chains';
import { useSelectedUserAddress } from './use-address';
import { canonical } from '../lib/address';
import { emitCreditCharge } from '../lib/bus';
import { sanitizePaymentError } from '../lib/credits';
import { usdcToWei } from '../lib/format';
import { getSmartAccountAdminWallet } from '../lib/evm/wallet';
import { executeEvmTransaction } from '../lib/evm/execute';
import { readTimed, writeTimed } from '../lib/storage/quota';
import { thirdwebClient } from '../lib/chain/client';
import { getNetworkMode } from '../lib/chain/config';
import {
  getEvmChainObject,
  getNetworkRpcUrl,
  isEvmNetwork,
  isMainnet,
} from '../lib/chain/registry';
import { buyLicense, getFactoryContract, requireEvmDeployment } from '../lib/evm/contracts';
import { fetchSolanaHasLicense, fetchSolanaSong, relaySolanaBuyLicense, requireSolanaDeployment } from '../lib/svm/programs';
import { api } from '../lib/api/client';
import { fetchFromIpfs } from '../lib/api/ipfs';
import { normalizeSong } from '../lib/api/songs';
import { licenseSales } from '../lib/earnings';
import type { Song } from '../lib/schema';

const LICENSE_STALE_MS = 5 * 60_000;
const LICENSE_GC_MS = 30 * 60_000;

interface LicenseReadResult {
  owned: boolean;
  price: bigint;
  remaining: bigint;
  available: boolean;
}

interface SerializedLicenseRead {
  owned: boolean;
  price: string;
  remaining: string;
  available: boolean;
}

export interface OffChainLicenseStatus {
  licensed: boolean;
  license: {
    id: string;
    songId: string;
    source?: string;
    createdAt?: string;
  } | null;
  remaining?: number | null;
}

const licenseKey = (song: Song, evmAddress: string | null, svmAddress: string | null) => [
  'license',
  song.id,
  song.network,
  song.chain_song_id,
  song.metadata_cid,
  evmAddress ? canonical(evmAddress) : null,
  svmAddress,
];

function offChainLicenseKey(songId: string, userAddress: string | null) {
  return ['license', 'offchain', songId, userAddress ? canonical(userAddress) : null] as const;
}

function licenseStorageKey(song: Song, evmAddress: string | null, svmAddress: string | null): string {
  return `lic:${song.id}:${song.network ?? ''}:${song.chain_song_id ?? ''}:${evmAddress ? canonical(evmAddress) : ''}:${svmAddress ?? ''}`;
}

function readCachedLicense(
  song: Song,
  evmAddress: string | null,
  svmAddress: string | null,
): { data: LicenseReadResult; updatedAt: number } | null {
  const entry = readTimed<SerializedLicenseRead>(licenseStorageKey(song, evmAddress, svmAddress));
  if (!entry) return null;
  try {
    return {
      updatedAt: entry.updatedAt,
      data: {
        owned: Boolean(entry.data.owned),
        price: BigInt(entry.data.price),
        remaining: BigInt(entry.data.remaining),
        available: Boolean(entry.data.available),
      },
    };
  } catch {
    return null;
  }
}

function writeCachedLicense(
  song: Song,
  evmAddress: string | null,
  svmAddress: string | null,
  result: LicenseReadResult,
): void {
  writeTimed<SerializedLicenseRead>(licenseStorageKey(song, evmAddress, svmAddress), {
    owned: result.owned,
    price: result.price.toString(),
    remaining: result.remaining.toString(),
    available: result.available,
  });
}

const NON_LICENSABLE_REMIX: LicenseReadResult = {
  owned: false,
  price: 0n,
  remaining: 0n,
  available: false,
};

async function readLicense(song: Song, evmAddress: string | null, svmAddress: string | null): Promise<LicenseReadResult> {
  if (song.source || song.is_remix) {
    writeCachedLicense(song, evmAddress, svmAddress, NON_LICENSABLE_REMIX);
    return NON_LICENSABLE_REMIX;
  }
  if (!song.chain_song_id || !song.network || !song.metadata_cid) throw new Error('The song has not been minted');
  const id = BigInt(song.chain_song_id);
  let result: LicenseReadResult;
  if (isEvmNetwork(song.network)) {
    const chain = getEvmChainObject(song.network);
    if (!chain) throw new Error('The song network is unavailable');
    const factory = getFactoryContract(thirdwebClient, chain);
    const data = await readContract({ contract: factory, method: 'getSong', params: [id] });
    if (data.isRemix) {
      writeCachedLicense(song, evmAddress, svmAddress, NON_LICENSABLE_REMIX);
      return NON_LICENSABLE_REMIX;
    }
    if (data.creator.toLowerCase() !== song.creator.toLowerCase() || data.metadataUri !== `ipfs://${song.metadata_cid}`) throw new Error('The song mint does not match the catalogue');
    const owned = evmAddress ? await readContract({ contract: factory, method: 'hasLicense', params: [id, evmAddress] }) : false;
    result = { owned, price: data.licensePrice, remaining: data.licenseAmount, available: data.remixable && !data.isRemix };
  } else {
    const args = { network: song.network as SolanaNetworkId, rpcUrl: getNetworkRpcUrl(song.network), songId: id };
    const data = await fetchSolanaSong(args);
    if (data.isRemix) {
      writeCachedLicense(song, evmAddress, svmAddress, NON_LICENSABLE_REMIX);
      return NON_LICENSABLE_REMIX;
    }
    if (data.creator !== song.creator || data.metadataUri !== `ipfs://${song.metadata_cid}`) throw new Error('The song mint does not match the catalogue');
    const owned = svmAddress ? await fetchSolanaHasLicense({ ...args, user: svmAddress }) : false;
    result = { owned, price: data.licensePrice, remaining: data.licenseAmount, available: data.remixable && !data.isRemix };
  }
  writeCachedLicense(song, evmAddress, svmAddress, result);
  return result;
}

async function fetchOffChainLicense(songId: string, userAddress: string): Promise<OffChainLicenseStatus> {
  const res = await api.fetch(`/api/songs/${encodeURIComponent(songId)}/license`, {
    method: 'GET',
    userAddress,
  });
  if (res.status === 401 || res.status === 404) {
    return { licensed: false, license: null };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(sanitizePaymentError(data, 'Could not verify license status'));
  }
  return {
    licensed: Boolean(data?.licensed),
    license: data?.license ?? null,
    ...(typeof data?.remaining === 'number' ? { remaining: data.remaining } : {}),
  };
}

export function useLicensedSongs(songs: Song[], enabled = true) {
  const { readAddress, userAddress, evmAddress, svmAddress } = useSelectedUserAddress();
  const effectiveUser = userAddress || readAddress;
  const originals = songs.filter(song => !song.source && !song.is_remix && song.chain_song_id && song.network && song.metadata_cid);
  const results = useQueries({
    queries: originals.map(song => {
      const cached = readCachedLicense(song, evmAddress, svmAddress);
      return {
        queryKey: licenseKey(song, evmAddress, svmAddress),
        enabled: Boolean(enabled && effectiveUser),
        initialData: cached?.data,
        initialDataUpdatedAt: cached?.updatedAt ?? 0,
        staleTime: LICENSE_STALE_MS,
        gcTime: LICENSE_GC_MS,
        retry: false,
        queryFn: () => readLicense(song, evmAddress, svmAddress),
      };
    })
  });
  return {
    songs: effectiveUser ? originals.filter((_, index) => results[index].data?.owned) : [],
    loading: Boolean(enabled && effectiveUser) && results.some(result => result.isPending),
    error: results.find(result => result.error)?.error ?? null,
  };
}

export interface LiveSongLicenseMetrics {
  sold?: number;
  remaining?: number;
  minted?: number;
  priceUsd?: number;
}

export function useCatalogLicenseSales(songs: Song[], enabled = true): Record<string, LiveSongLicenseMetrics> {
  const { evmAddress, svmAddress } = useSelectedUserAddress();
  const eligible = songs.filter(
    song => !song.source && !song.is_remix && Boolean(song.chain_song_id && song.network && song.metadata_cid),
  );

  const licenseResults = useQueries({
    queries: eligible.map(song => {
      const cached = readCachedLicense(song, evmAddress, svmAddress);
      return {
        queryKey: licenseKey(song, evmAddress, svmAddress),
        enabled: Boolean(enabled && song.chain_song_id && song.network),
        initialData: cached?.data,
        initialDataUpdatedAt: cached?.updatedAt ?? 0,
        staleTime: LICENSE_STALE_MS,
        gcTime: LICENSE_GC_MS,
        retry: false,
        queryFn: () => readLicense(song, evmAddress, svmAddress),
      };
    }),
  });

  const allocationResults = useQueries({
    queries: eligible.map(song => ({
      queryKey: ['allocation', song.metadata_cid],
      enabled: Boolean(enabled && song.chain_song_id && song.metadata_cid),
      staleTime: Infinity,
      gcTime: LICENSE_GC_MS,
      retry: false,
      queryFn: async () => {
        const metadata = await fetchFromIpfs<Song>(song.metadata_cid!);
        const alloc = metadata.licenses;
        if (typeof alloc !== 'number' || !Number.isSafeInteger(alloc) || alloc < 0) {
          throw new Error('The minted license allocation is unavailable');
        }
        return alloc;
      },
    })),
  });

  const out: Record<string, LiveSongLicenseMetrics> = {};
  eligible.forEach((song, index) => {
    const lic = licenseResults[index]?.data;
    const minted = allocationResults[index]?.data;
    let sold: number | undefined;
    if (minted !== undefined && lic !== undefined) {
      try {
        sold = licenseSales(minted, lic.remaining);
      } catch {
        // Ignore allocation mismatch
      }
    }
    if (lic !== undefined || minted !== undefined) {
      out[song.id] = {
        sold,
        remaining: lic !== undefined ? Number(lic.remaining) : undefined,
        minted,
        priceUsd: lic !== undefined ? Number(lic.price) / 1_000_000 : undefined,
      };
    }
  });

  const prevRef = useRef<{ json: string; value: Record<string, LiveSongLicenseMetrics> }>({
    json: '',
    value: {},
  });
  const nextJson = JSON.stringify(out);
  if (prevRef.current.json !== nextJson) {
    prevRef.current = { json: nextJson, value: out };
  }
  return prevRef.current.value;
}

export function useLicense(
  song: Song,
  onEditSong?: (song: Song) => void,
  includeSales = true,
  readOnMount = true,
  checkOffChain = false,
) {
  const account = useActiveAccount();
  let activeWallet: ReturnType<typeof thirdwebReact.useActiveWallet> | undefined;
  try { activeWallet = thirdwebReact.useActiveWallet(); } catch { /* Partial unit test mocks may omit useActiveWallet. */ }
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const {
    userAddress,
    readAddress,
    evmAddress,
    svmAddress,
    paymentNetwork,
    captureSolanaOperation,
    assertCurrent,
  } = useSelectedUserAddress();
  const [pending, setPending] = useState(false);
  const [creditsPending, setCreditsPending] = useState(false);
  const queryClient = useQueryClient();

  const effectiveUser = userAddress || readAddress || null;
  const viewerAddresses = new Set(
    [userAddress, readAddress, evmAddress, svmAddress]
      .filter((addr): addr is string => Boolean(addr && addr.trim()))
      .map((addr) => canonical(addr) || addr.trim().toLowerCase()),
  );
  const creatorCanon = song.creator
    ? (canonical(song.creator) || song.creator.trim().toLowerCase())
    : '';
  const isOwnSong = Boolean(creatorCanon && viewerAddresses.has(creatorCanon));

  const cachedSingle = readCachedLicense(song, evmAddress, svmAddress);
  const query = useQuery({
    queryKey: licenseKey(song, evmAddress, svmAddress),
    enabled: Boolean(readOnMount && !song.source && !song.is_remix && song.chain_song_id && song.network),
    initialData: cachedSingle?.data,
    initialDataUpdatedAt: cachedSingle?.updatedAt ?? 0,
    staleTime: LICENSE_STALE_MS,
    gcTime: LICENSE_GC_MS,
    retry: false,
    queryFn: () => readLicense(song, evmAddress, svmAddress),
  });

  // Scoped strictly so /market (readOnMount=false) and /profile own songs (isOwnSong=true)
  // trigger ZERO N+1 GET /songs/:id/license requests on initial page load.
  const offChainKey = offChainLicenseKey(song.id, effectiveUser);
  const offChainQuery = useQuery<OffChainLicenseStatus>({
    queryKey: offChainKey,
    enabled: Boolean(
      (readOnMount || checkOffChain) &&
        !isOwnSong &&
        effectiveUser &&
        !song.source &&
        !song.is_remix,
    ),
    staleTime: LICENSE_STALE_MS,
    gcTime: LICENSE_GC_MS,
    retry: false,
    queryFn: () => fetchOffChainLicense(song.id, effectiveUser!),
  });

  const allocation = useQuery({
    queryKey: ['allocation', song.metadata_cid],
    enabled: Boolean(includeSales && !song.source && !song.is_remix && song.chain_song_id && song.metadata_cid),
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const metadata = await fetchFromIpfs<Song>(song.metadata_cid!);
      const alloc = metadata.licenses;
      if (typeof alloc !== 'number' || !Number.isSafeInteger(alloc) || alloc < 0) throw new Error('The minted license allocation is unavailable');
      return alloc;
    },
  });

  const hasOffChainLicense = Boolean(offChainQuery.data?.licensed);
  const offChainRemaining =
    typeof offChainQuery.data?.remaining === 'number' ? offChainQuery.data.remaining : null;

  const mergedData: LicenseReadResult | undefined = query.data
    ? {
        ...query.data,
        owned: Boolean(query.data.owned || hasOffChainLicense),
      }
    : hasOffChainLicense
      ? {
          owned: true,
          price: usdcToWei(song.license_price ?? 0),
          remaining: BigInt(Math.max(0, offChainRemaining ?? song.licenses ?? 0)),
          available: true,
        }
      : undefined;

  let sold: number | undefined;
  let salesError = allocation.error;
  if (allocation.data !== undefined && query.data) {
    try { sold = licenseSales(allocation.data, query.data.remaining); }
    catch (error) { salesError = error instanceof Error ? error : new Error('Could not read license sales'); }
  }

  const testnetMode = getNetworkMode() === 'testnet' && !isMainnet(song.network);

  const ensureWorkspaceRemixCopy = async (): Promise<void> => {
    if (!effectiveUser) return;
    try {
      const res = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}/remix`, {
        method: 'POST',
        userAddress: effectiveUser,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ensureOnly: true }),
      });
      if (res.ok) {
        const rawCreated = await res.json();
        if (rawCreated && typeof rawCreated.id === 'string') {
          const created = normalizeSong(rawCreated);
          const canon = canonical(effectiveUser);
          if (canon) {
            queryClient.setQueriesData<Song[]>(
              { queryKey: ['songs', 'creator', canon] },
              (prev) => (Array.isArray(prev) ? [created, ...prev.filter((s) => s.id !== created.id)] : prev),
            );
          }
          void queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] });
        }
      }
    } catch {
      // Best-effort copy persistence
    }
  };

  const executeOnChainPurchase = async (
    price: bigint,
    solana: ReturnType<typeof captureSolanaOperation> | null,
  ) => {
    if (!song.chain_song_id || !song.network) throw new Error('The license is unavailable');
    if (isEvmNetwork(song.network)) {
      if (!account) throw new Error('Connect your wallet');
      const chain = getEvmChainObject(song.network);
      if (!chain) throw new Error('The song network is unavailable');
      await requireEvmDeployment(chain, ['Factory', 'Remix', 'Royalties']);
      assertCurrent();
      const execute = (transaction: PreparedTransaction<any>) =>
        executeEvmTransaction({ chain, account, adminWallet, assertCurrent }, transaction);
      await buyLicense({
        client: thirdwebClient,
        chain,
        account,
        songId: BigInt(song.chain_song_id),
        price,
        execute,
        assertCurrent,
      });
    } else {
      if (!solana) throw new Error('Solana account is not ready');
      await requireSolanaDeployment({ network: song.network as SolanaNetworkId, rpcUrl: solana.chain.rpcUrl }, ['Factory', 'Remix', 'Royalties']);
      solana.assertCurrent();
      await solana.activate();
      await relaySolanaBuyLicense({
        network: song.network as SolanaNetworkId,
        rpcUrl: solana.chain.rpcUrl,
        selectedSvmAddress: solana.walletAddress,
        evmSignerAddress: solana.signerAddress,
        songId: BigInt(song.chain_song_id),
        signMessage: solana.signMessage,
        ...(solana.signTransaction ? { signTransaction: solana.signTransaction } : {}),
        assertCurrent: solana.assertCurrent,
      });
      solana.assertCurrent();
    }
    const licensed = await query.refetch({ throwOnError: true });
    assertCurrent();
    if (!licensed.data?.owned) throw new Error('The purchase has not been confirmed');
    await queryClient.invalidateQueries({ queryKey: ['license', song.id] });
    assertCurrent();
    await ensureWorkspaceRemixCopy();
    toast.success('License purchased. You can remix this song from Workspace.');
  };

  const buy = async () => {
    if (pending) return;
    if (song.source || song.is_remix) { toast.error('Remixes cannot be licensed'); return; }
    if (!account || !userAddress) { toast.error('Connect your wallet'); return; }
    if (paymentNetwork !== song.network) { toast.error('Select the song network in your wallet'); return; }
    setPending(true);
    try {
      const solana = !isEvmNetwork(paymentNetwork) ? captureSolanaOperation() : null;
      const state = await query.refetch({ throwOnError: true });
      assertCurrent();
      if (!state.data || !song.chain_song_id || !song.network) throw new Error('The license is unavailable');
      if (!state.data.owned) {
        if (!state.data.available || state.data.remaining === 0n) throw new Error('No licenses are available');
        await executeOnChainPurchase(state.data.price, solana);
      } else {
        await queryClient.invalidateQueries({ queryKey: ['license', song.id] });
        assertCurrent();
        toast.success('License purchased. You can remix this song from Workspace.');
      }
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Could not buy the license'); }
    finally { setPending(false); }
  };

  const buyWithCredits = async (): Promise<boolean> => {
    if (pending || creditsPending) return false;
    if (song.source || song.is_remix) {
      toast.error('Remixes cannot be licensed');
      return false;
    }
    if (!effectiveUser) {
      toast.error('Sign in to buy a license');
      return false;
    }
    if (isOwnSong) {
      toast.error('You already own this track');
      return false;
    }
    setCreditsPending(true);
    try {
      const res = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}/license`, {
        method: 'POST',
        userAddress: effectiveUser,
        headers: {
          'Content-Type': 'application/json',
          'x-idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(sanitizePaymentError(payload, 'Could not buy the license with credits'));
      }
      queryClient.setQueryData<OffChainLicenseStatus>(offChainKey, {
        licensed: true,
        license: payload?.license ?? { id: payload?.id ?? song.id, songId: song.id, source: 'credits' },
        ...(typeof payload?.remaining === 'number' ? { remaining: payload.remaining } : {}),
      });
      emitCreditCharge();
      await ensureWorkspaceRemixCopy();
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ['license', song.id] }),
        queryClient.invalidateQueries({ queryKey: ['credits'] }),
        queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] }),
      ]);
      toast.success('License purchased. You can remix this song from Workspace.');
      return true;
    } catch (error) {
      toast.error(sanitizePaymentError(error, 'Could not buy the license with credits'));
      return false;
    } finally {
      setCreditsPending(false);
    }
  };

  const completeCardLicense = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    try {
      if (effectiveUser) {
        const refreshed = await offChainQuery.refetch();
        if (!refreshed.data?.licensed) {
          queryClient.setQueryData<OffChainLicenseStatus>(offChainKey, {
            licensed: true,
            license: { id: song.id, songId: song.id, source: 'card' },
          });
        }
      }
      await ensureWorkspaceRemixCopy();
      await Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: ['license', song.id] }),
        queryClient.invalidateQueries({ queryKey: ['credits'] }),
        queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] }),
      ]);
      toast.success('License purchased. You can remix this song from Workspace.');
    } catch (error) {
      toast.error(sanitizePaymentError(error, 'Could not complete card license purchase'));
      throw error;
    } finally {
      setPending(false);
    }
  };

  const checkOffChainLicense = async (): Promise<OffChainLicenseStatus | null> => {
    if (!effectiveUser || isOwnSong || song.source || song.is_remix) return null;
    const res = await offChainQuery.refetch();
    return res.data ?? null;
  };

  const remix = async () => {
    if (pending || !onEditSong) return;
    if (!effectiveUser) { toast.error('Connect your wallet'); return; }
    setPending(true);
    try {
      let owned = hasOffChainLicense || Boolean(query.data?.owned);
      if (!owned && !isOwnSong) {
        const offChain = await offChainQuery.refetch();
        owned = Boolean(offChain.data?.licensed);
      }
      if (!owned && song.chain_song_id && song.network && song.metadata_cid) {
        const onChain = await query.refetch({ throwOnError: true });
        owned = Boolean(onChain.data?.owned);
      }
      if (!owned) throw new Error('A purchased license is required to remix this song');
      const response = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}/remix`, {
        method: 'POST',
        userAddress: effectiveUser,
      });
      const rawCreated = await response.json();
      if (!response.ok) throw new Error(rawCreated.error || 'Could not open a remix');
      const created = normalizeSong(rawCreated);
      const canon = canonical(effectiveUser);
      if (canon) {
        queryClient.setQueriesData<Song[]>(
          { queryKey: ['songs', 'creator', canon] },
          (prev) => (Array.isArray(prev) ? [created, ...prev.filter((s) => s.id !== created.id)] : prev),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['songs', 'creator'] });
      onEditSong(created);
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Could not open a remix'); }
    finally { setPending(false); }
  };

  return {
    ...query,
    data: mergedData,
    hasOffChainLicense,
    offChainRemaining,
    checkOffChainLicense,
    buy,
    buyWithCredits,
    completeCardLicense,
    creditsPending,
    testnetMode,
    remix,
    pending: pending || creditsPending,
    sold,
    salesError,
  };
}
