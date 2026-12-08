import { useRef, useState } from 'react';
import { useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import * as thirdwebReact from 'thirdweb/react';
import { useActiveAccount, useAdminWallet } from 'thirdweb/react';
import { readContract, type PreparedTransaction } from 'thirdweb';
import type { Confirmation, Order } from '@/components/checkout/rail';
import { toast } from 'sonner';
import type { NetworkId, SolanaNetworkId } from '@compose-market/sdk/chains';
import { useSelectedUserAddress } from './use-address';
import { canonical } from '../lib/address';
import { getSmartAccountAdminWallet } from '../lib/evm/wallet';
import { executeEvmTransaction } from '../lib/evm/execute';
import { readTimed, writeTimed } from '../lib/storage/quota';
import { waitUsdc } from '../lib/chain/balance';
import { thirdwebClient } from '../lib/chain/client';
import { getNetworkMode } from '../lib/chain/config';
import {
  getChainByNetwork,
  getEvmChainObject,
  getNetworkRpcUrl,
  isEvmNetwork,
  isMainnet,
} from '../lib/chain/registry';
import { Fault, type Session } from '../lib/onramp';
import { buyLicense, getFactoryContract, requireEvmDeployment } from '../lib/evm/contracts';
import { activateSolanaAccount } from '../lib/svm/activate';
import { fetchSolanaHasLicense, fetchSolanaSong, relaySolanaBuyLicense, requireSolanaDeployment } from '../lib/svm/programs';
import { isSolanaBrowserAccount } from '../lib/svm/wallet';
import { creditsApi } from '../lib/credits';
import { api } from '../lib/api/client';
import { fetchFromIpfs } from '../lib/api/ipfs';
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

const licenseKey = (song: Song, evmAddress: string | null, svmAddress: string | null) => [
  'license',
  song.id,
  song.network,
  song.chain_song_id,
  song.metadata_cid,
  evmAddress ? canonical(evmAddress) : null,
  svmAddress,
];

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
        if (!Number.isSafeInteger(metadata.licenses) || metadata.licenses < 0) {
          throw new Error('The minted license allocation is unavailable');
        }
        return metadata.licenses;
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

export function useLicense(song: Song, onEditSong?: (song: Song) => void, includeSales = true, readOnMount = true) {
  const account = useActiveAccount();
  let activeWallet: ReturnType<typeof thirdwebReact.useActiveWallet> | undefined;
  try { activeWallet = thirdwebReact.useActiveWallet(); } catch { /* Partial unit test mocks may omit useActiveWallet. */ }
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const { userAddress, evmAddress, svmAddress, evmSignerAddress, paymentNetwork, captureSolanaOperation, assertCurrent } = useSelectedUserAddress();
  const [pending, setPending] = useState(false);
  const queryClient = useQueryClient();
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

  const allocation = useQuery({
    queryKey: ['allocation', song.metadata_cid],
    enabled: Boolean(includeSales && !song.source && !song.is_remix && song.chain_song_id && song.metadata_cid),
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const metadata = await fetchFromIpfs<Song>(song.metadata_cid!);
      if (!Number.isSafeInteger(metadata.licenses) || metadata.licenses < 0) throw new Error('The minted license allocation is unavailable');
      return metadata.licenses;
    },
  });
  let sold: number | undefined;
  let salesError = allocation.error;
  if (allocation.data !== undefined && query.data) {
    try { sold = licenseSales(allocation.data, query.data.remaining); }
    catch (error) { salesError = error instanceof Error ? error : new Error('Could not read license sales'); }
  }

  const testnetMode = getNetworkMode() === 'testnet' && !isMainnet(song.network);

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
    if (userAddress) {
      try {
        const res = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}/remix`, {
          method: 'POST',
          userAddress,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ensureOnly: true }),
        });
        if (res.ok) {
          const created = await res.json();
          if (created && typeof created.id === 'string') {
            const canon = canonical(userAddress);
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
    }
    toast.success('License purchased. You can remix this song from Profile.');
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
        toast.success('License purchased. You can remix this song from Profile.');
      }
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Could not buy the license'); }
    finally { setPending(false); }
  };

  const createFiatOrder = async (idempotencyKey: string) => {
    if (song.source || song.is_remix) throw new Error('Remixes cannot be licensed');
    if (!account || !userAddress) throw new Error('Connect your wallet');
    if (paymentNetwork !== song.network) throw new Error('Select the song network in your wallet');
    if (!song.chain_song_id || !song.network) throw new Error('The license is unavailable');
    const state = await query.refetch({ throwOnError: true });
    assertCurrent();
    if (!state.data) throw new Error('The license is unavailable');
    if (state.data.owned) throw new Error('You already own a license for this song');
    if (!state.data.available || state.data.remaining === 0n) throw new Error('No licenses are available');
    const result = await creditsApi<
      ({ operationId: string; orderId: string; status: string } & Partial<Order>)
    >(
      'license/create-order',
      {
        songId: song.id,
        chainSongId: song.chain_song_id,
        network: song.network,
        amountAtomics: state.data.price.toString(),
        walletAddress: userAddress,
      },
      idempotencyKey,
    );
    return { ...result, price: state.data.price };
  };

  const finalizeCardLicense = async (
    confirm: () => Promise<{ status: string }>,
    price?: bigint,
  ) => {
    if (pending) return;
    setPending(true);
    try {
      const solana = !isEvmNetwork(paymentNetwork) ? captureSolanaOperation() : null;
      const capture = await confirm();
      if (capture.status !== 'completed' && capture.status !== 'credited') throw new Error('Card payment could not be confirmed');
      const state = await query.refetch({ throwOnError: true });
      assertCurrent();
      if (!state.data || !song.chain_song_id || !song.network) throw new Error('The license is unavailable');
      if (!state.data.owned) {
        await executeOnChainPurchase(price ?? state.data.price, solana);
      } else {
        await queryClient.invalidateQueries({ queryKey: ['license', song.id] });
        assertCurrent();
        toast.success('License purchased. You can remix this song from Profile.');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not complete card license purchase');
      throw error;
    } finally {
      setPending(false);
    }
  };

  const completeFiatOrder = ({ operationId, orderId, price }: { operationId: string; orderId: string; price?: bigint }) =>
    finalizeCardLicense(
      () => creditsApi<{ status: string; coinflowPaymentId?: string | null }>('license/capture-order', {
        operationId,
        orderId,
      }),
      price,
    );

  const completeThirdwebOrder = (confirmation: Confirmation & { price?: bigint }) =>
    finalizeCardLicense(
      () => creditsApi<{ status: string }>('thirdweb/confirm-order', {
        operationId: confirmation.operationId,
        onrampId: confirmation.onrampId,
        transactionHash: confirmation.transactionHash,
        chainId: confirmation.chainId,
      }),
      confirmation.price,
    );

  const prefetchLicense = async (): Promise<bigint> => {
    if (song.source || song.is_remix) {
      throw new Fault('Remixes cannot be licensed', 'invalid_request', 400, false);
    }
    if (!song.chain_song_id || !song.network) {
      throw new Fault('The license is unavailable', 'not_found', 404, false);
    }
    const buyerAddress = isEvmNetwork(song.network) ? evmAddress : svmAddress;
    if (!account || !buyerAddress) {
      throw new Fault('Connect your wallet', 'unauthorized', 401, false);
    }
    const state = await query.refetch({ throwOnError: true });
    assertCurrent();
    if (!state.data) throw new Fault('The license is unavailable', 'not_found', 404, false);
    if (state.data.owned) throw new Fault('You already own a license for this song', 'conflict', 409, false);
    if (!state.data.available || state.data.remaining === 0n) {
      throw new Fault('No licenses are available', 'conflict', 409, false);
    }
    return state.data.price;
  };

  const completeCardLicense = async (fulfilled: Session, prefetchedPrice?: bigint): Promise<void> => {
    if (pending) return;
    if (!song.chain_song_id || !song.network) {
      throw new Fault('The license is unavailable', 'not_found', 404, false);
    }
    if (fulfilled.network !== song.network) {
      throw new Fault('Select the song network in your wallet', 'network_mismatch', 409, false);
    }
    const buyerAddress = fulfilled.walletAddress || (isEvmNetwork(song.network) ? evmAddress : svmAddress);
    if (!account || !buyerAddress) {
      throw new Fault('Connect your wallet', 'unauthorized', 401, false);
    }
    const chainMeta = getChainByNetwork(song.network);
    if (!chainMeta?.assetAddress) {
      throw new Fault('The song network is unavailable', 'unsupported_network', 503, false);
    }
    setPending(true);
    try {
      let solana: ReturnType<typeof captureSolanaOperation> | null = null;
      if (!isEvmNetwork(song.network)) {
        if (paymentNetwork === song.network) {
          solana = captureSolanaOperation();
        } else if (isSolanaBrowserAccount(account) && account.address === buyerAddress) {
          const browserAccount = account;
          solana = {
            chain: chainMeta,
            walletAddress: buyerAddress,
            signerAddress: '',
            assertCurrent,
            activate: async () => {
              assertCurrent();
            },
            signMessage: async (message: Uint8Array) => {
              assertCurrent();
              const signature = await browserAccount.signMessage({ message: { raw: message } });
              assertCurrent();
              return signature;
            },
            signTransaction: async (wireTransactionBytes: Uint8Array) => {
              assertCurrent();
              const signed = await browserAccount.signSolanaTransaction(wireTransactionBytes);
              assertCurrent();
              return signed;
            },
          };
        } else {
          const signer = adminWallet?.getAccount();
          if (!signer || (evmSignerAddress && signer.address !== evmSignerAddress)) {
            throw new Fault('Solana account signer is not ready', 'wallet_not_ready', 400, false);
          }
          solana = {
            chain: chainMeta,
            walletAddress: buyerAddress,
            signerAddress: signer.address,
            assertCurrent,
            activate: async () => {
              assertCurrent();
              await activateSolanaAccount({
                chain: chainMeta,
                signer,
                walletAddress: buyerAddress,
                assertCurrent,
              });
              assertCurrent();
            },
            signMessage: async (message: Uint8Array) => {
              assertCurrent();
              const signature = await signer.signMessage({ message: { raw: message } });
              assertCurrent();
              return signature;
            },
            signTransaction: undefined,
          };
        }
      }

      const requiredAmount = prefetchedPrice ?? BigInt(fulfilled.destinationAmountAtomics);
      const arrived = await waitUsdc({
        network: song.network as NetworkId,
        owner: buyerAddress,
        assetAddress: chainMeta.assetAddress,
        rpcUrl: chainMeta.rpcUrl,
        minAmount: requiredAmount,
        timeoutMs: 45_000,
        intervalMs: 2_000,
      });
      assertCurrent();
      if (arrived < requiredAmount) {
        throw new Fault(
          'Card funds have not settled on-chain yet. Retry shortly.',
          'deposit_not_confirmed',
          409,
          true,
        );
      }
      const state = await query.refetch({ throwOnError: true });
      assertCurrent();
      if (!state.data) {
        throw new Fault('The license is unavailable', 'not_found', 404, false);
      }
      if (!state.data.owned) {
        await executeOnChainPurchase(prefetchedPrice ?? state.data.price, solana);
      } else {
        await queryClient.invalidateQueries({ queryKey: ['license', song.id] });
        assertCurrent();
        toast.success('License purchased. You can remix this song from Profile.');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not complete card license purchase');
      throw error;
    } finally {
      setPending(false);
    }
  };

  const remix = async () => {
    if (pending || !onEditSong) return;
    if (!userAddress) { toast.error('Connect your wallet'); return; }
    if (paymentNetwork !== song.network) { toast.error('Select the song network in your wallet'); return; }
    setPending(true);
    try {
      const state = await query.refetch({ throwOnError: true });
      if (!state.data?.owned) throw new Error('A purchased license is required to remix this song');
      const response = await api.fetch(`/api/songs/${encodeURIComponent(song.id)}/remix`, { method: 'POST', userAddress });
      const created = await response.json();
      if (!response.ok) throw new Error(created.error || 'Could not open a remix');
      const canon = canonical(userAddress);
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
    buy,
    createFiatOrder,
    completeFiatOrder,
    completeThirdwebOrder,
    prefetchLicense,
    completeCardLicense,
    testnetMode,
    remix,
    pending,
    sold,
    salesError,
  };
}

