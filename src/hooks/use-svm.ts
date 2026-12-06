import { useEffect, useState, useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useActiveAccount, useActiveWallet, useAdminWallet } from "thirdweb/react";
import { useChain } from "@/contexts/network";
import { useScopeGuard } from "@/hooks/use-guard";
import { isEvmNetwork } from "@/lib/chain/registry";
import { getSmartAccountAdminWallet } from "@/lib/evm/wallet";
import { clearSwigCreated, readCachedAccount, readSwigCreated, writeSwigCreated } from "@/lib/storage/account";
import { deriveSwigConfigAddress, deriveSwigWalletAddress } from "@/lib/svm/account";
import { activateSolanaAccount, type SolanaActivationResult } from "@/lib/svm/activate";
import { createSolanaRpcFromNetwork, fetchSwigAccount, SVM_ACTIVATION_MINIMUM_LAMPORTS } from "@/lib/svm/swig";

const ACTIVATION_POLL_MS = 5_000;

export function useSolanaSmartAccount() {
  const activeWallet = useActiveWallet();
  const activeAccount = useActiveAccount();
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, activeAccount, rawAdminWallet);
  const signer = adminWallet?.getAccount();
  const adminAddress = signer?.address ?? null;
  const { paymentNetwork, solanaChains } = useChain();
  const selectedChain = useMemo(() => !paymentNetwork || isEvmNetwork(paymentNetwork)
    ? solanaChains[0] : solanaChains.find(chain => chain.network === paymentNetwork), [paymentNetwork, solanaChains]);
  const [derived, setDerived] = useState<{ owner: string; address: string } | null>(() => {
    const cached = readCachedAccount();
    if (adminAddress && cached?.adminAddress?.toLowerCase() === adminAddress.toLowerCase() && cached.svmAddress) {
      return { owner: adminAddress, address: cached.svmAddress };
    }
    return null;
  });
  const swigAddress = derived?.owner === adminAddress
    ? derived.address
    : (adminAddress && readCachedAccount()?.adminAddress?.toLowerCase() === adminAddress.toLowerCase()
      ? readCachedAccount()?.svmAddress ?? null
      : null);
  const [creation, setCreation] = useState<{ key: string; generation: number; pending: boolean; error: string | null }>({ key: "", generation: 0, pending: false, error: null });
  const scopeKey = `${adminAddress}:${paymentNetwork}:${selectedChain?.rpcUrl}:${selectedChain?.assetAddress}`;
  const guard = useScopeGuard(scopeKey);
  const { generation } = guard;

  useEffect(() => {
    if (!adminAddress) { setDerived(null); return; }
    let cancelled = false;
    void deriveSwigWalletAddress(adminAddress).then(address => {
      if (!cancelled) setDerived({ owner: adminAddress, address });
    }).catch(error => {
      if (!cancelled) setCreation({ key: scopeKey, generation, pending: false, error: error.message });
    });
    return () => { cancelled = true; };
  }, [adminAddress]);

  const cachedActivated = Boolean(adminAddress && selectedChain && readSwigCreated(adminAddress, selectedChain.network));
  const status = useQuery({
    queryKey: ['swig', adminAddress, selectedChain?.network, selectedChain?.rpcUrl, selectedChain?.assetAddress, swigAddress],
    enabled: Boolean(adminAddress && swigAddress && selectedChain && paymentNetwork && !isEvmNetwork(paymentNetwork)),
    retry: false,
    staleTime: ACTIVATION_POLL_MS,
    refetchInterval: (query) => query.state.data?.activated ? false : ACTIVATION_POLL_MS,
    queryFn: async () => {
      const rpc = createSolanaRpcFromNetwork(selectedChain!.network, selectedChain!.rpcUrl);
      const config = await deriveSwigConfigAddress(adminAddress!);
      const existing = await fetchSwigAccount(rpc, config);
      const balance = existing ? null : (await rpc.getBalance(swigAddress as any).send()).value;
      return { activated: Boolean(existing), balance };
    },
  });
  useEffect(() => {
    if (!adminAddress || !selectedChain || !status.data) return;
    if (status.data.activated) writeSwigCreated(adminAddress, selectedChain.network);
    else clearSwigCreated(adminAddress, selectedChain.network);
  }, [adminAddress, selectedChain, status.data]);

  const create = useCallback(async (): Promise<SolanaActivationResult | null> => {
    if (!signer || !adminAddress) throw new Error("EVM signer account not available");
    if (!swigAddress) throw new Error("Solana account address is still resolving");
    if (!selectedChain || !paymentNetwork || isEvmNetwork(paymentNetwork)) throw new Error("Select a configured Solana network before activation");
    const assertCurrent = () => {
      guard.assertCurrent(() => adminWallet?.getAccount()?.address === adminAddress);
    };
    assertCurrent();
    setCreation({ key: scopeKey, generation, pending: true, error: null });
    try {
      const result = await activateSolanaAccount({ chain: selectedChain, signer, walletAddress: swigAddress, assertCurrent });
      assertCurrent();
      writeSwigCreated(adminAddress, selectedChain.network);
      await status.refetch();
      assertCurrent();
      return result;
    } catch (cause) {
      if (guard.isCurrent(generation, scopeKey)) setCreation({ key: scopeKey, generation, pending: false, error: cause instanceof Error ? cause.message : String(cause) });
      throw cause;
    } finally {
      if (guard.isCurrent(generation, scopeKey)) setCreation(value => ({ ...value, pending: false }));
    }
  }, [signer, adminAddress, swigAddress, selectedChain, paymentNetwork, scopeKey, generation, guard, adminWallet, status.refetch]);

  const isActivated = status.data?.activated ?? cachedActivated;

  return {
    swigAddress,
    evmSignerAddress: adminAddress,
    isActivated,
    isCreating: creation.key === scopeKey && creation.generation === generation && creation.pending,
    requiredFundingLamports: isActivated ? null : SVM_ACTIVATION_MINIMUM_LAMPORTS,
    currentFundingLamports: status.data?.balance ?? null,
    error: creation.key === scopeKey && creation.generation === generation && creation.error ? creation.error : status.error?.message ?? null,
    create,
  };
}
