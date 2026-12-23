// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";

const mock = vi.hoisted(() => ({
  network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  wallet: "J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz",
  admin: "0x1111111111111111111111111111111111111111",
  smart: "0x2222222222222222222222222222222222222222",
  activate: vi.fn(), sign: vi.fn(), capture: vi.fn(), guard: vi.fn(), deployment: vi.fn(),
  mint: vi.fn(), remix: vi.fn(), buy: vi.fn(), refetch: vi.fn(), invalidate: vi.fn(), error: vi.fn(), success: vi.fn(),
  songs: new Map<string, any>(), minted: false, tempo: vi.fn(), send: vi.fn(), simulate: vi.fn(), contractRead: vi.fn(),
  sendTransaction: vi.fn(), receipt: vi.fn(), upload: vi.fn(), patches: [] as Array<{ id: string; body: any }>,
}));
vi.mock("thirdweb/react", () => ({ useActiveAccount: () => ({ address: mock.smart }), useAdminWallet: () => ({ getAccount: () => ({ address: mock.admin }) }) }));
vi.mock("thirdweb", async original => ({ ...await original<typeof import("thirdweb")>(),
  readContract: mock.contractRead, simulateTransaction: mock.simulate, sendAndConfirmTransaction: mock.send,
  sendTransaction: mock.sendTransaction, waitForReceipt: mock.receipt }));
vi.mock("@/lib/evm/tempo", () => ({ prepareTempoTransaction: mock.tempo }));
vi.mock("@/hooks/use-address", () => ({ useSelectedUserAddress: () => ({ userAddress: mock.wallet, svmAddress: mock.wallet,
  evmAddress: mock.smart, paymentNetwork: mock.network, captureSolanaOperation: mock.capture, assertCurrent: mock.guard }) }));
vi.mock("@/lib/chain/client", () => ({ thirdwebClient: { clientId: "test" } }));
vi.mock("@/lib/chain/registry", () => ({ isEvmNetwork: (network: string) => network.startsWith("eip155:"),
  isMainnet: (network?: string) => network ? (network === "eip155:8453" || network === "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") : false,
  isTestnet: (network?: string) => network ? (network !== "eip155:8453" && network !== "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") : true,
  getEvmChainObject: () => ({ id: 42431, rpc: "https://rpc.test" }),
  getNetworkRpcUrl: () => "https://rpc.test" }));
vi.mock("@/lib/evm/contracts", async original => ({ ...await original<typeof import("@/lib/evm/contracts")>(), requireEvmDeployment: vi.fn() }));
vi.mock("@/lib/svm/programs", () => ({ requireSolanaDeployment: mock.deployment,
  relaySolanaMintSong: mock.mint, relaySolanaRemixSong: mock.remix, relaySolanaBuyLicense: mock.buy,
  fetchSolanaFactoryConfig: async () => ({ totalSongs: mock.minted ? 1n : 0n }),
  fetchSolanaSong: async () => { const song = mock.songs.get("song"); return { creator: mock.wallet, metadataUri: "ipfs://cid",
    isRemix: Boolean(song.source || song.is_remix), parentSongId: (song.source || song.is_remix) ? 7n : 0n }; }, fetchSolanaHasLicense: vi.fn() }));
vi.mock("@/lib/api/ipfs", () => ({ uploadSongMetadata: (...args: any[]) => mock.upload(...args), fetchFromIpfs: vi.fn() }));
vi.mock("@/lib/store", () => ({ store: { updateSong: vi.fn() } }));
vi.mock("@/lib/api/client", () => ({ api: { fetch: async (path: string, input: any) => {
  if (input?.method === "POST" && path.endsWith("/remix")) {
    const id = path.split("/").at(-2)!;
    const source = mock.songs.get(id);
    if (!source) return new Response(JSON.stringify({ error: "Song not found" }), { status: 404 });
    return new Response(JSON.stringify({ ...source, id: `remix-${id}`, source: id, is_remix: true }));
  }
  const id = path.split("/").at(-1)!;
  const song = mock.songs.get(id);
  if (input?.method === "PATCH") { const patch = JSON.parse(input.body); mock.patches.push({ id, body: patch }); const updated = { ...song, ...patch }; mock.songs.set(id, updated); return new Response(JSON.stringify(updated)); }
  if (!song) return new Response(JSON.stringify({ error: "Song not found" }), { status: 404 });
  return new Response(JSON.stringify({ song }));
} } }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mock.invalidate, setQueriesData: vi.fn() }), useQueries: () => [],
  useQuery: (options: any) => options.queryKey[0] === "license" ? { refetch: mock.refetch } : {} }));
