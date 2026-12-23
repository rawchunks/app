import { useSyncExternalStore } from 'react';
import * as thirdwebReact from 'thirdweb/react';
import { useActiveAccount, useAdminWallet } from 'thirdweb/react';
import type { Account } from 'thirdweb/wallets';
import { prepareContractCall, readContract, sendTransaction, simulateTransaction, waitForReceipt, type PreparedTransaction } from 'thirdweb';
import { parseEventLogs } from 'viem';
import { useSelectedUserAddress } from './use-address';
import { getSmartAccountAdminWallet } from '../lib/evm/wallet';
import { prepareEvmTransaction } from '../lib/evm/execute';
import { write as writeStorage } from '../lib/storage/quota';
import { thirdwebClient } from '../lib/chain/client';
import { getEvmChainObject, isEvmNetwork, getNetworkRpcUrl } from '../lib/chain/registry';
import { usdcToWei } from '../lib/format';
import { getFactoryContract, getRemixContract, requireEvmDeployment } from '../lib/evm/contracts';
import { fetchSolanaFactoryConfig, fetchSolanaSong, relaySolanaMintSong, relaySolanaRemixSong, requireSolanaDeployment } from '../lib/svm/programs';
import { uploadSongMetadata } from '../lib/api/ipfs';
import { normalizeSong } from '../lib/api/songs';
import { mintSong, type Mint, type Pricing } from '../lib/mint';
import { api } from '../lib/api/client';
import { store } from '../lib/store';
import type { Song } from '../lib/schema';
import type { SolanaNetworkId } from '@compose-market/sdk/chains';

const event = [{
  type: 'event', name: 'SongMinted', inputs: [
    { name: 'songId', type: 'uint256', indexed: true },
    { name: 'creator', type: 'address', indexed: true },
    { name: 'licenseAmount', type: 'uint256', indexed: false },
    { name: 'licensePrice', type: 'uint256', indexed: false },
    { name: 'streamPrice', type: 'uint256', indexed: false },
    { name: 'remixable', type: 'bool', indexed: false },
    { name: 'metadataUri', type: 'string', indexed: false },
  ]
}] as const;

