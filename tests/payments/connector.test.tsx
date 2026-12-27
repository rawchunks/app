// @vitest-environment jsdom
import { cleanup, render, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, keccak256, recoverMessageAddress } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Transaction } from "viem/tempo";

const mock = vi.hoisted(() => ({
  selected: "eip155:8453", button: vi.fn(), autoConnect: vi.fn(), chains: [] as any[],
  inAppWallet: vi.fn((options?: any) => ({ id: "inApp", options })), createWallet: vi.fn((id: string) => ({ id })),
  account: null as any, wallet: null as any, consent: { hasConsented: true, isLoading: false }, disconnect: vi.fn(), disclaimerProps: null as any,
  rpc: { getChainId: vi.fn(), getCode: vi.fn(), readContract: vi.fn(), waitForTransactionReceipt: vi.fn(), sendRawTransaction: vi.fn() },
  transport: vi.fn(), read: vi.fn(), allowance: vi.fn(), send: vi.fn()
}));
vi.mock("viem", async original => {
  const actual = await original<typeof import("viem")>();
  return {
    ...actual, createPublicClient: () => mock.rpc,
    http: (url: string) => custom({ request: request => mock.transport({ ...request, url }) }, { retryCount: 0 })
  };
});
vi.mock("thirdweb", async original => ({ ...await original<typeof import("thirdweb")>(), readContract: mock.read, sendAndConfirmTransaction: mock.send }));
vi.mock("thirdweb/extensions/erc20", async original => ({ ...await original<typeof import("thirdweb/extensions/erc20")>(), allowance: mock.allowance }));
vi.mock("thirdweb/react", () => ({
  ConnectButton: (props: any) => { mock.button(props); return null; }, useActiveAccount: () => mock.account,
  useActiveWallet: () => mock.wallet, useActiveWalletConnectionStatus: () => "disconnected", useConnectModal: () => ({ connect: mock.button, isConnecting: false }), useAutoConnect: mock.autoConnect
}));
vi.mock("thirdweb/wallets", () => ({ inAppWallet: (options?: any) => mock.inAppWallet(options), createWallet: (id: string) => mock.createWallet(id) }));
vi.mock("@/contexts/network", () => ({
  useChain: () => ({
    chains: mock.chains,
    evmChains: mock.chains.filter(chain => chain.namespace === "eip155"),
    solanaChains: mock.chains.filter(chain => chain.namespace === "solana"),
    paymentNetwork: mock.selected,
    selectedNetwork: mock.selected,
    isLoading: false,
    error: null,
    retry: vi.fn(),
    getChainByNetworkId: (id: string) => mock.chains.find(chain => chain.network === id),
  }),
}));
vi.mock("@/hooks/use-address", () => ({ useSelectedUserAddress: () => ({ userAddress: mock.account?.address ?? null, disconnect: mock.disconnect }) }));
vi.mock("@/hooks/use-profile", () => ({ useProfile: () => ({}) }));
vi.mock("@/hooks/use-disclaimer", () => ({ useDisclaimerConsent: () => mock.consent }));
vi.mock("@/components/auth/terms", () => ({ DisclaimerBody: (props: any) => { mock.disclaimerProps = props; return <button type="button" onClick={props.onCancel}>Cancel terms</button>; } }));
vi.mock("@/components/auth/send", () => ({ SendPanel: (props: any) => <div data-testid="send-panel"><button type="button" onClick={props.onBack}>Back to account</button></div> }));
vi.mock("@/components/creator/modal", () => ({ ProfileModal: () => null, subscribeProfileModal: () => () => { } }));
vi.mock("@/components/creator/card", () => ({ CreatorCard: () => null }));
vi.mock("@/components/guide/tour", () => ({ useGuide: () => ({ activePage: "studio", startFlow: vi.fn() }) }));
vi.mock("@/lib/gate", () => ({ useGate: () => ({ request: null, step: null, cancel: vi.fn(), complete: vi.fn() }), unsatisfiedStep: () => null, closeGate: vi.fn() }));
vi.mock("@/hooks/use-session", () => ({
  useSession: () => ({
    credits: { availableAtomics: "0", packs: [] }, creditsEnabled: false,
    creditsLoading: false, creditsError: null, session: { active: false, budgetRemaining: "0" }
  })
}));
vi.mock("@/lib/theme", () => ({ thirdwebTheme: {} }));

