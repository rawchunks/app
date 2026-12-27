import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api/client";
import { useSelectedUserAddress } from "@/hooks/use-address";
import { POLICY_TYPE, POLICY_VERSION } from "@/lib/terms";

export function useDisclaimerConsent() {
  const { accountId, evmAddress, userAddress } = useSelectedUserAddress();
  const activeAddress = accountId ?? evmAddress?.toLowerCase() ?? userAddress ?? null;

  const query = useQuery({
    queryKey: ["user-consent", activeAddress, POLICY_VERSION],
    queryFn: async () => {
      if (!activeAddress) return { consented: false, record: null };
      const params = new URLSearchParams({ type: POLICY_TYPE, version: POLICY_VERSION });
      const response = await api.fetch(`/api/user/consent/${encodeURIComponent(activeAddress)}?${params}`, {
        userAddress: activeAddress,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Could not check consent (HTTP ${response.status}).`);
      return result;
    },
    enabled: Boolean(activeAddress),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  return {
    hasConsented: Boolean(query.data?.consented),
    consentRecord: query.data?.record ?? null,
    isLoading: query.isLoading && Boolean(activeAddress),
    refetch: query.refetch,
  };
}