vi.mock("sonner", () => ({ toast: { error: mock.error, success: mock.success } }));

import { readPendingMint, useMint } from "@/hooks/use-mint";
import { useLicense } from "@/hooks/use-license";
import { usePublic } from "@/hooks/use-public";

beforeEach(() => {
  vi.resetAllMocks(); localStorage.clear(); mock.songs.clear(); mock.minted = false; mock.patches.length = 0;
  mock.upload.mockResolvedValue("cid");
  mock.network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, run: () => unknown) => run() } });
  mock.songs.set("song", { id: "song", title: "Song", creator: mock.wallet, licenses: 10, license_price: 1, stream_price: 0.1 });
  mock.activate.mockResolvedValue(null); mock.sign.mockResolvedValue("signature"); mock.deployment.mockResolvedValue(undefined);
  mock.capture.mockImplementation(() => ({ chain: { network: mock.network, rpcUrl: "https://captured.rpc" },
    walletAddress: mock.wallet, signerAddress: mock.admin, activate: mock.activate, signMessage: mock.sign, assertCurrent: mock.guard }));
  mock.mint.mockImplementation(async input => { await input.signMessage(new Uint8Array([1])); mock.minted = true; return { songId: 1n, signature: "mint" }; });
  mock.remix.mockImplementation(async input => { await input.signMessage(new Uint8Array([2])); mock.minted = true; return { remixSongId: 1n, signature: "remix" }; });
  mock.buy.mockImplementation(async input => { await input.signMessage(new Uint8Array([3])); return { signature: "buy" }; });
  mock.refetch.mockResolvedValueOnce({ data: { owned: false, available: true, remaining: 10n, price: 1_000_000n } })
    .mockResolvedValue({ data: { owned: true } });
});
afterEach(() => cleanup());

test.each([false, true])("%s remix: mint preflight checks deployment and activates before admin signing", async remix => {
  if (remix) {
    mock.songs.get("song").source = "original";
    mock.songs.set("original", { id: "original", chain_song_id: "7", network: mock.network });
  }
  const hook = renderHook(useMint);
  let result: any;
  await act(async () => { result = await hook.result.current.ensure(mock.songs.get("song")); });
  const relay = remix ? mock.remix : mock.mint;
  expect(mock.deployment).toHaveBeenCalledWith({ network: mock.network, rpcUrl: "https://captured.rpc" }, remix ? ["Factory", "Remix", "Royalties"] : ["Factory"]);
  expect(mock.deployment.mock.invocationCallOrder[0]).toBeLessThan(mock.activate.mock.invocationCallOrder[0]);
  expect(mock.activate.mock.invocationCallOrder[0]).toBeLessThan(relay.mock.invocationCallOrder[0]);
  expect(relay.mock.calls[0][0]).toMatchObject({ selectedSvmAddress: mock.wallet, evmSignerAddress: mock.admin, rpcUrl: "https://captured.rpc", signMessage: mock.sign });
  expect(result.chain_song_id).toBe("1");
  expect(localStorage.getItem("mint:song")).toBeNull();
});

test.each(["deployment", "activation"])("%s failure leaves mint unsubmitted and retryable", async failure => {
  (failure === "deployment" ? mock.deployment : mock.activate).mockRejectedValueOnce(new Error(failure));
  const hook = renderHook(useMint);
  await act(async () => { await expect(hook.result.current.ensure(mock.songs.get("song"))).rejects.toThrow(failure); });
  expect(JSON.parse(localStorage.getItem("mint:song")!).submitted).toBe(false);
  expect(mock.mint).not.toHaveBeenCalled();
  expect(mock.sign).not.toHaveBeenCalled();
  await act(async () => { await hook.result.current.ensure(mock.songs.get("song")); });
  expect(mock.mint).toHaveBeenCalledOnce();
});