import { AccountChip } from "@/components/auth/chip";
import { approveTempoSession, prepareTempoTransaction } from "@/lib/evm/tempo";
import { getSmartAccountAdminWallet } from "@/lib/evm/wallet";
import { getChainObject, setChainRegistry } from "@/lib/chain/registry";
import { getStoredOAuthProfile, rawchunksOAuthBridge, rewriteThirdwebOAuthUrl } from "@/lib/oauth";
import { createSolanaBrowserWallet, isSolanaBrowserAccount } from "@/lib/svm/wallet";

const adminAddress = "0x1111111111111111111111111111111111111111";
const smartAddress = "0x2222222222222222222222222222222222222222";
const ousd = "0x20c0000000000000000000006a37DA5C996874BE";
const spender = "0x3333333333333333333333333333333333333333";
function approvalInput() {
  const admin = { address: adminAddress, signTransaction: vi.fn(), signMessage: vi.fn().mockResolvedValue(`0x${"11".repeat(64)}1b`) };
  return {
    chain: { id: 42431, rpc: "https://rpc.test" }, admin: admin as any,
    adminWallet: { getAccount: () => admin } as any, accountAddress: smartAddress, asset: ousd, spender,
    amount: 1_000_000n, assertCurrent: vi.fn()
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.account = null;
  mock.wallet = null;
  mock.consent = { hasConsented: true, isLoading: false };
  mock.disclaimerProps = null;
  mock.button.mockResolvedValue(undefined);
  mock.rpc.getChainId.mockResolvedValue(42431); mock.rpc.getCode.mockReset().mockResolvedValue("0x01");
  mock.rpc.readContract.mockReset().mockResolvedValue(0n);
  mock.transport.mockReset();
  mock.read.mockImplementation(async input => input.method.includes("getAddress") ? smartAddress : true);
  mock.allowance.mockReset().mockResolvedValueOnce(0n).mockResolvedValue(1_000_000n);
  mock.send.mockResolvedValue({ status: "success" });
  mock.rpc.sendRawTransaction.mockResolvedValue(`0x${"ab".repeat(32)}`);
});

afterEach(cleanup);
test("payment selection including Tempo does not change the account login chain; API refresh updates its fields", () => {
  mock.chains = [8453, 84532, 42431].map(id => ({
    network: `eip155:${id}`, namespace: "eip155", name: `Chain ${id}`,
    rpcUrl: `https://rpc.test/${id}`, explorer: `https://explorer.test/${id}`, assetAddress: "0x1111111111111111111111111111111111111111", asset: "USDC", decimals: 6, schemes: ["upto"]
  }));
  mock.selected = "eip155:8453";
  setChainRegistry(mock.chains);
  const result = render(<AccountChip />);
  fireEvent.click(screen.getByRole("button", { name: "LOGIN" }));
  const initial = mock.button.mock.calls.at(-1)![0];
  expect(initial.chain.id).toBe(8453);
  expect(initial.chain.rpc).toBe("https://rpc.test/8453");
  expect(initial.accountAbstraction).toBeUndefined();
  expect(mock.autoConnect.mock.calls.at(-1)![0].accountAbstraction).toBeUndefined();
  expect(mock.inAppWallet.mock.calls.at(-1)![0].executionMode).toEqual({
    mode: "EIP4337",
    smartAccount: { chain: initial.chain, sponsorGas: true },
  });
  mock.selected = "eip155:42431";
  result.rerender(<AccountChip />);
  fireEvent.click(screen.getByRole("button", { name: "LOGIN" }));
  expect(mock.button.mock.calls.at(-1)![0].chain).toBe(initial.chain);
  expect(mock.autoConnect.mock.calls.at(-1)![0].chain).toBe(initial.chain);
  expect(mock.inAppWallet.mock.calls.at(-1)![0].executionMode.smartAccount.chain).toBe(initial.chain);
  expect(getChainObject(42431)).toMatchObject({ id: 42431, rpc: "https://rpc.test/42431", blockExplorers: [{ url: "https://explorer.test/42431" }] });
  mock.chains = mock.chains.map(c => c.network === "eip155:8453" ? { ...c, rpcUrl: "https://new.rpc" } : c);
  setChainRegistry(mock.chains);
  result.rerender(<AccountChip />);
  fireEvent.click(screen.getByRole("button", { name: "LOGIN" }));
  expect(mock.button.mock.calls.at(-1)![0].chain).toMatchObject({ id: 8453, rpc: "https://new.rpc" });
  expect(mock.inAppWallet.mock.calls.at(-1)![0].executionMode.smartAccount.chain).toMatchObject({ id: 8453, rpc: "https://new.rpc" });
});

