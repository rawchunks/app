import { afterEach, expect, test, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  address,
  createSolanaRpc,
  decompileTransactionMessageFetchingLookupTables,
  getAddressEncoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
} from "@solana/kit";
import { buildSelfFundedCreateSwigTransaction, buildUsdcFundedCreateSwigTransaction } from "@/lib/svm/swig";
import { deriveSwigId, deriveSwigConfigAddress, deriveSwigWalletAddress, recoverEvmSecp256k1Pubkey, SWIG_AUTH_SIGN_MESSAGE } from "@/lib/svm/account";

const SWIG_PROGRAM = "swigypWHEksbC64pWKwah1WTeh9JXwx8H1rJHLdbQMB";
const SYSTEM = address("11111111111111111111111111111111");
const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = address("So11111111111111111111111111111111111111112");
const JUPITER = address("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const PAYER = address("139ckThCRxYDDFXgfRjH4TCiaTJETbb1UMLwACvWJ1fq");
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const MAINNET_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ACTIVATION_MEMO = "compose.market: activate account";
const SWIG_CREATE_V1 = 0;
const SWIG_SIGN_V2 = 11;
const SECP256K1_AUTHORITY = 3;
const ALL_PERMISSION = 7;
const CREATE_IDEMPOTENT_ATA = 1;
const SYSTEM_TRANSFER = 2;
const SWIG_CONFIG_SIZE = 112n;
const TOKEN_ACCOUNT_SIZE = 165n;
const ACTIVATION_MINIMUM_LAMPORTS = 50_000_000n;
const encode = getAddressEncoder();

type DecodedTx = ReturnType<ReturnType<typeof getTransactionDecoder>["decode"]>;
type RelayInstruction = {
  programAddress: string;
  accounts?: readonly { address: string; role: number }[];
  data?: Readonly<Uint8Array>;
};
type CompactInstruction = {
  programIdIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
};

function readU16(data: Readonly<Uint8Array>, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(offset, true);
}
function readU32(data: Readonly<Uint8Array>, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true);
}
function readU64(data: Readonly<Uint8Array>, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

function decodeCompactInstructions(data: Readonly<Uint8Array>): CompactInstruction[] | null {
  if (data.length === 0) return null;
  const count = data[0]!;
  const instructions: CompactInstruction[] = [];
  let cursor = 1;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 2 > data.length) return null;
    const programIdIndex = data[cursor++]!;
    const accountCount = data[cursor++]!;
    if (cursor + accountCount + 2 > data.length) return null;
    const accountIndexes = Array.from(data.slice(cursor, cursor + accountCount));
    cursor += accountCount;
    const dataLength = readU16(data, cursor);
    cursor += 2;
    if (cursor + dataLength > data.length) return null;
    instructions.push({
      programIdIndex,
      accountIndexes,
      data: Uint8Array.from(data.slice(cursor, cursor + dataLength)),
    });
    cursor += dataLength;
  }
  return cursor === data.length ? instructions : null;
}

function accountDataBytes(value: unknown): Uint8Array | null {
  if (!Array.isArray(value) || typeof value[0] !== "string") return null;
  return Uint8Array.from(Buffer.from(value[0], "base64"));
}

async function ata(owner: string, mint: string) {
  return (await getProgramDerivedAddress({ programAddress: ATA, seeds: [encode.encode(address(owner)), encode.encode(TOKEN), encode.encode(address(mint))] }))[0];
}
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function validateRelayFeePayerSigner(transaction: DecodedTx, facilitatorAddress: string): string | null {
  const [feePayer] = Object.keys(transaction.signatures);
  if (!feePayer) return "transaction has no required fee-payer signature";
  if (feePayer !== facilitatorAddress) return `transaction fee payer must be ${facilitatorAddress}; got ${feePayer}`;
  return null;
}