test("license purchase checks deployment, activates and signs with the admin account", async () => {
  const song = { ...mock.songs.get("song"), network: mock.network, chain_song_id: "1", metadata_cid: "cid" };
  const hook = renderHook(() => useLicense(song, undefined, false));
  await act(async () => { await hook.result.current.buy(); });
  expect(mock.deployment.mock.invocationCallOrder[0]).toBeLessThan(mock.activate.mock.invocationCallOrder[0]);
  expect(mock.activate.mock.invocationCallOrder[0]).toBeLessThan(mock.buy.mock.invocationCallOrder[0]);
  expect(mock.buy.mock.calls[0][0]).toMatchObject({ selectedSvmAddress: mock.wallet, evmSignerAddress: mock.admin, signMessage: mock.sign, rpcUrl: "https://captured.rpc" });
  expect(mock.success).toHaveBeenCalledWith("License purchased. You can remix this song from Workspace.");
});

test("useLicense remix opens the created remix across linked networks without gating on paymentNetwork", async () => {
  mock.network = "eip155:42431";
  mock.refetch.mockReset().mockResolvedValue({ data: { owned: true, available: true, remaining: 9n, price: 1_000_000n } });
  const song = { ...mock.songs.get("song"), network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", chain_song_id: "1", metadata_cid: "cid" };
  const onEditSong = vi.fn();
  const hook = renderHook(() => useLicense(song, onEditSong, false, false));
  await act(async () => { await hook.result.current.remix(); });
  expect(mock.error).not.toHaveBeenCalled();
  expect(onEditSong).toHaveBeenCalledWith(expect.objectContaining({ id: "remix-song", source: "song", is_remix: true }));
});

test("license readiness and deployment errors stay in the purchase error handling and prevent signing", async () => {
  const song = { ...mock.songs.get("song"), network: mock.network, chain_song_id: "1", metadata_cid: "cid" };
  const hook = renderHook(() => useLicense(song, undefined, false));
  mock.capture.mockImplementationOnce(() => { throw new Error("signer unavailable"); });
  await act(async () => { await hook.result.current.buy(); });
  expect(mock.error).toHaveBeenLastCalledWith("signer unavailable");
  expect(hook.result.current.pending).toBe(false);
  mock.deployment.mockRejectedValueOnce(new Error("program missing"));
  await act(async () => { await hook.result.current.buy(); });
  expect(mock.error).toHaveBeenLastCalledWith("program missing");
  expect(mock.sign).not.toHaveBeenCalled();
  expect(mock.buy).not.toHaveBeenCalled();
});

test("Tempo license approval and purchase use the admin execution path while preserving the smart-account allowance owner", async () => {
  const chain = { id: 42431, rpc: "https://rpc.test" };
  mock.network = "eip155:42431";
  mock.contractRead.mockResolvedValueOnce("0x4444444444444444444444444444444444444444").mockResolvedValueOnce(0n);
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  mock.send.mockResolvedValue({ status: "success" });
  const song = { ...mock.songs.get("song"), creator: mock.smart, network: mock.network, chain_song_id: "1", metadata_cid: "cid" };
  const hook = renderHook(() => useLicense(song, undefined, false));
  await act(async () => { await hook.result.current.buy(); });
  expect(mock.success).toHaveBeenCalledOnce();
  expect(mock.contractRead.mock.calls[1][0].params[0]).toBe(mock.smart);
  expect(mock.tempo).toHaveBeenCalledTimes(2);
  expect(mock.tempo.mock.calls[0][0]).toMatchObject({ accountAddress: mock.smart, admin: { address: mock.admin }, chain });
  expect(mock.send.mock.calls.map(([input]) => input.account.address)).toEqual([mock.admin, mock.admin]);
});

test.each([false, true])("Tempo mint (remix: %s) sends with the admin and records the smart account as creator", async remix => {
  const { encode } = await import("thirdweb");
  mock.network = "eip155:42431";
  mock.songs.get("song").creator = mock.smart;
  if (remix) {
    mock.songs.get("song").source = "original";
    mock.songs.set("original", { id: "original", chain_song_id: "7", network: mock.network });
  }
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid", isRemix: remix, parentSongId: remix ? 7n : 0n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  const hash = `0x${"ab".repeat(32)}`;
  mock.sendTransaction.mockResolvedValue({ transactionHash: hash });
  mock.receipt.mockResolvedValue({ status: "success", logs: [{
    address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
    topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
      eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
      [remix ? 0n : 10n, remix ? 0n : 1_000_000n, 100_000n, true, "ipfs://cid"]),
  }] });
  const hook = renderHook(useMint);
  let result: any;
  await act(async () => { result = await hook.result.current.ensure(mock.songs.get("song")); });
  expect(result).toMatchObject({ chain_song_id: "1", creator: mock.smart, network: "eip155:42431", tx_hash: hash });
  expect(localStorage.getItem("mint:song")).toBeNull();
  expect(mock.tempo).toHaveBeenCalledOnce();
  const [input, transaction] = mock.tempo.mock.calls[0];
  expect(input).toMatchObject({ accountAddress: mock.smart, admin: { address: mock.admin } });
  const decoded = decodeFunctionData({ abi: parseAbi([
    "function mintSong(uint256,uint256,uint256,bool,string) returns(uint256)",
    "function remixSong(uint256,(uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice),string) returns(uint256)",
  ]), data: await encode(transaction) });
  expect(decoded.functionName).toBe(remix ? "remixSong" : "mintSong");
  expect(decoded.args).toEqual(remix ? [7n, { licenseAmount: 0n, licensePrice: 0n, streamPrice: 100_000n }, "ipfs://cid"]
    : [10n, 1_000_000n, 100_000n, true, "ipfs://cid"]);
  expect(mock.simulate.mock.calls[0][0].account.address).toBe(mock.admin);
  expect(mock.sendTransaction.mock.calls[0][0].account.address).toBe(mock.admin);
  expect(mock.capture).not.toHaveBeenCalled();
});

