import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { NetworkId } from "@compose-market/sdk/chains";
import { readUsdc } from "@/lib/chain/balance";
import { weiToUsdc } from "@/lib/format";
import { useChain } from "@/contexts/network";

export interface BalanceEntry {
  network: string;
  formatted: string;
}

interface BalanceInput {
  evmAddress: string | null | undefined;
  svmAddress: string | null | undefined;
}

interface BalanceOptions {
  enabled?: boolean;
  deferUntilIdle?: boolean;
}

function useDeferred(defer: boolean): boolean {
  const [ready, setReady] = useState(!defer);
  useEffect(() => {
    if (ready) return;
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(() => setReady(true), { timeout: 2000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(() => setReady(true), 300);
    return () => clearTimeout(timer);
  }, [ready]);
  return ready;
}

export function useMultiChainBalance(
  input: BalanceInput,
  options: BalanceOptions = {},
) {
  const { enabled = true, deferUntilIdle = false } = options;
  const { evmChains, solanaChains } = useChain();
  const ready = useDeferred(deferUntilIdle);
  const evmKey = evmChains.map((c) => c.network).join(",");
  const solanaKey = solanaChains.map((c) => c.network).join(",");

  const query = useQuery({
    queryKey: [
      "balances",
      input.evmAddress ?? null,
      input.svmAddress ?? null,
      evmKey,
      solanaKey,
    ],
    enabled: enabled && ready && Boolean(input.evmAddress || input.svmAddress) && (evmChains.length > 0 || solanaChains.length > 0),
    refetchInterval: 30_000,
    queryFn: async (): Promise<BalanceEntry[]> => {
      const entries: BalanceEntry[] = [];

      if (input.evmAddress && evmChains.length) {
        await Promise.all(
          evmChains.map(async (chain) => {
            if (!chain.assetAddress) return;
            try {
              const raw = await readUsdc({
                network: chain.network as NetworkId,
                owner: input.evmAddress as string,
                assetAddress: chain.assetAddress,
              });
              const units = weiToUsdc(Number(raw));
              if (units > 0) {
                entries.push({ network: chain.network, formatted: units.toFixed(2) });
              }
            } catch {
              // a chain being unreachable must not sink the aggregate
            }
          }),
        );
      }

      if (input.svmAddress && solanaChains.length) {
        await Promise.all(
          solanaChains.map(async (solana) => {
            if (!solana?.rpcUrl || !solana.assetAddress) return;
            try {
              const raw = await readUsdc({
                network: solana.network as NetworkId,
                owner: input.svmAddress as string,
                assetAddress: solana.assetAddress,
                rpcUrl: solana.rpcUrl,
              });
              const units = weiToUsdc(Number(raw));
              if (units > 0) {
                entries.push({ network: solana.network, formatted: units.toFixed(2) });
              }
            } catch {
              // solana reachability is equally non-fatal
            }
          }),
        );
      }

      return entries;
    },
  });

  return { data: query.data, isLoading: query.isLoading, refetch: query.refetch };
}
