import { beforeEach, describe, expect, test, vi } from "vitest";
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";

const evmMocks = vi.hoisted(() => ({
  getWalletBalance: vi.fn(),
  resolveAddress: vi.fn(),
  sendAndConfirmTransaction: vi.fn(),
  transfer: vi.fn((opts: any) => ({ kind: "erc20-transfer", ...opts })),
  prepareTransaction: vi.fn((opts: any) => ({ kind: "native-transfer", ...opts })),
  getContract: vi.fn((opts: any) => opts),
}));

vi.mock("thirdweb", async (original) => ({
  ...(await original<typeof import("thirdweb")>()),
  getContract: evmMocks.getContract,
  prepareTransaction: evmMocks.prepareTransaction,
  sendAndConfirmTransaction: evmMocks.sendAndConfirmTransaction,
}));
vi.mock("thirdweb/extensions/erc20", () => ({
  transfer: evmMocks.transfer,
}));
vi.mock("thirdweb/extensions/ens", () => ({
  resolveAddress: evmMocks.resolveAddress,
}));
vi.mock("thirdweb/wallets", () => ({
  getWalletBalance: evmMocks.getWalletBalance,
}));

import { setChainRegistry } from "@/lib/chain/registry";
import { parseAmount, send as sendEvm } from "@/lib/evm/send";
import { createSend as createSvmSend } from "@/lib/svm/send";

const BASE_MAINNET = "eip155:8453" as const;
const BASE_SEPOLIA = "eip155:84532" as const;
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" as const;
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as const;
const SENDER_EVM = "0x2222222222222222222222222222222222222222";
const RECIPIENT_EVM = "0x4444444444444444444444444444444444444444";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

const SWIG_WALLET = address("J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz");
const SWIG_CONFIG = address("139ckThCRxYDDFXgfRjH4TCiaTJETbb1UMLwACvWJ1fq");
const RECIPIENT_SVM = address("EPKxVRtMaZbnoPgtpycYhXX7EGM3PzyCM36upmwJyenD");
const FEE_PAYER = address("Gs7HCcMXgqfdQFyGdfggEsNTASiobu1T69kZJUXcRtWv");
const MAINNET_USDC_MINT = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const DEVNET_USDC_MINT = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const SPL_TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

function encodeMintData(decimals: number): string {
  const bytes = new Uint8Array(82);
  bytes[44] = decimals;
  bytes[45] = 1;
  return Buffer.from(bytes).toString("base64");
}

async function deriveAta(owner: string, mint: string) {
  const encoder = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [encoder.encode(address(owner)), encoder.encode(SPL_TOKEN), encoder.encode(address(mint))],
  });
  return ata;
}

beforeEach(() => {
  vi.clearAllMocks();
  setChainRegistry([
    {
      network: BASE_MAINNET,
      namespace: "eip155",
      name: "Base",
      isTestnet: false,
      rpcUrl: "https://rpc.test/8453",
      explorer: "https://basescan.org",
      assetAddress: BASE_USDC,
      asset: "USDC",
      decimals: 6,
      schemes: ["upto"],
    },
    {
      network: BASE_SEPOLIA,
      namespace: "eip155",
      name: "Base Sepolia",
      isTestnet: true,
      rpcUrl: "https://rpc.test/84532",
      explorer: "https://sepolia.basescan.org",
      assetAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      asset: "USDC",
      decimals: 6,
      schemes: ["upto"],
    },
    {
      network: SOLANA_DEVNET,
      namespace: "solana",
      name: "Solana Devnet",
      isTestnet: true,
      rpcUrl: "https://rpc.test/sol-dev",
      explorer: "https://solscan.io",
      explorerQuery: "cluster=devnet",
      assetAddress: DEVNET_USDC_MINT,
      asset: "USDC",
      decimals: 6,
      schemes: ["upto"],
    },
    {
      network: SOLANA_MAINNET,
      namespace: "solana",
      name: "Solana",
      isTestnet: false,
      rpcUrl: "https://rpc.test/sol-main",
      explorer: "https://solscan.io",
      assetAddress: MAINNET_USDC_MINT,
      asset: "USDC",
      decimals: 6,
      schemes: ["upto"],
    },
  ]);
});

