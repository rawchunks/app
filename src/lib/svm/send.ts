import {
  AccountRole,
  address,
  isAddress,
  type Address as SvmAddress,
  type Instruction,
} from '@solana/kit';
import { formatUnits } from 'viem';
import type { FacilitatorChain, SolanaNetworkId } from '@compose-market/sdk/chains';
import { compose } from '../api/compose';
import { getExplorerTxUrl } from '../chain/registry';
import { parseAmount, type Balance, type Receipt } from '../evm/send';
import { deriveSwigConfigAddress } from './account';
import {
  ASSOCIATED_TOKEN_PROGRAM,
  SPL_TOKEN_2022_PROGRAM,
  SPL_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
} from './constants';
import { decodeBase64, findAta } from './rpc';
import { buildSwigInstructionTransaction, createSolanaRpcFromNetwork } from './swig';

export type { Balance, Receipt };

const SPL_TOKEN_ACCOUNT_SIZE = 165n;
const SYSTEM_TRANSFER_DISCRIMINATOR = 2;
const ATA_CREATE_IDEMPOTENT_DISCRIMINATOR = 1;
const SPL_TRANSFER_CHECKED_DISCRIMINATOR = 12;

export interface Operation {
  chain: FacilitatorChain;
  walletAddress: string;
  signerAddress: string;
  assertCurrent: () => void;
  activate: () => Promise<void>;
  signMessage: (message: Uint8Array) => Promise<string>;
}

export interface Transfer {
  operation: Operation;
  recipient: string;
  amount: string;
  decimals: number;
  symbol: string;
  mint?: string;
}

interface MintInfo {
  tokenProgram: SvmAddress;
  decimals: number;
}

function encodeSystemTransfer(lamports: bigint): Uint8Array {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, SYSTEM_TRANSFER_DISCRIMINATOR, true);
  view.setBigUint64(4, lamports, true);
  return data;
}

function encodeTransferChecked(amount: bigint, decimals: number): Uint8Array {
  const data = new Uint8Array(10);
  data[0] = SPL_TRANSFER_CHECKED_DISCRIMINATOR;
  new DataView(data.buffer).setBigUint64(1, amount, true);
  data[9] = decimals;
  return data;
}

async function readMint(
  rpc: ReturnType<typeof createSolanaRpcFromNetwork>,
  mint: SvmAddress,
): Promise<MintInfo> {
  const info = await rpc.getAccountInfo(mint, { encoding: 'base64' }).send();
  if (!info.value) {
    throw new Error('Token mint not found on this network');
  }
  const owner = info.value.owner;
  if (owner !== SPL_TOKEN_PROGRAM && owner !== SPL_TOKEN_2022_PROGRAM) {
    throw new Error('Unsupported Solana token program');
  }
  const [encoded] = info.value.data as [string, string];
  const bytes = decodeBase64(encoded);
  if (bytes.length < 82 || bytes[45] !== 1) {
    throw new Error('Invalid Solana token mint');
  }
  return {
    tokenProgram: address(owner),
    decimals: bytes[44],
  };
}

export async function readBalance(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  owner: string;
  mint?: string;
  symbol?: string;
}): Promise<Balance> {
  const rpc = createSolanaRpcFromNetwork(input.network, input.rpcUrl);
  const owner = address(input.owner);

  if (!input.mint) {
    const response = await rpc.getBalance(owner).send();
    return {
      value: response.value,
      decimals: 9,
      symbol: 'SOL',
      name: 'Solana',
    };
  }

  const cleanMint = input.mint.trim();
  if (!isAddress(cleanMint)) {
    throw new Error('Invalid Solana token mint address');
  }

  const mintAddr = address(cleanMint);
  const { tokenProgram, decimals } = await readMint(rpc, mintAddr);
  const ata = await findAta({ owner, mint: mintAddr, tokenProgram });
  const ataInfo = await rpc.getAccountInfo(ata, { encoding: 'base64' }).send();
  const value = ataInfo.value
    ? BigInt((await rpc.getTokenAccountBalance(ata).send()).value.amount)
    : 0n;
  const label = input.symbol ?? `${cleanMint.slice(0, 4)}…${cleanMint.slice(-4)}`;

  return {
    value,
    decimals,
    symbol: label,
    name: label,
  };
}

const sendDependencies = {
  rpc: createSolanaRpcFromNetwork,
  deriveConfig: deriveSwigConfigAddress,
  feePayer: () => compose.svm.feePayer(),
  buildSwigTx: buildSwigInstructionTransaction,
  relay: (input: Parameters<typeof compose.svm.relay>[0]) => compose.svm.relay(input),
};