async function validateSelfFundedSwigActivation(
  transaction: DecodedTx,
  facilitatorAddress: string,
  rpc: any,
  network: typeof DEVNET | typeof MAINNET,
): Promise<string | null> {
  if (!transaction.messageBytes) return null;
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes as never);
  const decompiled = await decompileTransactionMessageFetchingLookupTables(message, rpc);
  const allInstructions = decompiled.instructions as unknown as readonly RelayInstruction[];
  const createInstructions = allInstructions.filter(
    (ix) => ix.programAddress === SWIG_PROGRAM && ix.data && ix.data.length >= 2 && readU16(ix.data, 0) === SWIG_CREATE_V1,
  );
  if (createInstructions.length === 0) return null;
  if (createInstructions.length !== 1) return "Swig activation must contain exactly one CreateV1 instruction";

  const memo = allInstructions[0];
  const expectedMemo = new TextEncoder().encode(ACTIVATION_MEMO);
  if (
    memo?.programAddress !== MEMO_PROGRAM
    || (memo.accounts?.length ?? 0) !== 0
    || !memo.data
    || memo.data.length !== expectedMemo.length
    || !memo.data.every((byte, idx) => byte === expectedMemo[idx])
  ) {
    return `Swig activation must begin with the exact memo: ${ACTIVATION_MEMO}`;
  }
  const instructions = allInstructions.slice(1);
  const create = createInstructions[0]!;
  const createIndex = instructions.indexOf(create);
  const standardActivation = instructions.length === 2 && createIndex === 0;
  const usdcActivation = network === MAINNET
    && instructions.length === 4
    && createIndex === 2
    && instructions[0]?.programAddress === COMPUTE_BUDGET
    && instructions[1]?.programAddress === SYSTEM;
  if (!standardActivation && !usdcActivation) {
    return "Swig activation transaction has an unsupported instruction sequence";
  }
  if (usdcActivation) {
    const computeData = instructions[0]?.data;
    if (!computeData || computeData.length !== 5 || computeData[0] !== 2 || readU32(computeData, 1) > 1_400_000) {
      return "USDC-funded activation may set only a bounded compute-unit limit";
    }
  }

  const createData = create.data!;
  const createAccounts = create.accounts ?? [];
  if (createData.length !== Number(SWIG_CONFIG_SIZE)) {
    return "Swig CreateV1 must use the canonical 112-byte payload";
  }
  if (
    readU16(createData, 2) !== SECP256K1_AUTHORITY
    || readU16(createData, 4) !== 64
    || readU16(createData, 104) !== ALL_PERMISSION
    || readU16(createData, 106) !== 0
    || readU32(createData, 108) !== 8
  ) {
    return "Swig activation must create one unrestricted secp256k1 root authority";
  }

  const id = Uint8Array.from(createData.slice(8, 40));
  const [configAddress, configBump] = await getProgramDerivedAddress({
    programAddress: address(SWIG_PROGRAM),
    seeds: [new TextEncoder().encode("swig"), id],
  });
  const [walletAddress, walletBump] = await getProgramDerivedAddress({
    programAddress: address(SWIG_PROGRAM),
    seeds: [new TextEncoder().encode("swig-wallet-address"), encode.encode(configAddress)],
  });
  if (
    createData[6] !== configBump
    || createData[7] !== walletBump
    || createAccounts.length !== 4
    || createAccounts[0]?.address !== configAddress
    || createAccounts[1]?.address !== facilitatorAddress
    || createAccounts[2]?.address !== walletAddress
    || createAccounts[3]?.address !== SYSTEM
  ) {
    return "Swig CreateV1 accounts do not match its derived config, wallet, and facilitator payer";
  }

  const sign = instructions[createIndex + 1]!;
  const signData = sign.data;
  const signAccounts = sign.accounts ?? [];
  if (
    sign.programAddress !== SWIG_PROGRAM
    || !signData
    || signData.length < 8 + 77
    || readU16(signData, 0) !== SWIG_SIGN_V2
    || readU32(signData, 4) !== 0
    || signAccounts[0]?.address !== configAddress
    || signAccounts[1]?.address !== walletAddress
  ) {
    return "Swig activation must end with role-0 SignV2 for the derived wallet";
  }
  const compactLength = readU16(signData, 2);
  if (signData.length < 8 + compactLength + 77) return "Swig activation SignV2 payload is truncated";
  const compact = decodeCompactInstructions(signData.slice(8, 8 + compactLength));
  if (!compact) return "Swig activation SignV2 contains invalid compact instructions";
  if (readU32(signData, 8 + compactLength + 8) !== 1) {
    return "Swig activation must use the initial secp256k1 odometer value";
  }

  const resolveProgram = (ix: CompactInstruction) => signAccounts[ix.programIdIndex]?.address ?? null;
  const resolveAccounts = (ix: CompactInstruction) => ix.accountIndexes.map((idx) => signAccounts[idx]?.address ?? null);
  const ataInstruction = compact[0]!;
  const reimbursementInstruction = compact.at(-1)!;
  const ataAccounts = resolveAccounts(ataInstruction);
  const reimbursementAccounts = resolveAccounts(reimbursementInstruction);
  const expectedMint = network === DEVNET ? DEVNET_USDC : MAINNET_USDC;
  const expectedAta = await ata(walletAddress, expectedMint);
  const expectedWsolAta = await ata(walletAddress, WSOL);

  if (standardActivation) {
    if (
      compact.length !== 2
      || resolveProgram(ataInstruction) !== ATA
      || ataInstruction.data.length !== 1
      || ataInstruction.data[0] !== CREATE_IDEMPOTENT_ATA
      || ataAccounts.join(",") !== [walletAddress, expectedAta, walletAddress, expectedMint, SYSTEM, TOKEN].join(",")
    ) {
      return "Swig activation must idempotently create the configured USDC ATA using the user wallet as payer";
    }
  } else {
    if (compact.length !== 4) return "USDC-funded activation must contain setup, swap, cleanup, and return instructions";
    const swapInstruction = compact[1]!;
    const cleanupInstruction = compact[2]!;
    const swapAccounts = resolveAccounts(swapInstruction);
    const cleanupAccounts = resolveAccounts(cleanupInstruction);
    const facilitatorUsedBeforeReturn = compact.slice(0, -1).some((ix) => resolveAccounts(ix).includes(facilitatorAddress));
    if (
      resolveProgram(ataInstruction) !== ATA
      || ataInstruction.data.length !== 1
      || ataInstruction.data[0] !== CREATE_IDEMPOTENT_ATA
      || ataAccounts.join(",") !== [walletAddress, expectedWsolAta, walletAddress, WSOL, SYSTEM, TOKEN].join(",")
      || resolveProgram(swapInstruction) !== JUPITER
      || !swapAccounts.includes(walletAddress)
      || !swapAccounts.includes(expectedAta)
      || !swapAccounts.includes(expectedWsolAta)
      || resolveProgram(cleanupInstruction) !== TOKEN
      || cleanupInstruction.data.length !== 1
      || cleanupInstruction.data[0] !== 9
      || cleanupAccounts.join(",") !== [expectedWsolAta, walletAddress, walletAddress].join(",")
      || facilitatorUsedBeforeReturn
    ) {
      return "USDC-funded activation contains an invalid Jupiter SOL recovery route";
    }
  }

  if (
    resolveProgram(reimbursementInstruction) !== SYSTEM
    || reimbursementInstruction.data.length !== 12
    || readU32(reimbursementInstruction.data, 0) !== SYSTEM_TRANSFER
    || reimbursementAccounts.join(",") !== [walletAddress, facilitatorAddress].join(",")
  ) {
    return "Swig activation reimbursement must transfer SOL from the user wallet to the facilitator";
  }

  const [configInfo, walletInfo, mintInfo, ataInfo, configRent, ataRent, feeResponse] = await Promise.all([
    rpc.getAccountInfo(configAddress, { encoding: "base64" }).send(),
    rpc.getAccountInfo(walletAddress, { encoding: "base64" }).send(),
    rpc.getAccountInfo(address(expectedMint), { encoding: "base64" }).send(),
    rpc.getAccountInfo(expectedAta, { encoding: "base64" }).send(),
    rpc.getMinimumBalanceForRentExemption(SWIG_CONFIG_SIZE).send(),
    rpc.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE).send(),
    rpc.getFeeForMessage(getBase64Decoder().decode(transaction.messageBytes as never), { commitment: "confirmed" }).send(),
  ]);

  if (configInfo.value) return "Swig config account is already initialized";
  if (walletInfo.value) {
    const walletData = accountDataBytes(walletInfo.value.data);
    if (walletInfo.value.owner !== SYSTEM || !walletData || walletData.length !== 0) {
      return "Swig wallet must be a zero-data System Program account";
    }
  } else if (standardActivation) {
    return "Standard activation requires the displayed Swig wallet to be funded";
  }
  if (!mintInfo.value || mintInfo.value.owner !== TOKEN) {
    return "Configured activation mint must be owned by the standard SPL Token program";
  }
  if (feeResponse.value === null) return "Unable to quote the activation transaction fee";

  const reimbursement = readU64(reimbursementInstruction.data, 4);
  let expectedReimbursement = configRent + feeResponse.value;
  if (usdcActivation) {
    const prefund = instructions[1]!;
    const prefundAccounts = prefund.accounts ?? [];
    if (
      !prefund.data
      || prefund.data.length !== 12
      || readU32(prefund.data, 0) !== SYSTEM_TRANSFER
      || readU64(prefund.data, 4) !== ataRent
      || prefundAccounts.length !== 2
      || prefundAccounts[0]?.address !== facilitatorAddress
      || prefundAccounts[1]?.address !== walletAddress
    ) {
      return "USDC-funded activation must advance exactly one temporary WSOL-account rent reserve";
    }
    expectedReimbursement += ataRent;
  }
  if (reimbursement !== expectedReimbursement) {
    return `Swig activation must reimburse exactly ${expectedReimbursement} lamports`;
  }
  if (ataInfo.value) {
    const ataData = accountDataBytes(ataInfo.value.data);
    if (
      ataInfo.value.owner !== TOKEN
      || !ataData
      || ataData.length < 64
      || Buffer.from(ataData.slice(0, 32)).compare(Buffer.from(encode.encode(address(expectedMint)))) !== 0
      || Buffer.from(ataData.slice(32, 64)).compare(Buffer.from(encode.encode(walletAddress))) !== 0
    ) {
      return "Existing activation ATA does not belong to the configured mint and Swig wallet";
    }
  }
  if (standardActivation && BigInt(walletInfo.value!.lamports) < ACTIVATION_MINIMUM_LAMPORTS) {
    return `Swig wallet requires at least ${ACTIVATION_MINIMUM_LAMPORTS} lamports for activation`;
  }
  if (usdcActivation) {
    if (!ataInfo.value) return "USDC-funded activation requires an existing mainnet USDC ATA";
    const ataData = accountDataBytes(ataInfo.value.data);
    if (!ataData || ataData.length < 72 || readU64(ataData, 64) === 0n) {
      return "USDC-funded activation requires a positive mainnet USDC balance";
    }
  }
  return null;
}