describe("parseAmount", () => {
  test("parses exact positive amounts and rejects zero, negative, malformed, or over-precision input", () => {
    expect(parseAmount("12.345678", 6)).toBe(12_345_678n);
    expect(parseAmount("1,000.5", 6)).toBe(1_000_500_000n);
    expect(parseAmount("0.000000001", 9)).toBe(1n);
    expect(parseAmount("0", 6)).toBeNull();
    expect(parseAmount("-1", 6)).toBeNull();
    expect(parseAmount("1.1234567", 6)).toBeNull();
    expect(parseAmount("1.2.3", 6)).toBeNull();
    expect(parseAmount("abc", 6)).toBeNull();
  });
});

describe("EVM send (Base Mainnet & Base Sepolia)", () => {
  test("sends ERC-20 USDC using exact bigint amountWei and returns explorer link", async () => {
    evmMocks.getWalletBalance.mockResolvedValue({
      value: 25_000_000n,
      decimals: 6,
      symbol: "USDC",
      name: "USD Coin",
    });
    evmMocks.sendAndConfirmTransaction.mockResolvedValue({
      status: "success",
      transactionHash: `0x${"ab".repeat(32)}`,
    });

    const receipt = await sendEvm({
      network: BASE_MAINNET,
      chain: { id: 8453, rpc: "https://rpc.test/8453" } as any,
      account: { address: SENDER_EVM } as any,
      recipient: RECIPIENT_EVM,
      amount: "10.25",
      decimals: 6,
      symbol: "USDC",
      tokenAddress: BASE_USDC,
      assertCurrent: vi.fn(),
    });

    expect(evmMocks.transfer).toHaveBeenCalledWith(
      expect.objectContaining({ to: RECIPIENT_EVM, amountWei: 10_250_000n }),
    );
    expect(receipt.hash).toBe(`0x${"ab".repeat(32)}`);
    expect(receipt.explorerUrl).toBe(`https://basescan.org/tx/0x${"ab".repeat(32)}`);
  });

  test("sends native ETH and resolves ENS names", async () => {
    evmMocks.resolveAddress.mockResolvedValue(RECIPIENT_EVM);
    evmMocks.getWalletBalance.mockResolvedValue({
      value: 500_000_000_000_000_000n,
      decimals: 18,
      symbol: "ETH",
      name: "Ether",
    });
    evmMocks.sendAndConfirmTransaction.mockResolvedValue({
      status: "success",
      transactionHash: `0x${"cd".repeat(32)}`,
    });

    const receipt = await sendEvm({
      network: BASE_SEPOLIA,
      chain: { id: 84532, rpc: "https://rpc.test/84532" } as any,
      account: { address: SENDER_EVM } as any,
      recipient: "alice.eth",
      amount: "0.1",
      decimals: 18,
      symbol: "ETH",
      assertCurrent: vi.fn(),
    });

    expect(evmMocks.resolveAddress).toHaveBeenCalledWith(expect.objectContaining({ name: "alice.eth" }));
    expect(evmMocks.prepareTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: RECIPIENT_EVM, value: 100_000_000_000_000_000n }),
    );
    expect(receipt.explorerUrl).toBe(`https://sepolia.basescan.org/tx/0x${"cd".repeat(32)}`);
  });

  test("rejects zero address, self-transfer, and insufficient balance before sending", async () => {
    const baseInput = {
      network: BASE_MAINNET,
      chain: { id: 8453, rpc: "https://rpc.test/8453" } as any,
      account: { address: SENDER_EVM } as any,
      amount: "5",
      decimals: 6,
      symbol: "USDC",
      tokenAddress: BASE_USDC,
      assertCurrent: vi.fn(),
    };

    await expect(sendEvm({ ...baseInput, recipient: "0x0000000000000000000000000000000000000000" }))
      .rejects.toThrow("zero address");
    await expect(sendEvm({ ...baseInput, recipient: SENDER_EVM }))
      .rejects.toThrow("own wallet");

    evmMocks.getWalletBalance.mockResolvedValue({ value: 1_000_000n, decimals: 6, symbol: "USDC", name: "USDC" });
    await expect(sendEvm({ ...baseInput, recipient: RECIPIENT_EVM }))
      .rejects.toThrow("Insufficient USDC balance");
    expect(evmMocks.sendAndConfirmTransaction).not.toHaveBeenCalled();
  });
});