test("AccountChip defers useAutoConnect until chains resolve and latches the login chain without defaultNetwork", () => {
  mock.chains = [];
  mock.selected = "";
  const view = render(<AccountChip />);
  expect(mock.autoConnect).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Loading wallet" })).toBeDefined();

  mock.chains = [84532, 42431].map(id => ({
    network: `eip155:${id}`, namespace: "eip155", name: `Chain ${id}`, isTestnet: true,
    rpcUrl: `https://rpc.test/${id}`, explorer: `https://explorer.test/${id}`,
    assetAddress: "0x1111111111111111111111111111111111111111", asset: "USDC", decimals: 6, schemes: ["upto"],
  }));
  mock.selected = "eip155:84532";
  setChainRegistry(mock.chains);
  view.rerender(<AccountChip />);
  expect(mock.autoConnect).toHaveBeenCalled();
  expect(mock.autoConnect.mock.calls.at(-1)![0].chain).toMatchObject({ id: 84532, rpc: "https://rpc.test/84532" });
  fireEvent.click(screen.getByRole("button", { name: "LOGIN" }));
  expect(mock.button.mock.calls.at(-1)![0].chain).toMatchObject({ id: 84532 });
});

test("getSmartAccountAdminWallet keeps enclave admin for inApp smart accounts and returns undefined for browser EOA wallets", () => {
  const adminAcc = { address: adminAddress } as any;
  const smartAcc = { address: smartAddress } as any;
  const inApp = { id: "inApp", getAccount: () => smartAcc, getAdminAccount: () => adminAcc } as any;
  expect(getSmartAccountAdminWallet(inApp, smartAcc, undefined)?.getAccount()).toBe(adminAcc);

  const metamaskEoa = { id: "io.metamask", getAccount: () => adminAcc, getAdminAccount: () => undefined } as any;
  // Thirdweb's useAdminWallet() returns activeWallet itself when getAdminAccount() is undefined.
  expect(getSmartAccountAdminWallet(metamaskEoa, adminAcc, metamaskEoa)).toBeUndefined();
});

test("Phantom, Solflare, and Backpack connect via their native Solana provider with Base58 addresses and never touch window.phantom.ethereum", async () => {
  mock.chains = [{ network: "eip155:8453", namespace: "eip155", name: "Base", rpcUrl: "https://rpc.test/8453", explorer: "https://explorer.test/8453", assetAddress: "0x1111111111111111111111111111111111111111", asset: "USDC", decimals: 6, schemes: ["upto"] }];
  setChainRegistry(mock.chains);
  render(<AccountChip />);
  fireEvent.click(screen.getByRole("button", { name: "LOGIN" }));
  const modalArgs = mock.button.mock.calls.at(-1)![0];
  const walletIds = modalArgs.wallets.map((w: any) => w.id);
  expect(walletIds).toContain("app.phantom");
  expect(walletIds).toContain("com.solflare");
  expect(walletIds).toContain("app.backpack");
  // Ensure Thirdweb's EVM createWallet was NOT called for Solana wallets
  const evmCreatedIds = mock.createWallet.mock.calls.map(c => c[0]);
  expect(evmCreatedIds).not.toContain("app.phantom");
  expect(evmCreatedIds).not.toContain("com.solflare");
  expect(evmCreatedIds).not.toContain("app.backpack");

  const solanaAddress = "J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz";
  const ethereumRequest = vi.fn(() => { throw new Error("window.phantom.ethereum must never be called"); });
  const solanaConnect = vi.fn().mockResolvedValue({ publicKey: { toBase58: () => solanaAddress, toString: () => solanaAddress } });
  const solanaSignMessage = vi.fn().mockResolvedValue({ signature: new Uint8Array(64).fill(0xab) });
  (window as any).phantom = {
    ethereum: { request: ethereumRequest },
    solana: {
      isPhantom: true,
      connect: solanaConnect,
      signMessage: solanaSignMessage,
      disconnect: vi.fn(),
    },
  };

  try {
    const phantomWallet = createSolanaBrowserWallet("app.phantom");
    const account = await phantomWallet.connect({ client: {} as any });
    expect(ethereumRequest).not.toHaveBeenCalled();
    expect(solanaConnect).toHaveBeenCalledOnce();
    expect(account.address).toBe(solanaAddress);
    expect(account.address.startsWith("0x")).toBe(false);
    expect(isSolanaBrowserAccount(account)).toBe(true);

    const sig = await account.signMessage({ message: "Sign Rawchunks consent" });
    expect(solanaSignMessage).toHaveBeenCalledOnce();
    expect(sig).toBe(`0x${"ab".repeat(64)}`);
  } finally {
    delete (window as any).phantom;
  }
});