async function setup(network: typeof DEVNET | typeof MAINNET, usdcOnly = false) {
  // Public synthetic test key; never used for a broadcast or a funded wallet.
  const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
  const config = await deriveSwigConfigAddress(signer.address);
  const wallet = await deriveSwigWalletAddress(signer.address);
  const mint = address(network === DEVNET ? DEVNET_USDC : MAINNET_USDC);
  const usdcAta = await ata(wallet, mint);
  const tokenData = new Uint8Array(165);
  tokenData.set(encode.encode(mint), 0); tokenData.set(encode.encode(address(wallet)), 32);
  new DataView(tokenData.buffer).setBigUint64(64, 20_000_000n, true);
  const rpc = {
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: SYSTEM, lastValidBlockHeight: 1n } }) }),
    getSlot: () => ({ send: async () => 1n }),
    getBalance: () => ({ send: async () => ({ value: usdcOnly ? 0n : 5_000_000_000n }) }),
    getMinimumBalanceForRentExemption: (size: bigint) => ({ send: async () => size === 112n ? 1_670_400n : size === 165n ? 2_039_280n : 890_880n }),
    getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
    getAccountInfo: (requested: string) => ({ send: async () => {
      if (requested === mint) return { value: { owner: TOKEN, lamports: 1n, data: ["", "base64"] } };
      if (requested === wallet) return { value: usdcOnly ? null : { owner: SYSTEM, lamports: 5_000_000_000n, data: ["", "base64"] } };
      if (requested === usdcAta) return { value: usdcOnly ? { owner: TOKEN, lamports: 2_039_280n, data: [base64(tokenData), "base64"] } : null };
      if (requested === config) return { value: null };
      throw new Error(`Unexpected account lookup: ${requested}`);
    } }),
  };
  const evmPubkey = await recoverEvmSecp256k1Pubkey(await signer.signMessage({ message: SWIG_AUTH_SIGN_MESSAGE }), SWIG_AUTH_SIGN_MESSAGE);
  return { rpc, wallet, mint, args: { swigId: deriveSwigId(signer.address), evmPubkey, feePayer: PAYER, usdcMint: mint, rpc: rpc as any,
    signMessage: (raw: Uint8Array) => signer.signMessage({ message: { raw } }) } };
}
afterEach(() => vi.unstubAllGlobals());

