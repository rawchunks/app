import type { NetworkId } from '@compose-market/sdk/chains';

export type ContractName = 'Factory' | 'Remix' | 'Royalties';
export type NetworkMode = 'testnet' | 'mainnet';

function readEnv(): Record<string, string | undefined> {
  return (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};
}

export function getNetworkMode(): NetworkMode {
  const metaEnv = readEnv();
  const procEnv = typeof process !== 'undefined' ? process.env : undefined;
  const raw = String(
    metaEnv.NETWORK_MODE ??
      metaEnv.VITE_NETWORK_MODE ??
      procEnv?.NETWORK_MODE ??
      procEnv?.VITE_NETWORK_MODE ??
      'testnet',
  )
    .trim()
    .toLowerCase();
  return raw === 'mainnet' ? 'mainnet' : 'testnet';
}

export const NETWORK_MODE: NetworkMode = getNetworkMode();

export const TESTNET_NETWORKS: readonly NetworkId[] = [
  'eip155:84532',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  'eip155:42431',
];

export const MAINNET_NETWORKS: readonly NetworkId[] = [
  'eip155:8453',
];

export function getModeNetworks(mode: NetworkMode = getNetworkMode()): readonly NetworkId[] {
  return mode === 'mainnet' ? MAINNET_NETWORKS : TESTNET_NETWORKS;
}

const initialEnv = readEnv();

export const CONTRACT_ADDRESSES: Record<ContractName, `0x${string}` | undefined> = {
  Factory: initialEnv.VITE_FACTORY_ADDRESS as `0x${string}` | undefined,
  Remix: initialEnv.VITE_REMIX_ADDRESS as `0x${string}` | undefined,
  Royalties: initialEnv.VITE_ROYALTIES_ADDRESS as `0x${string}` | undefined,
};

export function isDeployed(name: ContractName): boolean {
  return Boolean(CONTRACT_ADDRESSES[name]);
}

export function getContractAddress(name: ContractName): `0x${string}` {
  const address = CONTRACT_ADDRESSES[name];
  if (!address) throw new Error(`${name} address is not configured`);
  return address;
}

export function getSolanaProgramId(
  name: ContractName,
  mainnet = getNetworkMode() === 'mainnet',
): string {
  const env = readEnv();
  const id =
    name === 'Factory'
      ? mainnet
        ? env.VITE_FACTORY_PROGRAM_ID
        : env.VITE_DEVNET_FACTORY_PROGRAM_ID
      : name === 'Remix'
        ? mainnet
          ? env.VITE_REMIX_PROGRAM_ID
          : env.VITE_DEVNET_REMIX_PROGRAM_ID
        : mainnet
          ? env.VITE_ROYALTIES_PROGRAM_ID
          : env.VITE_DEVNET_ROYALTIES_PROGRAM_ID;
  if (!id) throw new Error(`Solana ${name} program ID is not configured`);
  return id;
}