test("new user without recorded consent automatically sees compulsory Generation Terms and must sign or disconnect", () => {
  mock.chains = [{ network: "eip155:8453", namespace: "eip155", name: "Base", rpcUrl: "https://rpc.test/8453", explorer: "https://explorer.test/8453", assetAddress: "0x1111111111111111111111111111111111111111", asset: "USDC", decimals: 6, schemes: ["upto"] }];
  setChainRegistry(mock.chains);
  mock.account = { address: smartAddress };
  mock.consent = { hasConsented: false, isLoading: false };

  const view = render(<AccountChip />);
  expect(screen.getByRole("dialog")).toBeDefined();
  expect(screen.getByText("GENERATION TERMS")).toBeDefined();
  expect(mock.disclaimerProps?.compulsory).toBe(true);
  expect(mock.disclaimerProps?.readOnly).toBe(false);

  // Non-dismissible compulsory modal hides Close button and ignores Escape & backdrop clicks
  expect(screen.queryByRole("button", { name: "Close modal" })).toBeNull();
  const overlay = document.querySelector(".modal-overlay");
  expect(overlay).not.toBeNull();
  fireEvent.click(overlay!);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeDefined();
  expect(screen.getByText("GENERATION TERMS")).toBeDefined();

  // Clicking cancel/disconnect while compulsory disconnects the account
  fireEvent.click(screen.getByRole("button", { name: "Cancel terms" }));
  expect(mock.disconnect).toHaveBeenCalledOnce();

  // Once consent is recorded, the forced modal closes automatically
  mock.consent = { hasConsented: true, isLoading: false };
  view.rerender(<AccountChip />);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("OAuth bridge rewrites Thirdweb social login popups to Rawchunks backend OAuth endpoints and forwards authResult", () => {
  for (const provider of ["google", "github", "discord", "x", "telegram"] as const) {
    const rewritten = String(
      rewriteThirdwebOAuthUrl(`https://embedded-wallet.thirdweb.com/api/2024-05-05/login/${provider}?clientId=test_client`)
    );
    expect(rewritten).toContain(`/api/oauth/${provider}/start?clientId=test_client`);
  }

  rawchunksOAuthBridge();
  const received: MessageEvent[] = [];
  const handler = (e: MessageEvent) => {
    if (e.origin === "https://embedded-wallet.thirdweb.com") received.push(e);
  };
  window.addEventListener("message", handler);
  try {
    // Forged/untrusted origin must be ignored
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example",
        data: {
          source: "rawchunks-oauth",
          eventType: "oauthSuccessResult",
          authResult: { storedToken: { cookieString: "forged" } },
        },
      })
    );
    expect(received).toHaveLength(0);

    // Trusted API origin is accepted
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://api.rawchunks.space",
        data: {
          source: "rawchunks-oauth",
          eventType: "oauthSuccessResult",
          authResult: { storedToken: { cookieString: "test_cookie" } },
          socialProfile: {
            platform: "discord",
            providerId: "discord:12345",
            providerUserId: "12345",
            handle: "@rawchunks",
            url: "https://discord.com/users/12345",
            authIdentifier: "auth_id_123",
          },
        },
      })
    );
    expect(received).toHaveLength(1);
    expect(received[0].data).toEqual({
      eventType: "oauthSuccessResult",
      authResult: { storedToken: { cookieString: "test_cookie" } },
      errorString: undefined,
    });
    expect(getStoredOAuthProfile("discord")?.handle).toBe("@rawchunks");
  } finally {
    window.removeEventListener("message", handler);
  }
});

