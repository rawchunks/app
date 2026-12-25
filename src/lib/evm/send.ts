import {
  getContract,
  prepareTransaction,
  sendAndConfirmTransaction,
  type Chain,
} from 'thirdweb';
import { resolveAddress } from 'thirdweb/extensions/ens';
import { transfer } from 'thirdweb/extensions/erc20';
import { isAddress, isValidENSName } from 'thirdweb/utils';
import { getWalletBalance, type Account } from 'thirdweb/wallets';
import { parseUnits } from 'viem';
import type { EvmNetworkId } from '@compose-market/sdk/chains';
import { thirdwebClient } from '../chain/client';
import { getExplorerTxUrl } from '../chain/registry';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface Balance {
  value: bigint;
  decimals: number;
  symbol: string;
  name: string;
}

export interface Transfer {
  network: EvmNetworkId;
  chain: Chain;
  account: Account;
  recipient: string;
  amount: string;
  decimals: number;
  symbol: string;
  tokenAddress?: `0x${string}`;
  assertCurrent: () => void;
}

export interface Receipt {
  hash: string;
  explorerUrl: string;
}

export function parseAmount(raw: string, decimals: number): bigint | null {
  const cleaned = raw.trim().split(',').join('');
  if (!cleaned) return null;
  let dots = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code === 46) {
      dots += 1;
      if (dots > 1) return null;
      continue;
    }
    if (code < 48 || code > 57) return null;
  }
  const dotIndex = cleaned.indexOf('.');
  if (dotIndex !== -1 && cleaned.length - dotIndex - 1 > decimals) {
    return null;
  }
  try {
    const parsed = parseUnits(cleaned, decimals);
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

export async function readBalance(input: {
  chain: Chain;
  owner: string;
  tokenAddress?: `0x${string}`;
}): Promise<Balance> {
  const result = await getWalletBalance({
    client: thirdwebClient,
    chain: input.chain,
    address: input.owner,
    ...(input.tokenAddress ? { tokenAddress: input.tokenAddress } : {}),
  });
  return {
    value: result.value,
    decimals: result.decimals,
    symbol: result.symbol,
    name: result.name,
  };
}

export async function send(input: Transfer): Promise<Receipt> {
  const { network, chain, account, amount, decimals, symbol, tokenAddress, assertCurrent } = input;
  assertCurrent();

  const trimmed = input.recipient.trim();
  if (!trimmed || (!isAddress(trimmed) && !isValidENSName(trimmed))) {
    throw new Error('Enter a valid 0x address or ENS name');
  }

  const amountWei = parseAmount(amount, decimals);
  if (amountWei === null) {
    throw new Error('Enter a valid positive amount');
  }

  let to: string = trimmed;
  if (!isAddress(trimmed)) {
    try {
      to = await resolveAddress({ client: thirdwebClient, name: trimmed });
    } catch {
      throw new Error('Could not resolve ENS name');
    }
    assertCurrent();
    if (!isAddress(to)) {
      throw new Error('Could not resolve ENS name');
    }
  }

  if (to.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Cannot send to the zero address');
  }
  if (to.toLowerCase() === account.address.toLowerCase()) {
    throw new Error('Recipient cannot be your own wallet');
  }

  const live = await readBalance({ chain, owner: account.address, tokenAddress });
  assertCurrent();
  if (live.value < amountWei) {
    throw new Error(`Insufficient ${symbol} balance`);
  }

  const transaction = tokenAddress
    ? transfer({
        contract: getContract({ client: thirdwebClient, chain, address: tokenAddress }),
        to,
        amountWei,
      })
    : prepareTransaction({
        client: thirdwebClient,
        chain,
        to,
        value: amountWei,
      });

  const receipt = await sendAndConfirmTransaction({ account, transaction });
  assertCurrent();
  if (receipt.status !== 'success') {
    throw new Error('Transfer transaction reverted');
  }

  return {
    hash: receipt.transactionHash,
    explorerUrl: getExplorerTxUrl(network, receipt.transactionHash),
  };
}