const jobs = new Map<string, Promise<Song>>();
const listeners = new Set<() => void>();
function notify() { for (const listener of listeners) listener(); }
const STALE_SUBMISSION_MS = 60_000;
const MAX_PRICING_VALUE = 1_000_000;
function isValidPricing(value: unknown, remix: boolean): value is Pricing {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<Pricing>;
  if (typeof p.stream_price !== 'number' || !Number.isFinite(p.stream_price) || p.stream_price < 0 || p.stream_price > MAX_PRICING_VALUE) {
    return false;
  }
  if (typeof p.license_price !== 'number' || !Number.isFinite(p.license_price) || p.license_price < 0 || p.license_price > MAX_PRICING_VALUE) {
    return false;
  }
  if (typeof p.licenses !== 'number' || !Number.isSafeInteger(p.licenses) || p.licenses < 0 || p.licenses > MAX_PRICING_VALUE) {
    return false;
  }
  if (remix && (p.licenses !== 0 || p.license_price !== 0)) {
    return false;
  }
  return true;
}
function samePricing(left: Pricing, right: Pricing): boolean {
  return (
    left.stream_price === right.stream_price &&
    left.license_price === right.license_price &&
    left.licenses === right.licenses
  );
}
export function readPendingMint(songId: string): Mint | null {
  if (typeof window === 'undefined' || !songId) return null;
  try {
    const raw = localStorage.getItem(`mint:${songId}`);
    if (!raw) return null;
    const mint = JSON.parse(raw) as Mint;
    if (!mint.network || !mint.cid || !/^\d+$/.test(mint.after) || typeof mint.submitted !== 'boolean') {
      return null;
    }
    if (mint.id || mint.hash) return mint;
    if (mint.submitted && typeof mint.submittedAt === 'number' && Date.now() - mint.submittedAt <= STALE_SUBMISSION_MS) {
      return mint;
    }
    return null;
  } catch {
    return null;
  }
}
function sameAddress(left: string, right: string) { return left.startsWith('0x') ? left.toLowerCase() === right.toLowerCase() : left === right; }
function isDefiniteUnsentError(error: unknown) {
  const code = (error as { code?: number })?.code;
  if (code === 4001 || (typeof code === 'number' && code <= -32500 && code >= -32521)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /user rejected|user denied|rejected the request|cancelled|canceled|eth_sendUserOperation error|reverted during simulation|paymaster.*rejected|insufficient funds|execution reverted|\bAA\d{2}\b/i.test(message);
}
function isTransientMintError(error: unknown) {
  if ((error as { code?: number })?.code === 4001) return false;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /fetch failed|failed to fetch|networkerror|econnreset|etimedout|timeout|rate.?limit|\b(429|502|503|504)\b|ipfs.*failed|blockhash not found/i.test(message);
}

async function loadSong(id: string, userAddress: string): Promise<Song> {
  const response = await api.fetch(`/api/songs/${encodeURIComponent(id)}`, { userAddress });
  const result = await response.json();
  if (!response.ok || !result.song) throw new Error(result.error || 'Could not load the song');
  return normalizeSong(result.song);
}

export function useMint() {
  const account = useActiveAccount();
  let activeWallet: ReturnType<typeof thirdwebReact.useActiveWallet> | undefined;
  try { activeWallet = thirdwebReact.useActiveWallet(); } catch { /* Partial unit test mocks may omit useActiveWallet. */ }
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const { userAddress, evmAddress, svmAddress, paymentNetwork, captureSolanaOperation, assertCurrent, matchesIdentity } = useSelectedUserAddress();
  const pending = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => [...jobs.keys()].join(','));

  const ensure = (input: Song, pricing?: Pricing): Promise<Song> => {
    if (!userAddress) return Promise.reject(new Error('Connect your wallet'));
    const key = `mint:${input.id}`;
    const existing = jobs.get(key);
    if (existing) return existing;
    const write = (mint: Mint | null) => {
      if (!mint) { localStorage.removeItem(key); return; }
      const next: Mint = mint.submitted && !mint.hash && !mint.id
        ? { ...mint, submittedAt: mint.submittedAt ?? Date.now() }
        : { ...mint, submittedAt: undefined };
      writeStorage(localStorage, key, JSON.stringify(next));
    };
    let loadedSong: Song | null = null;
    let solana: ReturnType<typeof captureSolanaOperation> | null = null;
    let originalSongId = 0n;
    let transaction: PreparedTransaction<any> | null = null;
    let sender: Account | null = account ?? null;
    const factory = (network: string) => {
      if (!isEvmNetwork(network)) throw new Error('The song network is unavailable');
      const chain = getEvmChainObject(network);
      if (!chain) throw new Error('The song network is unavailable');
      return getFactoryContract(thirdwebClient, chain);
    };
    const isRemix = (song: Song) => Boolean(song.is_remix || song.source);
    const resolvePricing = (song: Song, override?: Pricing): Pricing => {
      const remix = isRemix(song);
      if (song.metadata_cid) {
        const existingPricing: Partial<Pricing> = {
          stream_price: song.stream_price ?? undefined,
          license_price: remix ? 0 : (song.license_price ?? undefined),
          licenses: remix ? 0 : (song.licenses ?? undefined),
        };
        if (!isValidPricing(existingPricing, remix)) {
          throw new Error('The saved song pricing is unavailable');
        }
        return existingPricing;
      }
      const candidate: Partial<Pricing> = override
        ? {
            stream_price: override.stream_price,
            license_price: remix ? 0 : override.license_price,
            licenses: remix ? 0 : override.licenses,
          }
        : {
            stream_price: song.stream_price ?? undefined,
            license_price: remix ? 0 : (song.license_price ?? undefined),
            licenses: remix ? 0 : (song.licenses ?? undefined),
          };
      if (!isValidPricing(candidate, remix)) {
        throw new Error('Set valid pricing before publishing');
      }
      return candidate;
    };
    const matches = (song: Song, mint: Mint): boolean => {
      const remix = isRemix(song);
      const expectedNet = remix ? song.network : paymentNetwork;
      if (expectedNet && mint.network !== expectedNet) return false;
      if (!mint.pricing || !isValidPricing(mint.pricing, remix)) return false;
      return samePricing(mint.pricing, resolvePricing(song, pricing));
    };
    const parent = async (song: Song, network: string) => {
      if (!isRemix(song)) return 0n;
      if (song.parent_chain_song_id) {
        if (song.network && song.network !== network) throw new Error('The source song must be minted on the same network');
        return BigInt(song.parent_chain_song_id);
      }
      if (!song.source) throw new Error('The source song must be minted on the same network');
      const source = await loadSong(song.source, userAddress);
      if (source.source || source.is_remix) throw new Error('Remixes cannot be remixed');
      if (!source.chain_song_id || source.network !== network) throw new Error('The source song must be minted on the same network');
      return BigInt(source.chain_song_id);
    };
    const read = async (network: string, id: string) => isEvmNetwork(network)
      ? readContract({ contract: factory(network), method: 'getSong', params: [BigInt(id)] })
      : fetchSolanaSong({ network: network as SolanaNetworkId, rpcUrl: getNetworkRpcUrl(network), songId: BigInt(id) });
    const ownsSong = (song: Song) => matchesIdentity
      ? matchesIdentity(song.creator)
      : [evmAddress, svmAddress, userAddress, account?.address].some(addr => Boolean(addr && sameAddress(song.creator, addr)));
    const targetCreator = (network: string, song: Song) =>
      song.chain_song_id ? song.creator : ((isEvmNetwork(network) ? account?.address : svmAddress) || song.creator);
    const verify = async (song: Song, mint: Mint) => {
      if (!mint.id) throw new Error('The mint has not been confirmed');
      const data = await read(mint.network, mint.id);
      const creator = targetCreator(mint.network, song);
      if (!creator || !sameAddress(data.creator, creator) || data.metadataUri !== `ipfs://${mint.cid}` || data.isRemix !== isRemix(song) || data.parentSongId !== await parent(song, mint.network)) {
        throw new Error('The saved mint does not match this song');
      }
    };
    const total = async (network: string) => isEvmNetwork(network)
      ? readContract({ contract: factory(network), method: 'totalSongs' })
      : (await fetchSolanaFactoryConfig({ network: network as SolanaNetworkId, rpcUrl: getNetworkRpcUrl(network) })).totalSongs;
    const runMint = () => mintSong({
      load: async () => {
        loadedSong = await loadSong(input.id, userAddress);
        return loadedSong;
      },
      save: async updates => {
        const response = await api.fetch(`/api/songs/${encodeURIComponent(input.id)}`, { userAddress, method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not save the mint');
        const normalized = normalizeSong(result);
        store.updateSong(input.id, normalized);
        return normalized;
      },
      read: () => {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const mint = JSON.parse(raw) as Mint;
        if (!mint.network || !mint.cid || !/^\d+$/.test(mint.after) || typeof mint.submitted !== 'boolean') throw new Error('The saved mint progress is invalid');
        const timedOut = Boolean(
          mint.submitted && !mint.hash && !mint.id && (!mint.submittedAt || Date.now() - mint.submittedAt > STALE_SUBMISSION_MS),
        );
        if (timedOut) {
          mint.submitted = false;
          delete mint.submittedAt;
          write(mint);
          return mint;
        }
        const currentSong = loadedSong ?? input;
        if (!mint.submitted && !mint.hash && !mint.id && !matches(currentSong, mint)) {
          localStorage.removeItem(key);
          return null;
        }
        return mint;
      },
      write,
      matches,
      prepare: async song => {
        assertCurrent();
        if (!account) throw new Error('Connect your wallet');
        const resolvedPricing = resolvePricing(song, pricing);
        const network = isRemix(song)
          ? (song.network || (song.source ? (await loadSong(song.source, userAddress)).network : undefined))
          : paymentNetwork;
        if (!network) throw new Error('The source song network is unavailable');
        if (isEvmNetwork(network)) {
          await requireEvmDeployment(factory(network).chain, isRemix(song) ? ['Factory', 'Remix', 'Royalties'] : ['Factory']);
          assertCurrent();
        }
        const after = (await total(network)).toString();
        assertCurrent();
        const cid = song.metadata_cid || await uploadSongMetadata(
          { ...song, ...resolvedPricing, creator: targetCreator(network, song), network },
          song.title,
        );
        assertCurrent();
        return { network, cid, after, submitted: false, pricing: resolvedPricing };
      },
      verify,
      find: async (song, mint) => {
        const count = await total(mint.network);
        for (let id = BigInt(mint.after) + 1n; id <= count; id++) {
          const data = await read(mint.network, id.toString());
          if (data.metadataUri === `ipfs://${mint.cid}`) {
            const found = { ...mint, id: id.toString(), submitted: true };
            await verify(song, found);
            return found;
          }
        }
        return null;
      },
      preflight: async (song, mint) => {
        assertCurrent();
        if (!account) throw new Error('Connect your wallet');
        if (paymentNetwork !== mint.network) throw new Error('Select the song network in your wallet');
        const creator = isEvmNetwork(mint.network) ? account.address : svmAddress;
        if (!creator || !ownsSong(song)) throw new Error('Select the wallet that created this song');
        sender = account;
        transaction = null;
        solana = !isEvmNetwork(mint.network) ? captureSolanaOperation() : null;
        originalSongId = await parent(song, mint.network);
        assertCurrent();
        const mintPricing = mint.pricing ?? resolvePricing(song, pricing);
        if (!isValidPricing(mintPricing, Boolean(originalSongId))) {
          throw new Error('Set valid pricing before publishing');
        }
        if (isEvmNetwork(mint.network)) {
          const contract = factory(mint.network);
          await requireEvmDeployment(contract.chain, originalSongId ? ['Factory', 'Remix', 'Royalties'] : ['Factory']);
          assertCurrent();
          if (!adminWallet && activeWallet && 'switchChain' in activeWallet && typeof activeWallet.switchChain === 'function') {
            await activeWallet.switchChain(contract.chain);
            assertCurrent();
          }
          transaction = originalSongId
            ? prepareContractCall({ contract: getRemixContract(thirdwebClient, contract.chain), method: 'remixSong', params: [originalSongId, { licenseAmount: 0n, licensePrice: 0n, streamPrice: usdcToWei(mintPricing.stream_price) }, `ipfs://${mint.cid}`] })
            : prepareContractCall({ contract, method: 'mintSong', params: [BigInt(mintPricing.licenses), usdcToWei(mintPricing.license_price), usdcToWei(mintPricing.stream_price), true, `ipfs://${mint.cid}`] });
          const prepared = await prepareEvmTransaction(
            { chain: contract.chain, account, adminWallet, assertCurrent },
            transaction,
          );
          transaction = prepared.transaction;
          sender = prepared.account;
          await simulateTransaction({ account: sender, transaction });
          assertCurrent();
          return;
        }
        if (!solana) throw new Error('Solana account is not ready');
        await requireSolanaDeployment({ network: mint.network as SolanaNetworkId, rpcUrl: solana.chain.rpcUrl }, originalSongId ? ['Factory', 'Remix', 'Royalties'] : ['Factory']);
        solana.assertCurrent();
        await solana.activate();
      },
      send: async (song, mint) => {
        try { assertCurrent(); }
        catch (error) { write({ ...mint, submitted: false }); throw error; }
        if (!account) throw new Error('Connect your wallet');
        if (isEvmNetwork(mint.network)) {
          if (!transaction || !sender) throw new Error('Mint preflight is missing');
          try {
            const result = await sendTransaction({ account: sender, transaction });
            return { ...mint, hash: result.transactionHash };
          } catch (error) {
            if (isDefiniteUnsentError(error)) write({ ...mint, submitted: false });
            throw error;
          }
        }
        if (!solana) throw new Error('Solana account is not ready');
        const mintPricing = mint.pricing ?? resolvePricing(song, pricing);
        if (!isValidPricing(mintPricing, Boolean(originalSongId))) {
          throw new Error('Set valid pricing before publishing');
        }
        const args = { network: mint.network as SolanaNetworkId, rpcUrl: solana.chain.rpcUrl, selectedSvmAddress: solana.walletAddress, evmSignerAddress: solana.signerAddress, signMessage: solana.signMessage, ...(solana.signTransaction ? { signTransaction: solana.signTransaction } : {}), assertCurrent: solana.assertCurrent, licenseAmount: originalSongId ? 0n : BigInt(mintPricing.licenses), licensePrice: originalSongId ? 0n : usdcToWei(mintPricing.license_price), streamPrice: usdcToWei(mintPricing.stream_price), metadataUri: `ipfs://${mint.cid}` };
        try {
          if (originalSongId) {
            const result = await relaySolanaRemixSong({ ...args, originalSongId });
            solana.assertCurrent();
            return { ...mint, id: result.remixSongId.toString(), hash: result.signature };
          }
          const result = await relaySolanaMintSong({ ...args, remixable: true });
          solana.assertCurrent();
          return { ...mint, id: result.songId.toString(), hash: result.signature };
        } catch (error) {
          if (isDefiniteUnsentError(error)) write({ ...mint, submitted: false });
          throw error;
        }
      },
      confirm: async (song, mint) => {
        if (!isEvmNetwork(mint.network)) { await verify(song, mint); return mint; }
        if (!mint.hash) throw new Error('The mint transaction is missing');
        const contract = factory(mint.network);
        const receipt = await waitForReceipt({ client: thirdwebClient, chain: contract.chain, transactionHash: mint.hash as `0x${string}` });
        if (receipt.status !== 'success') { write({ ...mint, hash: undefined, submitted: false }); throw new Error('The mint transaction reverted'); }
        const events = parseEventLogs({ abi: event, logs: receipt.logs.filter(log => log.address.toLowerCase() === contract.address.toLowerCase()), eventName: 'SongMinted' });
        const expectedCreator = targetCreator(mint.network, song);
        const matches = events.filter(log => sameAddress(log.args.creator, expectedCreator) && log.args.metadataUri === `ipfs://${mint.cid}`);
        if (matches.length !== 1) throw new Error('The mint receipt does not identify this song');
        return { ...mint, id: matches[0].args.songId.toString() };
      },
    });
    const job = navigator.locks.request(key, async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await runMint();
        } catch (error) {
          let pendingSubmission = false;
          try {
            const raw = localStorage.getItem(key);
            if (raw) {
              const saved = JSON.parse(raw) as Partial<Mint>;
              pendingSubmission = Boolean(saved.submitted && !saved.hash && !saved.id);
            }
          } catch { /* Ignore malformed cache; let error surface. */ }
          if (attempt >= 2 || pendingSubmission || !isTransientMintError(error)) throw error;
          await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
        }
      }
    }).finally(() => { jobs.delete(key); notify(); });
    jobs.set(key, job);
    notify();
    return job;
  };
  return { ensure, pending };
}
