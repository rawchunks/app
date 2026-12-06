import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address as SvmAddress,
  type Instruction,
} from '@solana/kit';
import type { SolanaNetworkId } from '@compose-market/sdk/chains';
import { compose } from '../api/compose';
import { getSolanaProgramId, type ContractName } from '../chain/config';
import { isMainnet } from '../chain/registry';
import { deriveSwigConfigAddress } from './account';
import { ASSOCIATED_TOKEN_PROGRAM, SPL_TOKEN_PROGRAM, SYSTEM_PROGRAM } from './constants';
import { createRpc, encodeU16, encodeU64, findAta, readAccountData } from './rpc';
import {
  buildDirectSvmInstructionTransaction,
  buildSwigInstructionTransaction,
  createSolanaRpcFromNetwork,
} from './swig';

export interface SolanaSong {
  songId: bigint;
  licenseAmount: bigint;
  licensePrice: bigint;
  streamPrice: bigint;
  creator: SvmAddress;
  remixable: boolean;
  isRemix: boolean;
  parentSongId: bigint;
  metadataUri: string;
}

export interface SolanaFactoryConfig {
  admin: SvmAddress;
  nextSongId: bigint;
  totalSongs: bigint;
}

export interface SolanaLicenseRecord {
  hasLicense: boolean;
  songId: bigint;
  user: SvmAddress;
}

export interface SolanaRoyaltiesConfig {
  admin: SvmAddress;
  treasury: SvmAddress;
  usdcMint: SvmAddress;
}

export interface SolanaRemixConfig {
  admin: SvmAddress;
  factoryProgram: SvmAddress;
  royaltiesProgram: SvmAddress;
}

interface Deployment {
  factoryProgramId: SvmAddress;
  royaltiesProgramId: SvmAddress;
  remixProgramId: SvmAddress;
}

function getDeployment(): Deployment {
  const mainnet = isMainnet();
  return {
    factoryProgramId: address(getSolanaProgramId('Factory', mainnet)),
    royaltiesProgramId: address(getSolanaProgramId('Royalties', mainnet)),
    remixProgramId: address(getSolanaProgramId('Remix', mainnet)),
  };
}

export async function requireSolanaDeployment(
  input: { network: SolanaNetworkId; rpcUrl: string },
  names: ContractName[],
): Promise<void> {
  const deployment = getDeployment();
  const ids: Record<ContractName, SvmAddress> = {
    Factory: deployment.factoryProgramId,
    Remix: deployment.remixProgramId,
    Royalties: deployment.royaltiesProgramId,
  };
  const rpc = createSolanaRpcFromNetwork(input.network, input.rpcUrl);
  await Promise.all(
    names.map(async (name) => {
      const info = await rpc.getAccountInfo(ids[name], { encoding: 'base64' }).send();
      if (!info.value?.executable) {
        throw new Error(`${name} program is not deployed on ${input.network}`);
      }
    }),
  );
}

const pdas = {
  async factoryConfig(programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().factoryProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('factory')],
    });
    return pda;
  },

  async song(songId: bigint | number, programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().factoryProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('song'), encodeU64(songId)],
    });
    return pda;
  },

  async authorizedConsumer(consumer: SvmAddress | string, programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().factoryProgramId);
    const encoder = getAddressEncoder();
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('consumer'), encoder.encode(address(consumer))],
    });
    return pda;
  },

  async license(
    songId: bigint | number,
    user: SvmAddress | string,
    programId?: SvmAddress | string,
  ): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().factoryProgramId);
    const encoder = getAddressEncoder();
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('license'), encodeU64(songId), encoder.encode(address(user))],
    });
    return pda;
  },

  async royaltiesConfig(programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().royaltiesProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('royalties')],
    });
    return pda;
  },

  async remixConfig(programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().remixProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('remix')],
    });
    return pda;
  },

  async remixAuthority(programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().remixProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('remix_authority')],
    });
    return pda;
  },

  async songRemixCount(originalSongId: bigint | number, programId?: SvmAddress | string): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().remixProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('remix_count'), encodeU64(originalSongId)],
    });
    return pda;
  },

  async remixRecord(
    originalSongId: bigint | number,
    remixIndex: bigint | number,
    programId?: SvmAddress | string,
  ): Promise<SvmAddress> {
    const pid = address(programId ?? getDeployment().remixProgramId);
    const [pda] = await getProgramDerivedAddress({
      programAddress: pid,
      seeds: [new TextEncoder().encode('remix'), encodeU64(originalSongId), encodeU64(remixIndex)],
    });
    return pda;
  },
};