test("Remix mint succeeds via Remix.remixSong using parent_chain_song_id even when original source song was deleted", async () => {
  const { encode } = await import("thirdweb");
  mock.network = "eip155:42431";
  mock.songs.set("song", {
    id: "song",
    title: "Young privilege",
    creator: mock.smart,
    source: "deleted-original",
    is_remix: true,
    parent_chain_song_id: "7",
    network: mock.network,
    licenses: 0,
    license_price: 0,
    stream_price: 0.1,
  });
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid", isRemix: true, parentSongId: 7n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  const hash = `0x${"cd".repeat(32)}`;
  mock.sendTransaction.mockResolvedValue({ transactionHash: hash });
  mock.receipt.mockResolvedValue({ status: "success", logs: [{
    address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
    topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
      eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
      [0n, 0n, 100_000n, false, "ipfs://cid"]),
  }] });
  const hook = renderHook(useMint);
  let result: any;
  await act(async () => { result = await hook.result.current.ensure(mock.songs.get("song")); });
  expect(result).toMatchObject({ chain_song_id: "1", creator: mock.smart, network: "eip155:42431", tx_hash: hash, is_remix: true });
  const [, transaction] = mock.tempo.mock.calls[0];
  const decoded = decodeFunctionData({ abi: parseAbi([
    "function remixSong(uint256,(uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice),string) returns(uint256)",
  ]), data: await encode(transaction) });
  expect(decoded.functionName).toBe("remixSong");
  expect(decoded.args).toEqual([7n, { licenseAmount: 0n, licensePrice: 0n, streamPrice: 100_000n }, "ipfs://cid"]);
});

test("off-chain song generated under EVM creator mints on Solana using paired SVM identity and discards stale unsubmitted network cache", async () => {
  mock.songs.set("song", { id: "song", title: "Offchain Track", creator: mock.smart, licenses: 10, license_price: 1, stream_price: 0.1 });
  localStorage.setItem("mint:song", JSON.stringify({ network: "eip155:84532", cid: "stale-cid", after: "0", submitted: false }));
  const hook = renderHook(useMint);
  let result: any;
  await act(async () => { result = await hook.result.current.ensure(mock.songs.get("song")); });
  expect(result).toMatchObject({ chain_song_id: "1", network: mock.network, metadata_cid: "cid", tx_hash: "mint" });
  expect(mock.mint).toHaveBeenCalledOnce();
});