describe("Solana Swig send (Devnet & Mainnet)", () => {
  test.each([
    [SOLANA_DEVNET, DEVNET_USDC_MINT, "https://solscan.io/tx/sig-spl?cluster=devnet"],
    [SOLANA_MAINNET, MAINNET_USDC_MINT, "https://solscan.io/tx/sig-spl"],
  ] as const)(
    "sends SPL USDC gaslessly via Swig SignV2 when recipient ATA already exists (%s)",
    async (network, mint, expectedExplorer) => {
      const sourceAta = await deriveAta(SWIG_WALLET, mint);
      const destAta = await deriveAta(RECIPIENT_SVM, mint);
      const rpc = {
        getAccountInfo: (requested: string) => ({
          send: async () => {
            if (requested === mint) return { value: { owner: SPL_TOKEN, data: [encodeMintData(6), "base64"] } };
            if (requested === sourceAta || requested === destAta) return { value: { owner: SPL_TOKEN, data: ["", "base64"] } };
            return { value: null };
          },
        }),
        getTokenAccountBalance: () => ({ send: async () => ({ value: { amount: "15000000" } }) }),
      };
      const buildSwigTx = vi.fn(async () => "base64-swig-tx");
      const relay = vi.fn(async () => ({ signature: "sig-spl", confirmed: true }));
      const activate = vi.fn(async () => undefined);
      const sendSvm = createSvmSend({
        rpc: () => rpc as any,
        deriveConfig: async () => SWIG_CONFIG,
        feePayer: async () => ({ feePayer: FEE_PAYER }),
        buildSwigTx,
        relay,
      });

      const receipt = await sendSvm({
        operation: {
          chain: { network, rpcUrl: "https://rpc.test/sol", assetAddress: mint, asset: "USDC", decimals: 6 } as any,
          walletAddress: SWIG_WALLET,
          signerAddress: SENDER_EVM,
          assertCurrent: vi.fn(),
          activate,
          signMessage: vi.fn(async () => "0x01"),
        },
        recipient: RECIPIENT_SVM,
        amount: "5.5",
        decimals: 6,
        symbol: "USDC",
        mint,
      });

      expect(activate).toHaveBeenCalledOnce();
      expect(buildSwigTx).toHaveBeenCalledOnce();
      const instructions = (buildSwigTx.mock.calls[0] as any[])[0].instructions;
      // Only TransferChecked — no CreateIdempotent needed and 0 SOL required
      expect(instructions).toHaveLength(1);
      expect(instructions[0].programAddress).toBe(SPL_TOKEN);
      expect(instructions[0].data[0]).toBe(12);
      expect(new DataView(instructions[0].data.buffer).getBigUint64(1, true)).toBe(5_500_000n);
      expect(instructions[0].data[9]).toBe(6);
      expect(relay).toHaveBeenCalledWith({ unsignedTransaction: "base64-swig-tx", network });
      expect(receipt).toEqual({ hash: "sig-spl", explorerUrl: expectedExplorer });
    },
  );

  test("prepends Swig-funded CreateIdempotent ATA when recipient lacks an SPL token account and blocks if rent SOL is missing", async () => {
    const sourceAta = await deriveAta(SWIG_WALLET, MAINNET_USDC_MINT);
    let solBalance = 5_000_000n;
    const rpc = {
      getAccountInfo: (requested: string) => ({
        send: async () => {
          if (requested === MAINNET_USDC_MINT) return { value: { owner: SPL_TOKEN, data: [encodeMintData(6), "base64"] } };
          if (requested === sourceAta) return { value: { owner: SPL_TOKEN, data: ["", "base64"] } };
          return { value: null };
        },
      }),
      getTokenAccountBalance: () => ({ send: async () => ({ value: { amount: "10000000" } }) }),
      getBalance: () => ({ send: async () => ({ value: solBalance }) }),
      getMinimumBalanceForRentExemption: (size: bigint) => ({
        send: async () => (size === 0n ? 890_880n : 2_039_280n),
      }),
    };
    const buildSwigTx = vi.fn(async () => "base64-ata-tx");
    const relay = vi.fn(async () => ({ signature: "sig-ata", confirmed: true }));
    const sendSvm = createSvmSend({
      rpc: () => rpc as any,
      deriveConfig: async () => SWIG_CONFIG,
      feePayer: async () => ({ feePayer: FEE_PAYER }),
      buildSwigTx,
      relay,
    });

    const input = {
      operation: {
        chain: { network: SOLANA_MAINNET, rpcUrl: "https://rpc.test/sol", assetAddress: MAINNET_USDC_MINT, asset: "USDC", decimals: 6 } as any,
        walletAddress: SWIG_WALLET,
        signerAddress: SENDER_EVM,
        assertCurrent: vi.fn(),
        activate: vi.fn(async () => undefined),
        signMessage: vi.fn(async () => "0x01"),
      },
      recipient: RECIPIENT_SVM,
      amount: "2",
      decimals: 6,
      symbol: "USDC",
      mint: MAINNET_USDC_MINT,
    };

    await sendSvm(input);
    const instructions = (buildSwigTx.mock.calls[0] as any[])[0].instructions;
    expect(instructions).toHaveLength(2);
    expect(instructions[0].programAddress).toBe(ATA_PROGRAM);
    expect(instructions[0].data[0]).toBe(1);
    // Swig wallet funds the destination ATA rent, never the relay feePayer
    expect(instructions[0].accounts[0].address).toBe(SWIG_WALLET);
    expect(instructions[1].programAddress).toBe(SPL_TOKEN);

    solBalance = 2_100_000n;
    await expect(sendSvm(input)).rejects.toThrow("SOL is required");

    solBalance = 0n;
    await expect(sendSvm(input)).rejects.toThrow("SOL is required");
  });

  test("sends native SOL via SystemProgram transfer and enforces Solana rent rules", async () => {
    let balance = 10_000_000n;
    const rpc = {
      getBalance: () => ({ send: async () => ({ value: balance }) }),
      getMinimumBalanceForRentExemption: () => ({ send: async () => 890_880n }),
      getAccountInfo: () => ({ send: async () => ({ value: { owner: SYSTEM_PROGRAM, data: ["", "base64"] } }) }),
    };
    const buildSwigTx = vi.fn(async () => "base64-sol-tx");
    const relay = vi.fn(async () => ({ signature: "sig-sol", confirmed: true }));
    const sendSvm = createSvmSend({
      rpc: () => rpc as any,
      deriveConfig: async () => SWIG_CONFIG,
      feePayer: async () => ({ feePayer: FEE_PAYER }),
      buildSwigTx,
      relay,
    });

    const base = {
      operation: {
        chain: { network: SOLANA_MAINNET, rpcUrl: "https://rpc.test/sol", assetAddress: MAINNET_USDC_MINT, asset: "USDC", decimals: 6 } as any,
        walletAddress: SWIG_WALLET,
        signerAddress: SENDER_EVM,
        assertCurrent: vi.fn(),
        activate: vi.fn(async () => undefined),
        signMessage: vi.fn(async () => "0x01"),
      },
      recipient: RECIPIENT_SVM,
      decimals: 9,
      symbol: "SOL",
    };

    // Leaving sub-rent dust fails clearly
    await expect(sendSvm({ ...base, amount: "0.0095" })).rejects.toThrow("for rent or send MAX");

    // Draining full MAX (remaining = 0) succeeds
    const receipt = await sendSvm({ ...base, amount: "0.01" });
    expect(receipt.hash).toBe("sig-sol");
    const instructions = (buildSwigTx.mock.calls[0] as any[])[0].instructions;
    expect(instructions).toHaveLength(1);
    expect(instructions[0].programAddress).toBe(SYSTEM_PROGRAM);
    expect(new DataView(instructions[0].data.buffer).getUint32(0, true)).toBe(2);
    expect(new DataView(instructions[0].data.buffer).getBigUint64(4, true)).toBe(10_000_000n);
  });
});
