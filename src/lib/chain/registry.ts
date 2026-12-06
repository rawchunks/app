import { defineChain } from 'thirdweb';
import type { Chain } from 'thirdweb';
import {
  isTestnet as sdkIsTestnet,
  type EvmNetworkId,
  type FacilitatorChain,
  type NetworkId,
  type SolanaNetworkId,
} from '@compose-market/sdk/chains';
import { getNetworkMode } from './config';

export type AppChain = FacilitatorChain & {
  chainId?: number;
  usdcAddress?: `0x${string}`;
  rpcUrl?: string;
  explorerQuery?: string;
};

export type NetworkFamily = 'base' | 'tempo' | 'solana' | 'other';

export const NETWORK_LOGOS: Record<string, string> = {
  'eip155:8453': '/networks/base.png',
  'eip155:84532': '/networks/baseSepolia.png',
  'eip155:42161': '/networks/arbitrum.png',
  'eip155:421614': '/networks/arbitrum.png',
  'eip155:42431': '/networks/tempoModerato.png',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': '/networks/solanaDevnet.jpeg',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': '/networks/solana.jpeg',
};

let resolvedChains: AppChain[] = [];
let resolvedChainObjects = new Map<number, Chain>();

export function isTestnet(network?: NetworkId | FacilitatorChain | string | null): boolean {
  if (!network) return getNetworkMode() === 'testnet';
  if (typeof network === 'object') return sdkIsTestnet(network);
  const registered = resolvedChains.find((c) => c.network === network);
  if (registered) return registered.isTestnet;
  return sdkIsTestnet(network);
}

export function isMainnet(network?: NetworkId | FacilitatorChain | string | null): boolean {
  if (!network) return getNetworkMode() === 'mainnet';
  return !isTestnet(network);
}

export function isEvmNetwork(
  network: NetworkId | string | null | undefined,
): network is EvmNetworkId {
  return typeof network === 'string' && network.startsWith('eip155:');
}

export function isSolanaNetwork(
  network: NetworkId | string | null | undefined,
): network is SolanaNetworkId {
  return typeof network === 'string' && network.startsWith('solana:');
}

export function evmChainId(network: EvmNetworkId): number {
  const value = Number.parseInt(network.slice('eip155:'.length), 10);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`Invalid EVM network: ${network}`);
  return value;
}

export function networkLogo(network: string | undefined | null): string | undefined {
  if (!network) return undefined;
  return NETWORK_LOGOS[network];
}

export function classifyNetwork(
  network?: string | null,
  chain?: FacilitatorChain,
): { family: NetworkFamily; label: string } {
  if (!network) return { family: 'other', label: 'Unassigned' };
  const resolved = chain ?? getChainByNetwork(network);
  if (resolved) {
    const nameLower = resolved.name.toLowerCase();
    const family: NetworkFamily =
      resolved.namespace === 'solana'
        ? 'solana'
        : nameLower.startsWith('base')
          ? 'base'
          : nameLower.startsWith('tempo')
            ? 'tempo'
            : 'other';
    return { family, label: resolved.name };
  }
  const lower = network.toLowerCase();
  if (isSolanaNetwork(lower)) {
    return {
      family: 'solana',
      label: isTestnet(network) ? 'Solana Devnet' : 'Solana',
    };
  }
  if (lower === 'eip155:84532') return { family: 'base', label: 'Base Sepolia' };
  if (lower === 'eip155:8453') return { family: 'base', label: 'Base' };
  if (lower === 'eip155:42431') return { family: 'tempo', label: 'Tempo Moderato' };
  return { family: 'other', label: network };
}

export function getNetworkLogo(networkOrFamily?: string | null): string | null {
  if (!networkOrFamily) return null;
  const direct = networkLogo(networkOrFamily);
  if (direct) return direct;
  const lower = networkOrFamily.trim().toLowerCase();
  const active = getChains();
  const matched = active.find(
    (c) => c.network.toLowerCase() === lower || classifyNetwork(c.network, c).family === lower,
  );
  if (matched) {
    const logo = networkLogo(matched.network);
    if (logo) return logo;
  }
  if (lower === 'base') return '/networks/base.png';
  if (lower === 'tempo') return '/networks/tempoModerato.png';
  if (lower === 'solana') return '/networks/solana.jpeg';
  if (isSolanaNetwork(lower)) {
    return isTestnet(networkOrFamily) ? '/networks/solanaDevnet.jpeg' : '/networks/solana.jpeg';
  }
  return null;
}

function normalizeChain(chain: FacilitatorChain): AppChain {
  const chainId = isEvmNetwork(chain.network) ? evmChainId(chain.network) : undefined;
  return {
    ...chain,
    ...(chainId ? { chainId } : {}),
    usdcAddress: chain.assetAddress as `0x${string}`,
  };
}

export function setChainRegistry(chains: FacilitatorChain[]): void {
  if (!Array.isArray(chains) || chains.length === 0) {
    throw new Error('The facilitator returned no supported networks');
  }
  const nextChains = chains.map(normalizeChain);
  const nextObjects = new Map<number, Chain>();
  for (const c of nextChains) {
    if (c.chainId == null) continue;
    const isEvm = c.namespace === 'eip155' || (c.network ?? '').startsWith('eip155:');
    if (!isEvm) continue;
    if (!c.rpcUrl) throw new Error(`RPC URL is unavailable for ${c.network}`);
    nextObjects.set(
      c.chainId,
      defineChain({
        id: c.chainId,
        rpc: c.rpcUrl,
        name: c.name,
        ...(c.isTestnet ? { testnet: true as const } : {}),
        blockExplorers: [{ name: 'Explorer', url: c.explorer }],
      }),
    );
  }
  resolvedChains = nextChains;
  resolvedChainObjects = nextObjects;
}

export function getChains(): AppChain[] {
  return resolvedChains;
}

export function getEvmChains(): AppChain[] {
  return resolvedChains.filter(
    (c) => c.namespace === 'eip155' || (c.network ?? '').startsWith('eip155:'),
  );
}

export function getChainByNetwork(network: NetworkId | string): AppChain | undefined {
  return resolvedChains.find((c) => c.network === network);
}

export function getNetworkRpcUrl(network: NetworkId | string): string {
  const chain = getChainByNetwork(network);
  if (chain?.rpcUrl) return chain.rpcUrl;
  throw new Error(`RPC URL not configured for network: ${network}`);
}

export function getUsdcAddress(chainId: number): `0x${string}` | undefined {
  const chain = resolvedChains.find((c) => c.chainId === chainId);
  return chain?.usdcAddress ?? (chain?.assetAddress as `0x${string}` | undefined);
}

export function getChainConfig(chainId: number): AppChain | undefined {
  return resolvedChains.find((c) => c.chainId === chainId);
}

export function getChainObject(chainId: number): Chain | undefined {
  return resolvedChainObjects.get(chainId);
}

export function getEvmChainObject(network: EvmNetworkId): Chain | undefined {
  return getChainObject(evmChainId(network));
}

export type ExplorerItemType = 'tx' | 'address' | 'block' | 'token';

export function getExplorerUrl(
  network: NetworkId | string,
  type: ExplorerItemType,
  value: string,
): string {
  const chain = getChainByNetwork(network);
  if (!chain?.explorer) return '#';
  const baseUrl = chain.explorer.replace(/\/$/, '');
  const query = chain.explorerQuery;
  return `${baseUrl}/${type}/${value}${query ? `?${query}` : ''}`;
}

export function getExplorerTxUrl(network: NetworkId | string, txHash: string): string {
  return getExplorerUrl(network, 'tx', txHash);
}