test("transient RPC fetch failure retries automatically and reconciles without duplicate minting, while terminal failure shows exact authorized message", async () => {
  const hash = `0x${"ef".repeat(32)}`;
  mock.network = "eip155:42431";
  mock.songs.set("song", { id: "song", title: "Retry Track", creator: mock.wallet, public: false, licenses: 10, license_price: 1, stream_price: 0.1 });
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid", isRemix: false, parentSongId: 0n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  mock.sendTransaction.mockResolvedValue({ transactionHash: hash });
  mock.receipt
    .mockRejectedValueOnce(new Error("fetch failed"))
    .mockResolvedValueOnce({ status: "success", logs: [{
      address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
      topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
        eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
        [10n, 1_000_000n, 100_000n, true, "ipfs://cid"]),
    }] });

  const pub = renderHook(usePublic);
  let published: any;
  await act(async () => { published = await pub.result.current.toggle(mock.songs.get("song")); });
  expect(mock.sendTransaction).toHaveBeenCalledOnce();
  expect(published).toMatchObject({ id: "song", public: true, chain_song_id: "1", network: "eip155:42431" });

  mock.songs.set("fail-song", { id: "fail-song", title: "Fail Track", creator: mock.wallet, public: false, licenses: 10, license_price: 1, stream_price: 0.1 });
  mock.simulate.mockRejectedValueOnce(new Error("Contract Factory is not deployed on chain 8453"));
  let failed: any;
  await act(async () => { failed = await pub.result.current.toggle(mock.songs.get("fail-song")); });
  expect(failed).toBeNull();
  expect(mock.error).toHaveBeenLastCalledWith("Contract Factory is not deployed on chain 8453");
});

test("bundler simulation rejection clears submitted flag immediately and stale unhashed submitted cache recovers on retry", async () => {
  const hash = `0x${"cd".repeat(32)}`;
  mock.network = "eip155:42431";
  mock.songs.set("song", { id: "song", title: "Recoverable Track", creator: mock.smart, licenses: 10, license_price: 1, stream_price: 0.1 });
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid", isRemix: false, parentSongId: 0n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  mock.sendTransaction
    .mockRejectedValueOnce(Object.assign(new Error("eth_sendUserOperation error: UserOperation reverted during simulation with reason: AA21 didn't pay prefund"), { code: -32500 }))
    .mockResolvedValueOnce({ transactionHash: hash });
  mock.receipt.mockResolvedValue({ status: "success", logs: [{
    address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
    topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
      eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
      [10n, 1_000_000n, 100_000n, true, "ipfs://cid"]),
  }] });

  const hook = renderHook(useMint);
  await act(async () => { await expect(hook.result.current.ensure(mock.songs.get("song"))).rejects.toThrow("AA21"); });
  expect(JSON.parse(localStorage.getItem("mint:song")!).submitted).toBe(false);

  // Also verify a legacy stuck submitted entry without submittedAt recovers instead of locking permanently.
  localStorage.setItem("mint:song", JSON.stringify({ network: mock.network, cid: "cid", after: "0", submitted: true }));
  let result: any;
  await act(async () => { result = await hook.result.current.ensure(mock.songs.get("song")); });
  expect(result).toMatchObject({ chain_song_id: "1", network: mock.network, tx_hash: hash });
  expect(localStorage.getItem("mint:song")).toBeNull();
});

test("publishing a track already public in the other mode stays public after minting in the active mode", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  mock.network = "eip155:42431";
  const song = { id: "cross-mode", title: "Cross Mode Track", creator: mock.smart, public: false, metadata_cid: "cid", licenses: 10, license_price: 1, stream_price: 0.1 };
  mock.songs.set("cross-mode", song);
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid", isRemix: false, parentSongId: 0n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  mock.sendTransaction.mockResolvedValue({ transactionHash: hash });
  mock.receipt.mockResolvedValue({ status: "success", logs: [{
    address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
    topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
      eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
      [10n, 1_000_000n, 100_000n, true, "ipfs://cid"]),
  }] });
  // Simulate backend projecting public: true immediately when the second-mode mint is saved.
  const origSet = mock.songs.set.bind(mock.songs);
  vi.spyOn(mock.songs, "set").mockImplementation((id, val) => origSet(id, id === "cross-mode" && val.chain_song_id && !("public" in val) ? { ...val, public: true } : val));

  const pub = renderHook(usePublic);
  let published: any;
  await act(async () => { published = await pub.result.current.toggle(song as any); });
  expect(published).toMatchObject({ id: "cross-mode", public: true, chain_song_id: "1" });
  const mintPatch = mock.patches.find(p => p.id === "cross-mode" && p.body.chain_song_id);
  expect(mintPatch?.body).toEqual({
    metadata_cid: "cid",
    network: "eip155:42431",
    chain_song_id: "1",
    tx_hash: hash,
  });
});

