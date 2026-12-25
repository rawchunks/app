import { beforeEach, describe, expect, test, vi } from "vitest";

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

const BASE_MAINNET = "eip155:8453" as const;
const BASE_SEPOLIA = "eip155:84532" as const;
const SENDER_EVM = "0x2222222222222222222222222222222222222222";
const RECIPIENT_EVM = "0x4444444444444444444444444444444444444444";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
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