test("Tempo approval keeps the smart account as token owner and signs an EntryPoint operation", async () => {
  const input = approvalInput();
  await approveTempoSession(input);
  const { encode } = await import("thirdweb");
  const transaction = mock.send.mock.calls[0][0].transaction;
  const decoded = decodeFunctionData({ abi: entryPoint06Abi, data: await encode(transaction) });
  expect(decoded.functionName).toBe("handleOps");
  const op = (decoded.args as any)[0][0];
  expect(op.sender.toLowerCase()).toBe(smartAddress);
  expect(op.initCode).toBe("0x");
  expect(op.maxFeePerGas).toBe(0n);
  const inner = encodeFunctionData({ abi: parseAbi(["function approve(address,uint256) returns(bool)"]), functionName: "approve", args: [spender, 1_000_000n] });
  expect(op.callData).toBe(encodeFunctionData({ abi: parseAbi(["function execute(address,uint256,bytes)"]), functionName: "execute", args: [ousd, 0n, inner] }));
  expect(mock.allowance).toHaveBeenCalledWith(expect.objectContaining({ owner: smartAddress, spender }));
  expect(input.admin.signTransaction).not.toHaveBeenCalled();
});

test("an existing Tempo account with sufficient allowance needs no operation", async () => {
  mock.allowance.mockReset().mockResolvedValue(1_000_000n);
  const input = approvalInput();
  await approveTempoSession(input);
  expect(input.admin.signMessage).not.toHaveBeenCalled();
  expect(mock.send).not.toHaveBeenCalled();
});

test("Tempo rejects missing infrastructure, a different derived address, and a non-admin before signing", async () => {
  mock.rpc.getCode.mockResolvedValueOnce("0x");
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("not deployed");
  mock.rpc.getCode.mockResolvedValueOnce("0x01").mockResolvedValueOnce("0x");
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("EntryPoint");
  mock.read.mockResolvedValueOnce(spender);
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("universal EVM address");
  mock.read.mockResolvedValueOnce(smartAddress).mockResolvedValueOnce(false);
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("not an admin");
  expect(mock.send).not.toHaveBeenCalled();
});

test("Tempo stops on scope changes, reverts, and an allowance that was not applied", async () => {
  const input = approvalInput();
  input.assertCurrent.mockImplementationOnce(() => { }).mockImplementationOnce(() => { throw new Error("selection changed"); });
  await expect(approveTempoSession(input)).rejects.toThrow("selection changed");
  expect(mock.send).not.toHaveBeenCalled();
  mock.send.mockResolvedValueOnce({ status: "reverted" });
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("reverted");
  mock.allowance.mockReset().mockResolvedValue(0n);
  await expect(approveTempoSession(approvalInput())).rejects.toThrow("not applied");
});

test("Tempo stops if selection or admin changes while the operation is signed", async () => {
  const input = approvalInput();
  let current = true;
  input.assertCurrent.mockImplementation(() => { if (!current) throw new Error("selection changed"); });
  input.admin.signMessage.mockImplementationOnce(async () => { current = false; return "0x"; });
  await expect(approveTempoSession(input)).rejects.toThrow("selection changed");
  expect(mock.send).not.toHaveBeenCalled();
  mock.allowance.mockReset().mockResolvedValue(0n);
  const changed = approvalInput();
  changed.admin.signMessage.mockImplementationOnce(async () => { changed.adminWallet.getAccount = () => ({ address: spender }); return "0x"; });
  await expect(approveTempoSession(changed)).rejects.toThrow("admin signer changed");
  expect(mock.send).not.toHaveBeenCalled();
});

test.each([
  ["mintSong", "function mintSong(uint256,uint256,uint256,bool,string) returns (uint256)", [10n, 1_000_000n, 100_000n, true, "ipfs://song"]],
  ["remixSong", "function remixSong(uint256,(uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice),string) returns (uint256)", [7n, { licenseAmount: 0n, licensePrice: 0n, streamPrice: 100_000n }, "ipfs://remix"]],
  ["buyLicense", "function buyLicense(uint256)", [7n]],
  ["approve", "function approve(address,uint256) returns (bool)", [spender, 1_000_000n]],
])("Tempo %s preserves contract calldata in an admin-signed smart-account operation", async (_name, method, params) => {
  const { getContract, prepareContractCall, encode } = await import("thirdweb");
  const signer = privateKeyToAccount(generatePrivateKey());
  const input = approvalInput();
  input.admin.address = signer.address;
  input.admin.signMessage = vi.fn(options => {
    expect(options.message.raw).toBeInstanceOf(Uint8Array);
    return signer.signMessage(options);
  });
  const original = prepareContractCall({
    contract: getContract({
      client: (await import("@/lib/chain/client")).thirdwebClient,
      chain: input.chain, address: spender
    }), method, params
  } as any);
  const prepared = await prepareTempoTransaction(input, original);
  const decoded = decodeFunctionData({ abi: entryPoint06Abi, data: await encode(prepared.transaction) });
  const op = (decoded.args as any)[0][0];
  const expected = encodeFunctionData({
    abi: parseAbi(["function execute(address,uint256,bytes)"]), functionName: "execute",
    args: [spender, 0n, await encode(original)]
  });
  expect(op.callData).toBe(expected);
  expect(op.initCode).toBe("0x");
  const hash = getUserOperationHash({
    chainId: 42431, entryPointAddress: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
    entryPointVersion: "0.6", userOperation: op
  });
  expect(await recoverMessageAddress({ message: { raw: hash }, signature: op.signature })).toBe(signer.address);
  expect(input.admin.signTransaction).not.toHaveBeenCalled();
});