function decodeFactoryConfigAccount(data: Uint8Array): SolanaFactoryConfig {
  if (data.length < 56 || data[0] !== 1) {
    throw new Error('Invalid FactoryConfig account data');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const admin = getAddressDecoder().decode(data.subarray(8, 40));
  const nextSongId = view.getBigUint64(40, true);
  const totalSongs = view.getBigUint64(48, true);
  return { admin, nextSongId, totalSongs };
}

export function decodeSongAccount(data: Uint8Array): SolanaSong {
  if (data.length !== 280 || data[0] !== 2) {
    throw new Error('Invalid SongAccount data');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const remixable = data[2] !== 0;
  const isRemix = data[3] !== 0;
  const uriLen = view.getUint16(4, true);
  if (uriLen === 0 || uriLen > 200 || data[2] > 1 || data[3] > 1) {
    throw new Error('Invalid SongAccount data');
  }
  const songId = view.getBigUint64(8, true);
  const parentSongId = view.getBigUint64(16, true);
  const licenseAmount = view.getBigUint64(24, true);
  const licensePrice = view.getBigUint64(32, true);
  const streamPrice = view.getBigUint64(40, true);
  const creator = getAddressDecoder().decode(data.subarray(48, 80));
  const metadataUri = new TextDecoder().decode(data.subarray(80, 80 + uriLen));

  return {
    songId,
    licenseAmount,
    licensePrice,
    streamPrice,
    creator,
    remixable,
    isRemix,
    parentSongId,
    metadataUri,
  };
}

export function decodeLicenseRecordAccount(data: Uint8Array): SolanaLicenseRecord {
  if (data.length !== 48 || data[0] !== 4) {
    throw new Error('Invalid LicenseRecord account data');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const songId = view.getBigUint64(8, true);
  const user = getAddressDecoder().decode(data.subarray(16, 48));
  return { hasLicense: true, songId, user };
}

function decodeRoyaltiesConfigAccount(data: Uint8Array): SolanaRoyaltiesConfig {
  if (data.length < 104 || data[0] !== 1) {
    throw new Error('Invalid RoyaltiesConfig account data');
  }
  const admin = getAddressDecoder().decode(data.subarray(8, 40));
  const treasury = getAddressDecoder().decode(data.subarray(40, 72));
  const usdcMint = getAddressDecoder().decode(data.subarray(72, 104));
  return { admin, treasury, usdcMint };
}

export function decodeRemixConfigAccount(data: Uint8Array): SolanaRemixConfig {
  if (data.length !== 112 || data[0] !== 1) {
    throw new Error('Invalid RemixConfig account data');
  }
  const admin = getAddressDecoder().decode(data.subarray(16, 48));
  const factoryProgram = getAddressDecoder().decode(data.subarray(48, 80));
  const royaltiesProgram = getAddressDecoder().decode(data.subarray(80, 112));
  return { admin, factoryProgram, royaltiesProgram };
}

export async function fetchSolanaFactoryConfig(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  factoryProgramId?: SvmAddress | string;
}): Promise<SolanaFactoryConfig> {
  const rpc = createRpc(input.network, input.rpcUrl);
  const pda = await pdas.factoryConfig(input.factoryProgramId);
  const data = await readAccountData(rpc, pda, address(input.factoryProgramId ?? getDeployment().factoryProgramId));
  if (!data) throw new Error(`Solana factory config not found at: ${pda}`);
  return decodeFactoryConfigAccount(data);
}

export async function fetchSolanaSong(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  songId: bigint | number;
  factoryProgramId?: SvmAddress | string;
}): Promise<SolanaSong> {
  const rpc = createRpc(input.network, input.rpcUrl);
  const pda = await pdas.song(input.songId, input.factoryProgramId);
  const data = await readAccountData(rpc, pda, address(input.factoryProgramId ?? getDeployment().factoryProgramId));
  if (!data) throw new Error(`Song ${input.songId} not found on Solana: ${pda}`);
  const song = decodeSongAccount(data);
  if (song.songId !== BigInt(input.songId)) throw new Error('Song account ID mismatch');
  return song;
}

export async function fetchSolanaHasLicense(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  songId: bigint | number;
  user: SvmAddress | string;
  factoryProgramId?: SvmAddress | string;
}): Promise<boolean> {
  const rpc = createRpc(input.network, input.rpcUrl);
  const pda = await pdas.license(input.songId, input.user, input.factoryProgramId);
  const data = await readAccountData(rpc, pda, address(input.factoryProgramId ?? getDeployment().factoryProgramId));
  if (!data) return false;
  const license = decodeLicenseRecordAccount(data);
  if (license.songId !== BigInt(input.songId) || license.user !== input.user) {
    throw new Error('License account mismatch');
  }
  return license.hasLicense;
}