test("NULL-priced draft overlays pricing in-memory for IPFS/chain, persists atomically on confirm, and leaks zero pricing on wallet cancel", async () => {
  const { encode } = await import("thirdweb");
  const hash = `0x${"12".repeat(32)}`;
  mock.network = "eip155:42431";
  mock.songs.set("draft", {
    id: "draft",
    title: "Null Draft",
    creator: mock.smart,
    public: false,
    licenses: null,
    license_price: null,
    stream_price: null,
    url: "https://cdn.test/draft.wav",
  });
  mock.contractRead.mockImplementation(async input => input.method === "totalSongs" ? 0n : {
    creator: mock.smart, metadataUri: "ipfs://cid-2", isRemix: false, parentSongId: 0n,
  });
  mock.tempo.mockImplementation(async (input, transaction) => ({ account: { address: input.admin.address }, transaction }));
  mock.upload.mockResolvedValueOnce("cid-1").mockResolvedValueOnce("cid-2");
  mock.sendTransaction
    .mockRejectedValueOnce(Object.assign(new Error("User rejected the request"), { code: 4001 }))
    .mockResolvedValueOnce({ transactionHash: hash });
  mock.receipt.mockResolvedValue({ status: "success", logs: [{
    address: "0x4Ac838b970D44AB9056b4201e9ED3c1Ce271545e",
    topics: encodeEventTopics({ abi: parseAbi(["event SongMinted(uint256 indexed songId,address indexed creator,uint256 licenseAmount,uint256 licensePrice,uint256 streamPrice,bool remixable,string metadataUri)"]),
      eventName: "SongMinted", args: { songId: 1n, creator: mock.smart as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }, { type: "string" }],
      [30n, 12_000_000n, 50_000n, true, "ipfs://cid-2"]),
  }] });

  const pub = renderHook(usePublic);
  // 1) User cancels wallet signature -> ZERO DB PATCH, draft stays NULL, cache unlocked
  let cancelled: any;
  await act(async () => {
    cancelled = await pub.result.current.toggle(mock.songs.get("draft"), {
      stream_price: 0.01,
      license_price: 5,
      licenses: 20,
    });
  });
  expect(cancelled).toBeNull();
  expect(mock.patches).toHaveLength(0);
  expect(mock.songs.get("draft")).toMatchObject({ licenses: null, license_price: null, stream_price: null });
  expect(readPendingMint("draft")).toBeNull();
  expect(mock.upload).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ stream_price: 0.01, license_price: 5, licenses: 20 }),
    "Null Draft",
  );

  // 2) User changes prices and confirms -> stale unsubmitted cid-1 invalidated, fresh cid-2 pinned, atomic PATCH writes pricing
  let published: any;
  await act(async () => {
    published = await pub.result.current.toggle(mock.songs.get("draft"), {
      stream_price: 0.05,
      license_price: 12,
      licenses: 30,
    });
  });
  expect(mock.upload).toHaveBeenCalledTimes(2);
  expect(mock.upload).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ stream_price: 0.05, license_price: 12, licenses: 30 }),
    "Null Draft",
  );
  const [, tx] = mock.tempo.mock.calls[1];
  const decoded = decodeFunctionData({
    abi: parseAbi(["function mintSong(uint256,uint256,uint256,bool,string) returns(uint256)"]),
    data: await encode(tx),
  });
  expect(decoded.args).toEqual([30n, 12_000_000n, 50_000n, true, "ipfs://cid-2"]);
  expect(mock.patches).toEqual([
    {
      id: "draft",
      body: {
        metadata_cid: "cid-2",
        network: "eip155:42431",
        chain_song_id: "1",
        tx_hash: hash,
        stream_price: 0.05,
        license_price: 12,
        licenses: 30,
      },
    },
    { id: "draft", body: { public: true } },
  ]);
  expect(published).toMatchObject({
    id: "draft",
    public: true,
    stream_price: 0.05,
    license_price: 12,
    licenses: 30,
  });
});