test.each(["new", "existing", "operation failure", "missing event", "wrong event address", "sponsor failure", "selection during sponsor", "another RPC chain"])(
  "an unfunded login uses a sponsored smart-account operation: %s", async scenario => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const sponsor = privateKeyToAccount(generatePrivateKey());
    const input = approvalInput();
    input.admin.address = signer.address;
    input.admin.signMessage = vi.fn(options => signer.signMessage(options));
    input.admin.signTransaction = vi.fn(() => { throw new Error("login wallet has no gas funds"); });
    mock.rpc.getCode.mockImplementation(async ({ address }) => scenario !== "existing" && address.toLowerCase() === smartAddress ? "0x" : "0x01");
    mock.allowance.mockReset().mockResolvedValueOnce(scenario === "existing" ? 0n : 1_000_000n).mockResolvedValue(1_000_000n);
    mock.rpc.readContract.mockResolvedValue(0n);
    mock.send.mockImplementation(async ({ account, transaction }) => {
      const { encode } = await import("thirdweb");
      await account.sendTransaction({ chainId: 42431, to: transaction.to, data: await encode(transaction) });
      return { status: "success" };
    });
    let broadcast: any;
    let current = true;
    input.assertCurrent.mockImplementation(() => { if (!current) throw new Error("selection changed"); });
    mock.transport.mockImplementation(async ({ method, params, url }) => {
      if (method === "eth_fillTransaction") {
        expect(url).toBe("https://sponsor.moderato.tempo.xyz");
        if (scenario === "sponsor failure") throw new Error("sponsorship unavailable");
        if (scenario === "selection during sponsor") current = false;
        return {
          tx: {
            ...params[0], type: "0x76", chainId: scenario === "another RPC chain" ? "0x1" : "0xa5bf", nonce: "0x0",
            gas: "0xb71b00", maxFeePerGas: "0x47868c01", maxPriorityFeePerGas: "0x1", feePayerSignature: null,
            calls: [{ to: params[0].to, data: params[0].data, value: "0x0" }]
          }
        };
      }
      if (method === "eth_signRawTransaction") {
        expect(url).toBe("https://sponsor.moderato.tempo.xyz");
        const tx = Transaction.deserialize(params[0]);
        return signer.signTransaction({ ...tx, feePayer: sponsor } as any, { serializer: Transaction.serialize });
      }
      if (method === "eth_sendRawTransaction") {
        expect(url).toBe(input.chain.rpc);
        broadcast = Transaction.deserialize(params[0]);
        if (!broadcast.feePayerSignature) throw new Error("unsponsored transaction");
        return keccak256(params[0]);
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    });
    mock.rpc.waitForTransactionReceipt.mockImplementation(async ({ hash }) => {
      const decoded = decodeFunctionData({ abi: entryPoint06Abi, data: broadcast.calls[0].data });
      expect(decoded.functionName).toBe("handleOps");
      const op = (decoded.args as any)[0][0];
      const userOpHash = getUserOperationHash({
        chainId: 42431, entryPointAddress: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
        entryPointVersion: "0.6", userOperation: op
      });
      expect(await recoverMessageAddress({ message: { raw: userOpHash }, signature: op.signature })).toBe(signer.address);
      expect(op.sender.toLowerCase()).toBe(smartAddress);
      expect(op.maxFeePerGas).toBe(0n);
      expect(op.initCode.toLowerCase()).toBe(scenario === "existing" ? "0x" : "0x85e23b94e7f5e9cc1ff78bce78cfb15b81f0df00" + encodeFunctionData({
        abi: parseAbi(["function createAccount(address,bytes) returns(address)"]), functionName: "createAccount", args: [signer.address, "0x"]
      }).slice(2).toLowerCase());
      const executed = decodeFunctionData({ abi: parseAbi(["function execute(address,uint256,bytes)"]), data: op.callData });
      expect(executed.args?.[0].toLowerCase()).toBe(ousd.toLowerCase());
      expect(executed.args?.[2]).toBe(encodeFunctionData({
        abi: parseAbi(["function approve(address,uint256) returns(bool)"]),
        functionName: "approve", args: [spender, 1_000_000n]
      }));
      return {
        transactionHash: hash, status: "success", logs: scenario === "missing event" ? [] : [{
          address: scenario === "wrong event address" ? spender : "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
          topics: encodeEventTopics({ abi: entryPoint06Abi, eventName: "UserOperationEvent", args: { userOpHash, sender: op.sender, paymaster: "0x0000000000000000000000000000000000000000" } }),
          data: encodeAbiParameters(parseAbi(["function result(uint256 nonce,bool success,uint256 cost,uint256 gas)"])[0].inputs,
            [op.nonce, scenario !== "operation failure", 0n, 500_000n])
        }]
      };
    });
    if (["operation failure", "missing event", "wrong event address"].includes(scenario)) {
      await expect(approveTempoSession(input)).rejects.toThrow("smart-account operation failed");
      return;
    }
    if (["sponsor failure", "selection during sponsor", "another RPC chain"].includes(scenario)) {
      await expect(approveTempoSession(input)).rejects.toThrow();
      expect(broadcast).toBeUndefined();
      return;
    }
    await approveTempoSession(input);
    expect(broadcast.calls[0].to.toLowerCase()).toBe("0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789");
    expect(input.admin.signTransaction).not.toHaveBeenCalled();
    expect(input.admin.signMessage).toHaveBeenCalledOnce();
  });