test.each([DEVNET, MAINNET] as const)("real self-funded builder passes relay validation on %s", async network => {
  const input = await setup(network);
  const built = await buildSelfFundedCreateSwigTransaction(input.args);
  const bytes = getBase64Encoder().encode(built.unsignedTransaction);
  const transaction = getTransactionDecoder().decode(bytes);
  expect(bytes.length).toBeLessThanOrEqual(1232);
  expect(built.reimbursementLamports).toBe(1_675_400n);
  expect(validateRelayFeePayerSigner(transaction, PAYER)).toBeNull();
  expect(await validateSelfFundedSwigActivation(transaction, PAYER, input.rpc as any, network)).toBeNull();
});

test("real Mainnet USDC builder and Jupiter response parser produce an atomic transaction accepted by relay", async () => {
  const input = await setup(MAINNET, true);
  const wsolAta = await ata(input.wallet, WSOL);
  const usdcAta = await ata(input.wallet, input.mint);
  const account = (pubkey: string, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const fetch = vi.fn(async (url: string) => {
    const params = new URL(url).searchParams;
    expect(params.get("inputMint")).toBe(input.mint);
    expect(params.get("outputMint")).toBe(WSOL);
    expect(params.get("taker")).toBe(input.wallet);
    expect(params.get("payer")).toBe(input.wallet);
    const amount = BigInt(params.get("amount")!);
    return new Response(JSON.stringify({ inAmount: amount.toString(), otherAmountThreshold: (amount * 100n).toString(),
      setupInstructions: [{ programId: ATA, data: base64(new Uint8Array([1])), accounts: [account(input.wallet, true, true), account(wsolAta, true), account(input.wallet), account(WSOL), account(SYSTEM), account(TOKEN)] }],
      swapInstruction: { programId: JUPITER, data: base64(new Uint8Array([1, 2, 3])), accounts: [account(input.wallet, true, true), account(usdcAta, true), account(wsolAta, true)] },
      cleanupInstruction: { programId: TOKEN, data: base64(new Uint8Array([9])), accounts: [account(wsolAta, true), account(input.wallet, true), account(input.wallet, false, true)] },
    }));
  });
  vi.stubGlobal("fetch", fetch);
  const built = await buildUsdcFundedCreateSwigTransaction({ ...input.args, network: MAINNET, availableUsdc: 20_000_000n });
  const bytes = getBase64Encoder().encode(built.unsignedTransaction);
  const transaction = getTransactionDecoder().decode(bytes);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(bytes.length).toBeLessThanOrEqual(1232);
  expect(built.reimbursementLamports).toBe(3_714_680n);
  expect(validateRelayFeePayerSigner(transaction, PAYER)).toBeNull();
  expect(await validateSelfFundedSwigActivation(transaction, PAYER, input.rpc as any, MAINNET)).toBeNull();
});

test.skipIf(process.env.RAWCHUNKS_LIVE_JUPITER !== "1")("live Jupiter Mainnet route fits the real activation builder and relay validator", async () => {
  const input = await setup(MAINNET, true);
  const built = await buildUsdcFundedCreateSwigTransaction({ ...input.args, network: MAINNET, availableUsdc: 20_000_000n });
  const bytes = getBase64Encoder().encode(built.unsignedTransaction);
  const transaction = getTransactionDecoder().decode(bytes);
  const publicRpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
  const validationRpc = { ...input.rpc, getMultipleAccounts: publicRpc.getMultipleAccounts, getAccountInfo: (requested: any, options: any) => ({ send: async () => {
    try { return await input.rpc.getAccountInfo(requested).send(); }
    catch { return publicRpc.getAccountInfo(requested, options).send(); }
  } }) };
  expect(bytes.length).toBeLessThanOrEqual(1232);
  expect(validateRelayFeePayerSigner(transaction, PAYER)).toBeNull();
  expect(await validateSelfFundedSwigActivation(transaction, PAYER, validationRpc as any, MAINNET)).toBeNull();
}, 30_000);
