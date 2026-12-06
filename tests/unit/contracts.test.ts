// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { toFunctionSelector } from 'viem';

const captured = vi.hoisted(() => new Map<string, readonly any[]>());

vi.mock('thirdweb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('thirdweb')>();
  return {
    ...actual,
    getContract: (options: any) => {
      if (options?.abi) captured.set(String(options.address).toLowerCase(), options.abi);
      return actual.getContract(options);
    },
    readContract: vi.fn().mockRejectedValue(new Error('abi-capture-stop')),
  };
});

import { getContractAddress } from '../../src/lib/chain/config';
import { buyLicense, getFactoryContract, getRemixContract } from '../../src/lib/evm/contracts';

const dummyClient = {} as any;
const dummyChain = { id: 84532, rpc: 'https://rpc.invalid' } as any;

async function collectBindings() {
  const factoryAbi = getFactoryContract(dummyClient, dummyChain).abi!;
  const remixAbi = getRemixContract(dummyClient, dummyChain).abi!;
  await buyLicense({
    client: dummyClient,
    chain: dummyChain,
    account: { address: `0x${'1'.repeat(40)}` } as any,
    songId: 1n,
    price: 0n,
  }).catch(() => {});
  const royaltiesAbi = captured.get(getContractAddress('Royalties').toLowerCase())!;
  return [
    ['Factory', 'factory', factoryAbi],
    ['Remix', 'remix', remixAbi],
    ['Royalties', 'royalties', royaltiesAbi],
  ] as const;
}

describe('contract bindings', () => {
  it('Factory, Remix, and Royalties calls match the compiled contracts', async () => {
    const entries = await collectBindings();
    for (const [name, file, bindings] of entries) {
      expect(bindings, name).toBeDefined();
      expect(bindings.length, name).toBeGreaterThan(0);
      const artifact = JSON.parse(
        readFileSync(
          new URL(`../../../blockchain/contracts/out/${file}.sol/${name}.json`, import.meta.url),
          'utf8',
        ),
      );
      for (const binding of bindings) {
        const method = artifact.abi.find(
          (entry: any) => entry.type === 'function' && entry.name === binding.name,
        );
        expect(method, `${name}.${binding.name}`).toBeDefined();
        expect(toFunctionSelector(binding), `${name}.${binding.name}`).toBe(toFunctionSelector(method));
        expect(binding.stateMutability, `${name}.${binding.name}`).toBe(method.stateMutability);
        expect(
          binding.outputs.map((output: any) => output.type),
          `${name}.${binding.name}`,
        ).toEqual(method.outputs.map((output: any) => output.type));
      }
    }
  });
});
