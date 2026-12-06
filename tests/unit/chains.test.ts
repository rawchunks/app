// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getChainByNetwork,
  getChains,
  getEvmChainObject,
  getNetworkRpcUrl,
  isMainnet,
  isTestnet,
  setChainRegistry,
} from '../../src/lib/chain/registry';
import {
  getModeNetworks,
  getNetworkMode,
  MAINNET_NETWORKS,
  TESTNET_NETWORKS,
} from '../../src/lib/chain/config';
import type { FacilitatorChain } from '@compose-market/sdk/chains';

const configModuleUrl = new URL('../../src/lib/chain/config.ts', import.meta.url).href;

function readModeInFreshEnv(mode: 'mainnet' | 'testnet') {
  const stdout = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { getNetworkMode, getModeNetworks } from ${JSON.stringify(configModuleUrl)}; console.log(JSON.stringify({ mode: getNetworkMode(), networks: getModeNetworks() }));`,
    ],
    { env: { ...process.env, NETWORK_MODE: mode, VITE_NETWORK_MODE: '' }, encoding: 'utf8' },
  );
  return JSON.parse(stdout) as { mode: string; networks: string[] };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('chain registry', () => {
  it('registers an EVM chain absent from the installed wallet presets', () => {
    const chain: FacilitatorChain = {
      network: 'eip155:42431',
      namespace: 'eip155',
      name: 'Tempo Moderato',
      rpcUrl: 'https://rpc.fixture.invalid',
      explorer: 'https://explorer.fixture.invalid',
      isTestnet: true,
      asset: 'OUSD',
      assetAddress: `0x${'1'.repeat(40)}`,
      decimals: 6,
      schemes: ['exact'],
    };
    setChainRegistry([chain]);
    expect(getEvmChainObject(chain.network as 'eip155:42431')).toMatchObject({
      id: 42431,
      name: chain.name,
      rpc: chain.rpcUrl,
      testnet: true,
    });
    expect(getNetworkRpcUrl(chain.network)).toBe(chain.rpcUrl);
  });

  it('uses the selected Solana registry entry without an EVM preset', () => {
    const chain: FacilitatorChain = {
      network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
      namespace: 'solana',
      name: 'Solana Devnet',
      rpcUrl: 'https://solana.fixture.invalid',
      explorer: 'https://explorer.fixture.invalid',
      explorerQuery: 'cluster=devnet',
      isTestnet: true,
      asset: 'USDC',
      assetAddress: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      decimals: 6,
      schemes: ['exact'],
    };
    setChainRegistry([chain]);
    expect(getChainByNetwork(chain.network)?.namespace).toBe('solana');
    expect(getChains()).toHaveLength(1);
    expect(getNetworkRpcUrl(chain.network)).toBe(chain.rpcUrl);
  });

  it('rejects empty registry and unavailable RPC instead of inventing a network', () => {
    expect(() => setChainRegistry([])).toThrow('no supported networks');
    expect(() => getNetworkRpcUrl('solana:unconfigured')).toThrow('RPC URL not configured');
  });

  it('aggregates CAIP-2 networkIds into isTestnet and isMainnet via SDK/facilitator and respects NETWORK_MODE', () => {
    expect(TESTNET_NETWORKS).toEqual([
      'eip155:84532',
      'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
      'eip155:42431',
    ]);
    expect(MAINNET_NETWORKS).toEqual(['eip155:8453']);
    expect(isTestnet('eip155:84532')).toBe(true);
    expect(isTestnet('solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1')).toBe(true);
    expect(isTestnet('eip155:42431')).toBe(true);
    expect(isTestnet('eip155:8453')).toBe(false);
    expect(isMainnet('eip155:8453')).toBe(true);
    expect(isMainnet('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp')).toBe(true);
    expect(isMainnet('eip155:84532')).toBe(false);

    const activeMode = getNetworkMode();
    expect(isMainnet()).toBe(activeMode === 'mainnet');
    expect(isTestnet()).toBe(activeMode === 'testnet');
    expect(getModeNetworks('mainnet')).toEqual(MAINNET_NETWORKS);
    expect(getModeNetworks('testnet')).toEqual(TESTNET_NETWORKS);

    expect(readModeInFreshEnv('mainnet')).toEqual({ mode: 'mainnet', networks: [...MAINNET_NETWORKS] });
    expect(readModeInFreshEnv('testnet')).toEqual({ mode: 'testnet', networks: [...TESTNET_NETWORKS] });
  });
});