test("AccountChip exposes inline Send beside Copy only for embedded wallets on Base and Solana and transitions inside the same modal", () => {
  mock.chains = [
    { network: "eip155:8453", namespace: "eip155", name: "Base", isTestnet: false, rpcUrl: "https://rpc.test/8453", explorer: "https://basescan.org", assetAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", asset: "USDC", decimals: 6, schemes: ["upto"] },
    { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", namespace: "solana", name: "Solana", isTestnet: false, rpcUrl: "https://rpc.test/sol", explorer: "https://solscan.io", assetAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", asset: "USDC", decimals: 6, schemes: ["upto"] },
    { network: "eip155:42431", namespace: "eip155", name: "Tempo Moderato", isTestnet: true, rpcUrl: "https://rpc.test/42431", explorer: "https://explore.tempo.xyz", assetAddress: ousd, asset: "oUSD", decimals: 6, schemes: ["upto"] },
  ];
  setChainRegistry(mock.chains);
  mock.account = { address: smartAddress };
  mock.wallet = { id: "inApp", disconnect: vi.fn() };
  mock.selected = "eip155:8453";

  const view = render(<AccountChip />);
  fireEvent.click(screen.getByRole("button", { name: /Account /i }));
  expect(screen.getByText("ACCOUNT")).toBeDefined();
  const sendButton = screen.getByRole("button", { name: "Send" });
  expect(sendButton).toBeDefined();

  // Transitions in-place inside the same modal
  fireEvent.click(sendButton);
  expect(screen.getByText("SEND")).toBeDefined();
  expect(screen.getByTestId("send-panel")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Back to account" }));
  expect(screen.getByText("ACCOUNT")).toBeDefined();

  // Also available on Solana Mainnet / Devnet for embedded wallets
  mock.selected = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  view.rerender(<AccountChip />);
  expect(screen.getByRole("button", { name: "Send" })).toBeDefined();

  // Omitted on Tempo Moderato
  mock.selected = "eip155:42431";
  view.rerender(<AccountChip />);
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

  // Omitted for external wallets even on Base
  mock.selected = "eip155:8453";
  mock.wallet = { id: "io.metamask", disconnect: vi.fn() };
  view.rerender(<AccountChip />);
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

  mock.wallet = { id: "app.phantom", disconnect: vi.fn() };
  view.rerender(<AccountChip />);
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
});
