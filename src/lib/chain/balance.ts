import { getContract } from 'thirdweb';
import { balanceOf } from 'thirdweb/extensions/erc20';
import type { NetworkId } from '@compose-market/sdk/chains';
import { thirdwebClient } from './client';
import {
  evmChainId,
  getChainObject,
  isEvmNetwork,
  isSolanaNetwork,
} from './registry';

export interface BalanceQuery {
  network: NetworkId;
  owner: string;
  assetAddress: string;
  rpcUrl?: string;
}

/**
 * Unified EVM (ERC-20) and SVM (SPL) USDC balance read returning atomic units (6 decimals).
 */
export async function readUsdc(input: BalanceQuery): Promise<bigint> {
  if (isEvmNetwork(input.network)) {
    const chain = getChainObject(evmChainId(input.network));
    if (!chain) throw new Error(`Chain config unavailable for ${input.network}`);
    const contract = getContract({
      client: thirdwebClient,
      chain,
      address: input.assetAddress as `0x${string}`,
    });
    return balanceOf({ contract, address: input.owner });
  }
  if (isSolanaNetwork(input.network)) {
    if (!input.rpcUrl) throw new Error(`RPC URL unavailable for ${input.network}`);
    const { createSolanaRpcFromNetwork, readSvmTokenBalance } = await import('../svm/swig');
    const rpc = createSolanaRpcFromNetwork(input.network, input.rpcUrl);
    return readSvmTokenBalance({
      owner: input.owner as Parameters<typeof readSvmTokenBalance>[0]['owner'],
      mint: input.assetAddress as Parameters<typeof readSvmTokenBalance>[0]['mint'],
      rpc,
    });
  }
  throw new Error(`Unsupported network: ${input.network}`);
}

export async function waitUsdc(
  input: BalanceQuery & {
    minAmount: bigint;
    timeoutMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
  },
): Promise<bigint> {
  const { minAmount, timeoutMs = 45_000, intervalMs = 2_000, signal } = input;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (signal?.aborted) throw new Error('Balance check aborted');
    const balance = await readUsdc(input);
    if (balance >= minAmount) return balance;
    if (Date.now() >= deadline) return balance;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, intervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Balance check aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