test("readPendingMint reports locked in-flight mints and ignores unsubmitted or stale unhashed entries", () => {
  localStorage.setItem("mint:s1", JSON.stringify({
    network: "eip155:84532",
    cid: "cid-1",
    after: "0",
    submitted: false,
    pricing: { stream_price: 0.01, license_price: 5, licenses: 20 },
  }));
  expect(readPendingMint("s1")).toBeNull();

  localStorage.setItem("mint:s2", JSON.stringify({
    network: "eip155:84532",
    cid: "cid-2",
    after: "0",
    submitted: true,
    submittedAt: Date.now() - 120_000,
    pricing: { stream_price: 0.01, license_price: 5, licenses: 20 },
  }));
  expect(readPendingMint("s2")).toBeNull();

  const inflight = {
    network: "eip155:84532",
    cid: "cid-3",
    after: "0",
    submitted: true,
    hash: "0xabc",
    pricing: { stream_price: 0.04, license_price: 9, licenses: 15 },
  };
  localStorage.setItem("mint:s3", JSON.stringify(inflight));
  expect(readPendingMint("s3")).toEqual(inflight);
});

test("timed-out >60s unhashed submission checks on-chain first and either recovers original pricing or re-prepares with updated pricing", async () => {
  mock.network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  const oldPricing = { stream_price: 0.01, license_price: 5, licenses: 20 };
  const newPricing = { stream_price: 0.07, license_price: 15, licenses: 40 };

  // Case 1: Original tx actually confirmed on-chain -> recovers original pricing, zero double-mint
  mock.songs.set("song", {
    id: "song",
    title: "Timed Out Confirmed",
    creator: mock.wallet,
    public: false,
    licenses: null,
    license_price: null,
    stream_price: null,
    url: "https://cdn.test/t1.wav",
  });
  mock.minted = true;
  localStorage.setItem("mint:song", JSON.stringify({
    network: mock.network,
    cid: "cid",
    after: "0",
    submitted: true,
    submittedAt: Date.now() - 120_000,
    pricing: oldPricing,
  }));
  const hook = renderHook(useMint);
  let recovered: any;
  await act(async () => { recovered = await hook.result.current.ensure(mock.songs.get("song"), newPricing); });
  expect(mock.mint).not.toHaveBeenCalled();
  expect(mock.upload).not.toHaveBeenCalled();
  expect(recovered).toMatchObject({ chain_song_id: "1", metadata_cid: "cid", ...oldPricing });

  // Case 2: Original tx was NOT mined on-chain -> re-prepares with new pricing and mints once
  mock.songs.set("song", {
    id: "song",
    title: "Timed Out Unmined",
    creator: mock.wallet,
    public: false,
    licenses: null,
    license_price: null,
    stream_price: null,
    url: "https://cdn.test/t2.wav",
  });
  mock.minted = false;
  mock.upload.mockResolvedValueOnce("cid");
  localStorage.setItem("mint:song", JSON.stringify({
    network: mock.network,
    cid: "stale-cid",
    after: "0",
    submitted: true,
    submittedAt: Date.now() - 120_000,
    pricing: oldPricing,
  }));
  let reminted: any;
  await act(async () => { reminted = await hook.result.current.ensure(mock.songs.get("song"), newPricing); });
  expect(mock.upload).toHaveBeenCalledWith(expect.objectContaining(newPricing), "Timed Out Unmined");
  expect(mock.mint).toHaveBeenCalledOnce();
  expect(mock.mint.mock.calls[0][0]).toMatchObject({
    licenseAmount: 40n,
    licensePrice: 15_000_000n,
    streamPrice: 70_000n,
  });
  expect(reminted).toMatchObject({ chain_song_id: "1", metadata_cid: "cid", ...newPricing });
});