async function fetchSolanaRoyaltiesConfig(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
}): Promise<SolanaRoyaltiesConfig> {
  const deployment = getDeployment();
  const rpc = createRpc(input.network, input.rpcUrl);
  const pda = await pdas.royaltiesConfig(deployment.royaltiesProgramId);
  const data = await readAccountData(rpc, pda, deployment.royaltiesProgramId);
  if (!data) throw new Error('Royalties configuration is unavailable');
  return decodeRoyaltiesConfigAccount(data);
}

export function buildSolanaBuyLicenseInstruction(input: {
  buyer: SvmAddress | string;
  authority: SvmAddress | string;
  config: SvmAddress | string;
  factoryProgram: SvmAddress | string;
  royaltiesProgram: SvmAddress | string;
  factoryConfig: SvmAddress | string;
  song: SvmAddress | string;
  license: SvmAddress | string;
  consumer: SvmAddress | string;
  payerToken: SvmAddress | string;
  creatorToken: SvmAddress | string;
  treasuryToken: SvmAddress | string;
  royaltiesConfig: SvmAddress | string;
  songId: bigint;
  programId?: SvmAddress | string;
}): Instruction {
  const data = new Uint8Array(9);
  data[0] = 4;
  data.set(encodeU64(input.songId), 1);
  return {
    programAddress: address(input.programId ?? getDeployment().remixProgramId),
    data,
    accounts: [
      { address: address(input.buyer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(input.authority), role: AccountRole.WRITABLE },
      { address: address(input.config), role: AccountRole.READONLY },
      { address: address(input.factoryProgram), role: AccountRole.READONLY },
      { address: address(input.royaltiesProgram), role: AccountRole.READONLY },
      { address: address(input.factoryConfig), role: AccountRole.READONLY },
      { address: address(input.song), role: AccountRole.WRITABLE },
      { address: address(input.license), role: AccountRole.WRITABLE },
      { address: address(input.consumer), role: AccountRole.READONLY },
      { address: address(input.payerToken), role: AccountRole.WRITABLE },
      { address: address(input.creatorToken), role: AccountRole.WRITABLE },
      { address: address(input.treasuryToken), role: AccountRole.WRITABLE },
      { address: address(input.royaltiesConfig), role: AccountRole.READONLY },
      { address: address(SPL_TOKEN_PROGRAM), role: AccountRole.READONLY },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
    ],
  };
}

function buildSolanaMintSongInstruction(input: {
  programId?: SvmAddress | string;
  creator: SvmAddress | string;
  factoryConfig: SvmAddress | string;
  songAccount: SvmAddress | string;
  licenseAmount: bigint | number;
  licensePrice: bigint | number;
  streamPrice: bigint | number;
  remixable: boolean;
  metadataUri: string;
}): Instruction {
  const programAddress = address(input.programId ?? getDeployment().factoryProgramId);
  const uriBytes = new TextEncoder().encode(input.metadataUri);
  const data = new Uint8Array(28 + uriBytes.length);
  data[0] = 1;
  data.set(encodeU64(input.licenseAmount), 1);
  data.set(encodeU64(input.licensePrice), 9);
  data.set(encodeU64(input.streamPrice), 17);
  data[25] = input.remixable ? 1 : 0;
  data.set(encodeU16(uriBytes.length), 26);
  data.set(uriBytes, 28);

  return {
    programAddress,
    accounts: [
      { address: address(input.creator), role: AccountRole.WRITABLE_SIGNER },
      { address: address(input.factoryConfig), role: AccountRole.WRITABLE },
      { address: address(input.songAccount), role: AccountRole.WRITABLE },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
    ],
    data,
  };
}

export function buildSolanaConsumeLicenseInstruction(input: {
  programId?: SvmAddress | string;
  caller: SvmAddress | string;
  factoryConfig: SvmAddress | string;
  songAccount: SvmAddress | string;
  licenseRecord: SvmAddress | string;
  consumerAccount?: SvmAddress | string;
  songId: bigint | number;
  licensee: SvmAddress | string;
}): Instruction {
  const programAddress = address(input.programId ?? getDeployment().factoryProgramId);
  const encoder = getAddressEncoder();
  const licenseeBytes = encoder.encode(address(input.licensee));
  const data = new Uint8Array(41);
  data[0] = 3;
  data.set(encodeU64(input.songId), 1);
  data.set(licenseeBytes, 9);

  const accounts = [
    { address: address(input.caller), role: AccountRole.WRITABLE_SIGNER },
    { address: address(input.factoryConfig), role: AccountRole.READONLY },
    { address: address(input.songAccount), role: AccountRole.WRITABLE },
    { address: address(input.licenseRecord), role: AccountRole.WRITABLE },
  ];
  if (input.consumerAccount) {
    accounts.push({ address: address(input.consumerAccount), role: AccountRole.READONLY });
  }
  accounts.push({ address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY });

  return { programAddress, accounts, data };
}

export function buildSolanaDistributeLicensePaymentInstruction(input: {
  programId?: SvmAddress | string;
  payer: SvmAddress | string;
  royaltiesConfig: SvmAddress | string;
  factorySong?: SvmAddress | string;
  payerUsdcAta: SvmAddress | string;
  creatorUsdcAta: SvmAddress | string;
  treasuryUsdcAta: SvmAddress | string;
  songId: bigint | number;
  licensePrice?: bigint | number;
  tokenProgram?: SvmAddress | string;
}): Instruction {
  const programAddress = address(input.programId ?? getDeployment().royaltiesProgramId);
  const tokenProgram = address(input.tokenProgram ?? SPL_TOKEN_PROGRAM);
  const data = new Uint8Array(17);
  data[0] = 1;
  data.set(encodeU64(input.songId), 1);
  data.set(encodeU64(input.licensePrice ?? 0n), 9);

  return {
    programAddress,
    accounts: [
      { address: address(input.payer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(input.payerUsdcAta), role: AccountRole.WRITABLE },
      { address: address(input.creatorUsdcAta), role: AccountRole.WRITABLE },
      { address: address(input.treasuryUsdcAta), role: AccountRole.WRITABLE },
      { address: address(input.royaltiesConfig), role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data,
  };
}

export function buildSolanaRemixSongInstruction(input: {
  programId?: SvmAddress | string;
  remixer: SvmAddress | string;
  remixConfig: SvmAddress | string;
  remixAuthority: SvmAddress | string;
  factoryConfig: SvmAddress | string;
  originalSong: SvmAddress | string;
  remixSong: SvmAddress | string;
  licenseRecord: SvmAddress | string;
  remixConsumerAccount: SvmAddress | string;
  songRemixCountAccount: SvmAddress | string;
  remixRecordAccount: SvmAddress | string;
  factoryProgram: SvmAddress | string;
  originalSongId: bigint | number;
  licenseAmount: bigint | number;
  licensePrice: bigint | number;
  streamPrice: bigint | number;
  metadataUri: string;
}): Instruction {
  const programAddress = address(input.programId ?? getDeployment().remixProgramId);
  const uriBytes = new TextEncoder().encode(input.metadataUri);
  const data = new Uint8Array(35 + uriBytes.length);
  data[0] = 1;
  data.set(encodeU64(input.originalSongId), 1);
  data.set(encodeU64(input.licenseAmount), 9);
  data.set(encodeU64(input.licensePrice), 17);
  data.set(encodeU64(input.streamPrice), 25);
  data.set(encodeU16(uriBytes.length), 33);
  data.set(uriBytes, 35);

  return {
    programAddress,
    accounts: [
      { address: address(input.remixer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(input.remixAuthority), role: AccountRole.WRITABLE },
      { address: address(input.remixConfig), role: AccountRole.WRITABLE },
      { address: address(input.factoryProgram), role: AccountRole.READONLY },
      { address: address(input.factoryConfig), role: AccountRole.WRITABLE },
      { address: address(input.originalSong), role: AccountRole.READONLY },
      { address: address(input.remixSong), role: AccountRole.WRITABLE },
      { address: address(input.licenseRecord), role: AccountRole.READONLY },
      { address: address(input.remixConsumerAccount), role: AccountRole.READONLY },
      { address: address(input.songRemixCountAccount), role: AccountRole.WRITABLE },
      { address: address(input.remixRecordAccount), role: AccountRole.WRITABLE },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
    ],
    data,
  };
}

async function relaySolanaInstructions(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  selectedSvmAddress: string;
  evmSignerAddress: string;
  feePayer?: string;
  signMessage: (message: Uint8Array) => Promise<string>;
  signTransaction?: (wireTransactionBytes: Uint8Array) => Promise<Uint8Array>;
  instructions: readonly Instruction[];
  memo?: string;
  assertCurrent?: () => void;
}): Promise<{ signature: string; confirmed: boolean }> {
  input.assertCurrent?.();
  const feePayer = address(input.feePayer ?? (await compose.svm.feePayer()).feePayer);
  input.assertCurrent?.();
  const unsignedTransaction = input.signTransaction
    ? await buildDirectSvmInstructionTransaction({
        feePayer,
        network: input.network,
        rpcUrl: input.rpcUrl,
        instructions: input.instructions,
        memo: input.memo,
        signTransaction: async (wireBytes) => {
          input.assertCurrent?.();
          const signed = await input.signTransaction!(wireBytes);
          input.assertCurrent?.();
          return signed;
        },
      })
    : await (async () => {
        const swigConfigAddress = await deriveSwigConfigAddress(input.evmSignerAddress);
        input.assertCurrent?.();
        return buildSwigInstructionTransaction({
          swigConfigAddress,
          expectedWalletAddress: input.selectedSvmAddress,
          evmSignerAddress: input.evmSignerAddress,
          feePayer,
          network: input.network,
          rpcUrl: input.rpcUrl,
          instructions: input.instructions,
          memo: input.memo,
          signMessage: async (message) => {
            input.assertCurrent?.();
            const signature = await input.signMessage(message);
            input.assertCurrent?.();
            return signature;
          },
        });
      })();

  input.assertCurrent?.();
  return compose.svm.relay({
    unsignedTransaction,
    network: input.network,
  });
}

export async function relaySolanaBuyLicense(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  selectedSvmAddress: string;
  evmSignerAddress: string;
  signMessage: (message: Uint8Array) => Promise<string>;
  signTransaction?: (wireTransactionBytes: Uint8Array) => Promise<Uint8Array>;
  songId: bigint;
  assertCurrent?: () => void;
}): Promise<void> {
  if (await fetchSolanaHasLicense({ ...input, user: input.selectedSvmAddress })) return;
  const deployment = getDeployment();
  const song = await fetchSolanaSong(input);
  const royalties = await fetchSolanaRoyaltiesConfig(input);
  const authority = await pdas.remixAuthority(deployment.remixProgramId);
  const owners = [input.selectedSvmAddress, song.creator, royalties.treasury];
  const tokens = await Promise.all(owners.map((owner) => findAta({ owner, mint: royalties.usdcMint })));
  const accounts = {
    buyer: input.selectedSvmAddress,
    authority,
    config: await pdas.remixConfig(),
    factoryProgram: deployment.factoryProgramId,
    royaltiesProgram: deployment.royaltiesProgramId,
    factoryConfig: await pdas.factoryConfig(),
    song: await pdas.song(input.songId),
    license: await pdas.license(input.songId, input.selectedSvmAddress),
    consumer: await pdas.authorizedConsumer(authority),
    payerToken: tokens[0],
    creatorToken: tokens[1],
    treasuryToken: tokens[2],
    royaltiesConfig: await pdas.royaltiesConfig(),
    songId: input.songId,
  };
  const instructions: Instruction[] = owners.map((owner, index) => ({
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
    data: new Uint8Array([1]),
    accounts: [
      { address: address(input.selectedSvmAddress), role: AccountRole.WRITABLE_SIGNER },
      { address: tokens[index], role: AccountRole.WRITABLE },
      { address: address(owner), role: AccountRole.READONLY },
      { address: royalties.usdcMint, role: AccountRole.READONLY },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
      { address: address(SPL_TOKEN_PROGRAM), role: AccountRole.READONLY },
    ],
  }));
  instructions.push(buildSolanaBuyLicenseInstruction(accounts));
  const result = await relaySolanaInstructions({ ...input, instructions });
  if (!result.confirmed || !(await fetchSolanaHasLicense({ ...input, user: input.selectedSvmAddress }))) {
    throw new Error('The license purchase is awaiting confirmation');
  }
}

export async function relaySolanaMintSong(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  selectedSvmAddress: string;
  evmSignerAddress: string;
  signMessage: (message: Uint8Array) => Promise<string>;
  signTransaction?: (wireTransactionBytes: Uint8Array) => Promise<Uint8Array>;
  licenseAmount: bigint | number;
  licensePrice: bigint | number;
  streamPrice: bigint | number;
  remixable: boolean;
  metadataUri: string;
  assertCurrent?: () => void;
}): Promise<{ signature: string; songId: bigint; songAddress: SvmAddress }> {
  const deployment = getDeployment();
  const factoryConfig = await fetchSolanaFactoryConfig({
    network: input.network,
    rpcUrl: input.rpcUrl,
    factoryProgramId: deployment.factoryProgramId,
  });
  const songId = factoryConfig.nextSongId;
  const songAddress = await pdas.song(songId, deployment.factoryProgramId);
  const factoryConfigPda = await pdas.factoryConfig(deployment.factoryProgramId);

  const mintIx = buildSolanaMintSongInstruction({
    programId: deployment.factoryProgramId,
    creator: input.selectedSvmAddress,
    factoryConfig: factoryConfigPda,
    songAccount: songAddress,
    licenseAmount: input.licenseAmount,
    licensePrice: input.licensePrice,
    streamPrice: input.streamPrice,
    remixable: input.remixable,
    metadataUri: input.metadataUri,
  });

  const res = await relaySolanaInstructions({
    assertCurrent: input.assertCurrent,
    network: input.network,
    rpcUrl: input.rpcUrl,
    selectedSvmAddress: input.selectedSvmAddress,
    evmSignerAddress: input.evmSignerAddress,
    signMessage: input.signMessage,
    signTransaction: input.signTransaction,
    instructions: [mintIx],
    memo: ` mint song ${songId}`,
  });

  if (!res.confirmed) throw new Error('The transaction is awaiting confirmation');
  return { signature: res.signature, songId, songAddress };
}

export async function relaySolanaRemixSong(input: {
  network: SolanaNetworkId;
  rpcUrl: string;
  selectedSvmAddress: string;
  evmSignerAddress: string;
  signMessage: (message: Uint8Array) => Promise<string>;
  signTransaction?: (wireTransactionBytes: Uint8Array) => Promise<Uint8Array>;
  originalSongId: bigint | number;
  licenseAmount: bigint | number;
  licensePrice: bigint | number;
  streamPrice: bigint | number;
  metadataUri: string;
  assertCurrent?: () => void;
}): Promise<{ signature: string; remixSongId: bigint; remixSongAddress: SvmAddress }> {
  const deployment = getDeployment();
  const factoryConfig = await fetchSolanaFactoryConfig({
    network: input.network,
    rpcUrl: input.rpcUrl,
    factoryProgramId: deployment.factoryProgramId,
  });
  const remixSongId = factoryConfig.nextSongId;
  const remixSongAddress = await pdas.song(remixSongId, deployment.factoryProgramId);
  const factoryConfigPda = await pdas.factoryConfig(deployment.factoryProgramId);
  const originalSongAddress = await pdas.song(input.originalSongId, deployment.factoryProgramId);
  const licenseRecord = await pdas.license(
    input.originalSongId,
    input.selectedSvmAddress,
    deployment.factoryProgramId,
  );
  const remixConfig = await pdas.remixConfig(deployment.remixProgramId);
  const remixAuthority = await pdas.remixAuthority(deployment.remixProgramId);
  const remixConsumerAccount = await pdas.authorizedConsumer(remixAuthority, deployment.factoryProgramId);
  const songRemixCountAccount = await pdas.songRemixCount(input.originalSongId, deployment.remixProgramId);

  const rpc = createRpc(input.network, input.rpcUrl);
  const countData = await readAccountData(rpc, songRemixCountAccount, deployment.remixProgramId);
  if (countData && (countData.length !== 24 || countData[0] !== 2)) {
    throw new Error('Invalid remix count account');
  }
  const nextRemixIndex = countData
    ? new DataView(countData.buffer, countData.byteOffset, countData.byteLength).getBigUint64(16, true)
    : 0n;
  const remixRecordAccount = await pdas.remixRecord(
    input.originalSongId,
    nextRemixIndex,
    deployment.remixProgramId,
  );

  const remixIx = buildSolanaRemixSongInstruction({
    programId: deployment.remixProgramId,
    remixer: input.selectedSvmAddress,
    remixConfig,
    remixAuthority,
    factoryConfig: factoryConfigPda,
    originalSong: originalSongAddress,
    remixSong: remixSongAddress,
    licenseRecord,
    remixConsumerAccount,
    songRemixCountAccount,
    remixRecordAccount,
    factoryProgram: deployment.factoryProgramId,
    originalSongId: input.originalSongId,
    licenseAmount: input.licenseAmount,
    licensePrice: input.licensePrice,
    streamPrice: input.streamPrice,
    metadataUri: input.metadataUri,
  });

  const res = await relaySolanaInstructions({
    assertCurrent: input.assertCurrent,
    network: input.network,
    rpcUrl: input.rpcUrl,
    selectedSvmAddress: input.selectedSvmAddress,
    evmSignerAddress: input.evmSignerAddress,
    signMessage: input.signMessage,
    signTransaction: input.signTransaction,
    instructions: [remixIx],
    memo: ` remix song ${input.originalSongId}`,
  });

  if (!res.confirmed) throw new Error('The transaction is awaiting confirmation');
  return { signature: res.signature, remixSongId, remixSongAddress };
}
