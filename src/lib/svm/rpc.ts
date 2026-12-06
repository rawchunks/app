import {
  address,
  createSolanaRpc,
  devnet as solanaDevnet,
  getAddressEncoder,
  getProgramDerivedAddress,
  mainnet as solanaMainnet,
  type Address as SvmAddress,
} from '@solana/kit';
import type { NetworkId } from '@compose-market/sdk/chains';
import { isSolanaNetwork, isTestnet } from '../chain/registry';
import { ASSOCIATED_TOKEN_PROGRAM, SPL_TOKEN_2022_PROGRAM, SPL_TOKEN_PROGRAM } from './constants';

export function createRpc(network: NetworkId, rpcUrl: string) {
  if (!isSolanaNetwork(network)) {
    throw new Error(`Unsupported Solana network: ${network}`);
  }
  return isTestnet(network)
    ? createSolanaRpc(solanaDevnet(rpcUrl))
    : createSolanaRpc(solanaMainnet(rpcUrl));
}

export function decodeBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeU64(val: bigint | number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(val), true);
  return buf;
}

export function encodeU16(val: number): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, val, true);
  return buf;
}

export async function readAccountData(
  rpc: ReturnType<typeof createRpc>,
  account: SvmAddress,
  owner?: SvmAddress,
): Promise<Uint8Array | null> {
  const info = await rpc.getAccountInfo(account, { encoding: 'base64' }).send();
  if (!info.value) return null;
  if (owner && info.value.owner !== owner) throw new Error('Invalid account owner');
  const [base64Data] = info.value.data as [string, string];
  return decodeBase64(base64Data);
}

export async function readMintOwner(
  rpc: ReturnType<typeof createRpc>,
  mint: SvmAddress,
): Promise<SvmAddress> {
  const info = await rpc.getAccountInfo(mint, { encoding: 'base64' }).send();
  const owner = info.value?.owner;
  if (owner === SPL_TOKEN_2022_PROGRAM) return address(SPL_TOKEN_2022_PROGRAM);
  if (owner === SPL_TOKEN_PROGRAM) return address(SPL_TOKEN_PROGRAM);
  if (owner) throw new Error(`Unsupported token program for mint ${mint}: ${owner}`);
  throw new Error(`Token mint not found: ${mint}`);
}

export async function findAta(input: {
  owner: string | SvmAddress;
  mint: string | SvmAddress;
  tokenProgram?: string | SvmAddress;
}): Promise<SvmAddress> {
  const encoder = getAddressEncoder();
  const tokenProgram = address(input.tokenProgram ?? SPL_TOKEN_PROGRAM);
  const [ata] = await getProgramDerivedAddress({
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
    seeds: [
      encoder.encode(address(input.owner)),
      encoder.encode(tokenProgram),
      encoder.encode(address(input.mint)),
    ],
  });
  return ata;
}

export async function readTokenBalance(input: {
  owner: SvmAddress | string;
  mint: SvmAddress | string;
  rpc: ReturnType<typeof createRpc>;
}): Promise<bigint> {
  const tokenProgram = await readMintOwner(input.rpc, address(input.mint));
  const ata = await findAta({ owner: input.owner, mint: input.mint, tokenProgram });
  const info = await input.rpc.getAccountInfo(ata, { encoding: 'base64' }).send();
  if (!info.value) return 0n;
  const response = await input.rpc.getTokenAccountBalance(ata).send();
  return BigInt(response.value.amount);
}