export function createSend(deps = sendDependencies) {
  return async function send(input: Transfer): Promise<Receipt> {
    const { operation, amount, decimals, symbol, mint } = input;
    operation.assertCurrent();

    const network = operation.chain.network as SolanaNetworkId;
    const rpcUrl = operation.chain.rpcUrl;
    if (!rpcUrl) {
      throw new Error(`RPC URL unavailable for ${network}`);
    }
    if (!operation.signerAddress) {
      throw new Error('Embedded wallet signer is not ready');
    }

    const trimmedRecipient = input.recipient.trim();
    if (!trimmedRecipient || !isAddress(trimmedRecipient)) {
      throw new Error('Enter a valid Solana address');
    }
    if (trimmedRecipient === operation.walletAddress) {
      throw new Error('Recipient cannot be your own wallet');
    }

    const amountAtomics = parseAmount(amount, decimals);
    if (amountAtomics === null) {
      throw new Error('Enter a valid positive amount');
    }

    await operation.activate();
    operation.assertCurrent();

    const rpc = deps.rpc(network, rpcUrl);
    const walletAddr = address(operation.walletAddress);
    const recipientAddr = address(trimmedRecipient);
    const instructions: Instruction[] = [];

    if (!mint) {
      const [balanceRes, rentMin, recipientInfo] = await Promise.all([
        rpc.getBalance(walletAddr).send(),
        rpc.getMinimumBalanceForRentExemption(0n).send(),
        rpc.getAccountInfo(recipientAddr, { encoding: 'base64' }).send(),
      ]);
      operation.assertCurrent();

      if (balanceRes.value < amountAtomics) {
        throw new Error('Insufficient SOL balance');
      }
      const remaining = balanceRes.value - amountAtomics;
      if (remaining > 0n && remaining < rentMin) {
        throw new Error(`Leave at least ${formatUnits(rentMin, 9)} SOL for rent or send MAX`);
      }
      if (!recipientInfo.value && amountAtomics < rentMin) {
        throw new Error(`New Solana accounts require at least ${formatUnits(rentMin, 9)} SOL`);
      }

      instructions.push({
        programAddress: address(SYSTEM_PROGRAM),
        accounts: [
          { address: walletAddr, role: AccountRole.WRITABLE_SIGNER },
          { address: recipientAddr, role: AccountRole.WRITABLE },
        ],
        data: encodeSystemTransfer(amountAtomics),
      });
    } else {
      const cleanMint = mint.trim();
      if (!isAddress(cleanMint)) {
        throw new Error('Invalid Solana token mint address');
      }
      const mintAddr = address(cleanMint);
      const mintInfo = await readMint(rpc, mintAddr);
      operation.assertCurrent();
      if (mintInfo.decimals !== decimals) {
        throw new Error('Token decimals changed; refresh balance and retry');
      }

      const [sourceAta, destinationAta] = await Promise.all([
        findAta({ owner: walletAddr, mint: mintAddr, tokenProgram: mintInfo.tokenProgram }),
        findAta({ owner: recipientAddr, mint: mintAddr, tokenProgram: mintInfo.tokenProgram }),
      ]);
      const [sourceInfo, destInfo] = await Promise.all([
        rpc.getAccountInfo(sourceAta, { encoding: 'base64' }).send(),
        rpc.getAccountInfo(destinationAta, { encoding: 'base64' }).send(),
      ]);
      operation.assertCurrent();

      if (!sourceInfo.value) {
        throw new Error(`Insufficient ${symbol} balance`);
      }
      const tokenBalance = BigInt((await rpc.getTokenAccountBalance(sourceAta).send()).value.amount);
      operation.assertCurrent();
      if (tokenBalance < amountAtomics) {
        throw new Error(`Insufficient ${symbol} balance`);
      }

      if (!destInfo.value) {
        const [solBalanceRes, ataRent, walletRentMin] = await Promise.all([
          rpc.getBalance(walletAddr).send(),
          rpc.getMinimumBalanceForRentExemption(SPL_TOKEN_ACCOUNT_SIZE).send(),
          rpc.getMinimumBalanceForRentExemption(0n).send(),
        ]);
        operation.assertCurrent();
        const remaining = solBalanceRes.value - ataRent;
        if (solBalanceRes.value < ataRent || (remaining > 0n && remaining < walletRentMin)) {
          const required = solBalanceRes.value < ataRent ? ataRent : ataRent + walletRentMin;
          throw new Error(
            `Recipient has no ${symbol} token account yet; at least ${formatUnits(required, 9)} SOL is required to create it`,
          );
        }
        instructions.push({
          programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
          accounts: [
            { address: walletAddr, role: AccountRole.WRITABLE_SIGNER },
            { address: destinationAta, role: AccountRole.WRITABLE },
            { address: recipientAddr, role: AccountRole.READONLY },
            { address: mintAddr, role: AccountRole.READONLY },
            { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
            { address: mintInfo.tokenProgram, role: AccountRole.READONLY },
          ],
          data: new Uint8Array([ATA_CREATE_IDEMPOTENT_DISCRIMINATOR]),
        });
      }

      instructions.push({
        programAddress: mintInfo.tokenProgram,
        accounts: [
          { address: sourceAta, role: AccountRole.WRITABLE },
          { address: mintAddr, role: AccountRole.READONLY },
          { address: destinationAta, role: AccountRole.WRITABLE },
          { address: walletAddr, role: AccountRole.READONLY_SIGNER },
        ],
        data: encodeTransferChecked(amountAtomics, mintInfo.decimals),
      });
    }

    const [{ feePayer }, swigConfigAddress] = await Promise.all([
      deps.feePayer(),
      deps.deriveConfig(operation.signerAddress),
    ]);
    operation.assertCurrent();

    const unsignedTransaction = await deps.buildSwigTx({
      swigConfigAddress,
      expectedWalletAddress: operation.walletAddress,
      evmSignerAddress: operation.signerAddress,
      feePayer: address(feePayer),
      network,
      rpcUrl,
      instructions,
      signMessage: async (message) => {
        operation.assertCurrent();
        const signature = await operation.signMessage(message);
        operation.assertCurrent();
        return signature;
      },
    });
    operation.assertCurrent();

    const relayed = await deps.relay({ unsignedTransaction, network });
    operation.assertCurrent();
    if (!relayed.confirmed) {
      throw new Error('Transfer is awaiting confirmation');
    }

    return {
      hash: relayed.signature,
      explorerUrl: getExplorerTxUrl(network, relayed.signature),
    };
  };
}

export const send = createSend();
