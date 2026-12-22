import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { toast } from "sonner";
import * as thirdwebReact from "thirdweb/react";
import { useActiveAccount, useAdminWallet } from "thirdweb/react";
import { getContract, sendTransaction, waitForReceipt } from "thirdweb";
import { allowance, approve, balanceOf } from "thirdweb/extensions/erc20";
import type {
  ActiveSessionMetadata,
  KeyCreateResponse,
} from "@compose-market/sdk";
import type { NetworkId } from "@compose-market/sdk/chains";
import { useChain } from "@/contexts/network";
import { useSelectedUserAddress } from "@/hooks/use-address";
import { useCreditAccount, type CompletedTopUp } from "@/hooks/use-credits";
import { useScopeGuard } from "@/hooks/use-guard";
import {
  emptyCredit,
  emptySession,
  readCredit,
  readSession,
  requireSessionSupport,
  resolveCardRail,
  sameScope,
  scopeKey,
  sessionFromKey,
  writeCredit,
  writeSession,
  type Credit,
  type Scope,
  type SessionState,
} from "@/lib/session";
import { thirdwebClient } from "@/lib/chain/client";
import {
  isEvmNetwork,
  isSolanaNetwork,
  evmChainId,
  getChainObject,
} from "@/lib/chain/registry";
import { compose } from "@/lib/api/compose";
import { api, setCreditRequestContext, type FundingSource } from "@/lib/api/client";
import {
  formatActionablePaymentError,
  getCheckoutSessionStatus,
  invalidateWarmTopupSession,
} from "@/lib/checkout";
import type { CreditBalance } from "@/lib/credits";
import { credits as formatCredits } from "@/lib/format";
import { store } from "@/lib/store";
import { getSmartAccountAdminWallet } from "@/lib/evm/wallet";
import { readPreferredFundingSource, writePreferredFundingSource } from "@/lib/storage/catalog";
import { onCreditBudget, onCreditCharge, onPayment, type PaymentEvent } from "@/lib/bus";
import { isSolanaBrowserAccount } from "@/lib/svm/wallet";
import { approveTempoSession } from "@/lib/evm/tempo";

const CARD_NETWORKS = new Set<string>([
  "eip155:8453",
  "eip155:84532",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
]);

interface Reply {
  active: boolean;
  keyId?: string;
  channelId?: string;
  network?: NetworkId;
  token?: string;
  budgetLimit?: string;
  budgetUsed?: string;
  budgetReserved?: string;
  budgetRemaining?: string;
  fundingMode?: "evm-batch" | "svm-batch";
}

export interface Funded {
  keyId: string;
  channelId: string;
  network: string;
  token: string;
  budgetLimit: string;
  budgetUsed?: string;
  budgetReserved?: string;
  budgetRemaining: string;
  fundingMode?: "evm-batch" | "svm-batch";
}

export interface SessionContextValue {
  credit: Credit;
  session: SessionState;
  activeSource: FundingSource;
  setActiveSource: (source: FundingSource) => void;
  hasBudget: boolean;
  hasStreamBudget: boolean;
  isCreating: boolean;
  error: string | null;
  createSession: (budgetWei: string, durationHours: number) => Promise<KeyCreateResponse>;
  applyFundedCredit: (targetScope: Scope, credit: Funded) => void;
  refreshCredit: () => Promise<void>;
  refreshSession: () => Promise<void>;
  clearSession: () => void;
  endSession: () => Promise<void>;
  credits: CreditBalance;
  creditsLoading: boolean;
  creditsError: string | null;
  creditsEnabled: boolean;
  creditOwner: string | null;
  refreshCredits: () => Promise<void>;
  claimPromoCredits: () => Promise<void>;
  completeCreditPurchase: (operationId: string) => Promise<CompletedTopUp>;
}

export const SessionContext = createContext<SessionContextValue | null>(null);

export interface SessionProviderProps {
  children: ReactNode;
  userAddress?: string | null;
}

export function SessionProvider({ children, userAddress: propUserAddress }: SessionProviderProps) {
  const account = useActiveAccount();
  let activeWallet: ReturnType<typeof thirdwebReact.useActiveWallet> | undefined;
  try { activeWallet = thirdwebReact.useActiveWallet(); } catch { /* Partial unit test mocks may omit useActiveWallet. */ }
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const currentAdminWallet = useRef(adminWallet);
  currentAdminWallet.current = adminWallet;
  const { chains, selectedNetwork } = useChain();
  const {
    userAddress,
    readAddress,
    evmAddress,
    svmAddress,
    isReconnecting,
    evmSignerAddress,
    activate,
  } = useSelectedUserAddress();
  const liveAddress = propUserAddress ?? userAddress;
  const address = selectedNetwork && liveAddress && (isEvmNetwork(selectedNetwork)
    ? /^0x[0-9a-f]{40}$/i.test(liveAddress) && Boolean(account)
    : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(liveAddress) && Boolean(evmSignerAddress || !isReconnecting)) ? liveAddress : null;
  const scope: Scope | null = selectedNetwork && address ? { address, network: selectedNetwork } : null;
  const displayAddress = address ?? (isReconnecting ? readAddress : null);
  const displayScope: Scope | null = selectedNetwork && displayAddress ? { address: displayAddress, network: selectedNetwork } : null;
  const key = scope ? scopeKey(scope) : null;
  const config = selectedNetwork ? chains.find(chain => chain.network === selectedNetwork) : undefined;
  const identityKey = `${key}:${account?.address}:${evmSignerAddress}:${config?.rpcUrl}:${config?.assetAddress}`;
  const guard = useScopeGuard(identityKey);
  const { generation, mountedRef } = guard;
  const credits = useCreditAccount();

  const creditScope = useMemo<Scope | null>(() => {
    if (!liveAddress && !isReconnecting) return null;
    if (selectedNetwork && CARD_NETWORKS.has(selectedNetwork)) {
      const matched = isSolanaNetwork(selectedNetwork)
        ? (svmAddress || (liveAddress && !liveAddress.startsWith("0x") ? liveAddress : null))
        : (evmAddress || (liveAddress && liveAddress.startsWith("0x") ? liveAddress : null));
      if (matched) return { address: matched, network: selectedNetwork };
    }
    return resolveCardRail({
      chains,
      evmAddress,
      svmAddress,
      userAddress: liveAddress,
      readAddress: isReconnecting ? readAddress : null,
      creditOwner: credits.owner,
    });
  }, [selectedNetwork, chains, evmAddress, svmAddress, liveAddress, readAddress, isReconnecting, credits.owner]);

  const creditKey = creditScope ? scopeKey(creditScope) : null;

  const [storedCredit, setCredit] = useState<Credit>(() => {
    if (typeof window === "undefined" || !creditScope) return emptyCredit;
    try { return readCredit(localStorage, creditScope) ?? emptyCredit; } catch { return emptyCredit; }
  });
  const credit = creditScope && sameScope(storedCredit, creditScope)
    ? storedCredit
    : (creditScope && typeof window !== "undefined" ? (readCredit(localStorage, creditScope) ?? emptyCredit) : emptyCredit);
  const creditRef = useRef(credit);
  creditRef.current = credit;

  const [storedSession, setSession] = useState<SessionState>(() => {
    if (typeof window === "undefined" || !displayScope) return emptySession;
    try { return readSession(localStorage, displayScope) ?? emptySession; } catch { return emptySession; }
  });
  const session = displayScope && sameScope(storedSession, displayScope)
    ? storedSession
    : (displayScope && typeof window !== "undefined" ? (readSession(localStorage, displayScope) ?? emptySession) : emptySession);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const [preferredSource, setPreferredSourceState] = useState<FundingSource | null>(() => readPreferredFundingSource(credits.owner));
  useEffect(() => {
    setPreferredSourceState(readPreferredFundingSource(credits.owner));
  }, [credits.owner]);

  const setActiveSource = useCallback((source: FundingSource) => {
    setPreferredSourceState(source);
    writePreferredFundingSource(credits.owner, source);
  }, [credits.owner]);

  const creditActive = Boolean(credit.active && credit.token && BigInt(credit.budgetRemaining || "0") > 0n);
  const sessionActive = Boolean(session.active && session.token && BigInt(session.budgetRemaining || "0") > 0n);
  const promoAvailableAtomics = credits.balance.promo?.availableAtomics || "0";
  const promoAvailable = BigInt(promoAvailableAtomics) > 0n;
  const hasStreamBudget = creditActive || sessionActive;
  const hasBudget = hasStreamBudget || promoAvailable;

  const activeSource: FundingSource = useMemo(() => {
    if (preferredSource === "promo" && promoAvailable) return "promo";
    if (preferredSource === "credit" && creditActive) return "credit";
    if (preferredSource === "session" && sessionActive) return "session";
    if (creditActive) return "credit";
    if (sessionActive) return "session";
    if (promoAvailable) return "promo";
    return preferredSource ?? "credit";
  }, [preferredSource, creditActive, sessionActive, promoAvailable]);

  const effectiveCreditAddr = liveAddress ?? (isReconnecting ? readAddress : null);
  useLayoutEffect(() => {
    if (effectiveCreditAddr) {
      setCreditRequestContext({
        userAddress: effectiveCreditAddr,
        authToken: credits.authToken ?? "",
        preferredSource: activeSource,
        creditToken: creditActive ? credit.token : null,
        creditAddress: creditActive ? credit.userAddress : null,
        creditNetwork: creditActive ? credit.network : null,
        creditAvailableAtomics: creditActive ? credit.budgetRemaining : "0",
        sessionAvailableAtomics: sessionActive ? session.budgetRemaining : "0",
        promoAvailableAtomics,
      });
    } else {
      setCreditRequestContext(null);
    }
  }, [
    effectiveCreditAddr,
    credits.authToken,
    activeSource,
    creditActive,
    credit.token,
    credit.userAddress,
    credit.network,
    credit.budgetRemaining,
    sessionActive,
    session.budgetRemaining,
    promoAvailableAtomics,
  ]);

  useEffect(() => {
    return () => setCreditRequestContext(null);
  }, []);

  const [creation, setCreation] = useState<{ key: string | null; generation: number; pending: boolean; error: string | null }>({ key: null, generation: 0, pending: false, error: null });
  const creating = useRef<number | null>(null);
  const refreshController = useRef<AbortController | null>(null);
  const creditController = useRef<AbortController | null>(null);
  const attachedRef = useRef<string | null>(null);
  const queryClient = useContext(QueryClientContext);
  const lastBalanceInvalidateRef = useRef(0);

  const invalidateBalances = useCallback((force = false) => {
    if (!queryClient) return;
    const now = Date.now();
    if (!force && now - lastBalanceInvalidateRef.current < 1500) return;
    lastBalanceInvalidateRef.current = now;
    void queryClient.invalidateQueries({ queryKey: ["balances"] });
  }, [queryClient]);

  const assertCurrent = useCallback(() => {
    guard.assertCurrent(() => !evmSignerAddress || currentAdminWallet.current?.getAccount()?.address === evmSignerAddress);
  }, [guard, evmSignerAddress]);

  const attach = useCallback((target: Scope, token?: string | null) => {
    const targetKey = scopeKey(target);
    if (attachedRef.current !== targetKey || scopeKey({ address: compose.wallets.current().address ?? "", network: target.network }) !== targetKey
      || compose.wallets.current().network !== target.network) {
      compose.wallets.attach(target);
      attachedRef.current = targetKey;
    }
    if (token) compose.keys.use(token);
  }, []);

  const refreshCredit = useCallback(async () => {
    if (!creditScope) return;
    creditController.current?.abort();
    const controller = new AbortController();
    creditController.current = controller;
    const targetScope = creditScope;
    try {
      const response = await compose.fetch("/api/credit", {
        method: "GET",
        userAddress: targetScope.address,
        network: targetScope.network,
        key: null,
        paymentMode: "key",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Credit refresh failed (${response.status})`);
      const data = await response.json() as Reply;
      if (controller.signal.aborted) return;
      if (data.network && data.network !== targetScope.network) {
        throw new Error("The credit response belongs to another network");
      }
      if (!data.active || !data.token) {
        creditRef.current = emptyCredit;
        setCredit(emptyCredit);
        try { writeCredit(localStorage, targetScope, emptyCredit); } catch { /* Optional cache. */ }
        return;
      }
      const next: Credit = {
        active: true,
        userAddress: targetScope.address,
        network: targetScope.network,
        keyId: data.keyId ?? null,
        channelId: data.channelId ?? null,
        token: data.token,
        budgetLimit: data.budgetLimit ?? "0",
        budgetUsed: data.budgetUsed ?? "0",
        budgetReserved: data.budgetReserved ?? "0",
        budgetRemaining: data.budgetRemaining ?? "0",
        ...(data.fundingMode ? { fundingMode: data.fundingMode } : {}),
      };
      creditRef.current = next;
      setCredit(next);
      try { writeCredit(localStorage, targetScope, next); } catch { /* Optional cache. */ }
      invalidateBalances();
    } catch (cause) {
      if (!controller.signal.aborted) console.warn("[credit] refresh failed", cause);
    }
  }, [creditKey, invalidateBalances]);

  const refreshSession = useCallback(async () => {
    if (!scope || creating.current === generation) return;
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    try {
      // Explicit context prevents an old session token from accompanying a new scope.
      const response = await compose.fetch("/api/session", {
        method: "GET", userAddress: scope.address, network: scope.network,
        key: null, paymentMode: "key", cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Session refresh failed (${response.status})`);
      const status = await response.json() as ActiveSessionMetadata;
      if (controller.signal.aborted) return;
      assertCurrent();
      if (status.network && status.network !== scope.network) throw new Error("The session response belongs to another network");
      let cached: SessionState | null = null;
      try { cached = readSession(localStorage, scope); } catch { /* Optional cache. */ }
      const prevWalletSession = sameScope(sessionRef.current, scope) ? sessionRef.current : null;
      const token = status.token ?? prevWalletSession?.token ?? cached?.token ?? compose.keys.currentToken();
      attach(scope, token);
      if (!status.hasSession || status.status?.isActive === false) {
        void store.closeSessionPlayback(token);
        compose.keys.clearToken();
        setSession(emptySession);
        try { writeSession(localStorage, scope, emptySession); } catch { /* Optional cache. */ }
        invalidateBalances();
        return;
      }
      setSession({
        fundingSource: "wallet",
        active: status.status?.isActive ?? true, userAddress: scope.address, network: scope.network,
        keyId: status.keyId ?? prevWalletSession?.keyId ?? cached?.keyId ?? null, token,
        budgetLimit: status.budgetLimit ?? prevWalletSession?.budgetLimit ?? cached?.budgetLimit ?? "0",
        budgetUsed: status.budgetUsed ?? prevWalletSession?.budgetUsed ?? cached?.budgetUsed ?? "0",
        budgetLocked: status.budgetLocked ?? prevWalletSession?.budgetLocked ?? cached?.budgetLocked ?? "0",
        budgetRemaining: status.budgetRemaining ?? prevWalletSession?.budgetRemaining ?? cached?.budgetRemaining ?? "0",
        expiresAt: status.expiresAt ?? prevWalletSession?.expiresAt ?? cached?.expiresAt ?? null,
      });
      invalidateBalances();
    } catch (cause) {
      if (!controller.signal.aborted && guard.isCurrent(generation, identityKey)) console.warn("[session] refresh failed", cause);
    }
  }, [key, generation, identityKey, guard, assertCurrent, attach, invalidateBalances]);

  useEffect(() => {
    creditController.current?.abort();
    if (!creditScope) {
      creditRef.current = emptyCredit;
      setCredit(emptyCredit);
      return;
    }
    let cached: Credit | null = null;
    try { cached = readCredit(localStorage, creditScope); } catch { /* Optional cache. */ }
    const initial = cached ?? emptyCredit;
    creditRef.current = initial;
    setCredit(initial);
    void refreshCredit();
    return () => { creditController.current?.abort(); };
  }, [creditKey, refreshCredit]);

  useEffect(() => {
    if (!creditScope || !sameScope(storedCredit, creditScope)) return;
    try { writeCredit(localStorage, creditScope, storedCredit); } catch { /* Optional cache. */ }
  }, [storedCredit, creditKey]);

  useEffect(() => {
    refreshController.current?.abort();
    if (!scope) {
      if (isReconnecting && displayScope) return;
      compose.wallets.clear();
      attachedRef.current = null;
      setSession(emptySession);
      return;
    }
    let cached: SessionState | null = null;
    try { cached = readSession(localStorage, scope); } catch { /* Storage may be unavailable. */ }
    attach(scope, cached?.token);
    setSession(cached ?? emptySession);
    void refreshSession();
    return () => { refreshController.current?.abort(); };
  }, [key, isReconnecting, generation, attach, refreshSession]);

  useEffect(() => {
    if (!scope || !sameScope(storedSession, scope)) return;
    try { writeSession(localStorage, scope, storedSession); } catch { /* Storage may be unavailable. */ }
  }, [storedSession, key]);

  useEffect(() => {
    return () => {
      refreshController.current?.abort();
      creditController.current?.abort();
    };
  }, []);

  const handledCheckoutReturnRef = useRef<string | null>(null);
  const checkoutAuthReady = Boolean(
    effectiveCreditAddr &&
    (!isReconnecting || Boolean(credits.authToken) || Boolean(api.getSignedSessionToken(effectiveCreditAddr)))
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const checkoutState = params.get("checkout");
    if (!checkoutState) return;

    const stripCheckoutParams = () => {
      const next = new URL(window.location.href);
      next.searchParams.delete("checkout");
      next.searchParams.delete("session_id");
      const clean = `${next.pathname}${next.search}${next.hash}`;
      window.history.replaceState(window.history.state, "", clean || "/");
    };

    if (checkoutState === "cancelled") {
      stripCheckoutParams();
      return;
    }

    if (checkoutState !== "return") return;
    const sessionId = (params.get("session_id") ?? "").trim();
    if (!sessionId) {
      stripCheckoutParams();
      return;
    }
    if (!checkoutAuthReady || !effectiveCreditAddr) return;
    if (handledCheckoutReturnRef.current === sessionId) return;
    handledCheckoutReturnRef.current = sessionId;
    stripCheckoutParams();

    let cancelled = false;
    void (async () => {
      const deadline = Date.now() + 25_000;
      let attempt = 0;
      try {
        while (!cancelled) {
          const status = await getCheckoutSessionStatus(sessionId);
          if (cancelled) return;
          if (status.fulfilled) {
            invalidateWarmTopupSession(effectiveCreditAddr);
            await credits.refresh().catch(() => undefined);
            if (status.purpose === "license") {
              if (status.songId) {
                await api
                  .fetch(`/api/songs/${encodeURIComponent(status.songId)}/remix`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ ensureOnly: true }),
                  })
                  .catch(() => undefined);
              }
              if (queryClient) {
                if (status.songId) {
                  void queryClient.invalidateQueries({ queryKey: ["license", status.songId] });
                }
                void queryClient.invalidateQueries({ queryKey: ["license"] });
                void queryClient.invalidateQueries({ queryKey: ["credits"] });
                void queryClient.invalidateQueries({ queryKey: ["songs", "creator"] });
              }
              toast.success("License unlocked — stems are ready in Workspace");
            } else {
              if (queryClient) {
                void queryClient.invalidateQueries({ queryKey: ["credits"] });
              }
              const creditedAtomics = status.creditedAtomics ?? status.amountAtomics ?? "0";
              toast.success(`+${formatCredits(creditedAtomics)} CR added`);
            }
            return;
          }
          if (status.status === "expired" || status.status === "failed") {
            toast.error("Checkout session expired. Please try again.");
            return;
          }
          if (Date.now() >= deadline) {
            toast.info("Payment received. Your balance will update shortly.");
            void credits.refresh();
            return;
          }
          const delay = attempt < 3 ? 500 : 1_200;
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      } catch (err) {
        if (!cancelled) {
          toast.error(
            formatActionablePaymentError(
              err,
              "Could not verify payment status. Refresh your balance shortly.",
            ),
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [checkoutAuthReady, effectiveCreditAddr, credits.refresh, queryClient]);

  useEffect(() => {
    if (!creditScope) return;
    const targetScope = creditScope;
    const unsubBudget = onCreditBudget(event => {
      if (event.userAddress && event.network && !sameScope(event, targetScope)) return;
      setCredit(previous => {
        if (!sameScope(previous, targetScope)) return previous;
        const next: Credit = {
          ...previous,
          budgetLimit: event.limitWei ?? previous.budgetLimit,
          budgetUsed: event.usedWei ?? previous.budgetUsed,
          budgetReserved: event.lockedWei ?? previous.budgetReserved,
          budgetRemaining: event.remainingWei ?? previous.budgetRemaining,
        };
        creditRef.current = next;
        try { writeCredit(localStorage, targetScope, next); } catch { /* Optional cache. */ }
        return next;
      });
      invalidateBalances();
    });
    const unsubCharge = onCreditCharge(() => {
      void refreshCredit();
      void credits.refresh();
    });
    return () => {
      unsubBudget();
      unsubCharge();
    };
  }, [creditKey, refreshCredit, credits.refresh, invalidateBalances]);

  useEffect(() => {
    if (!scope) return;
    const matches = (value: { userAddress?: string | null; network?: string | null }) =>
      guard.isCurrent(generation, identityKey) && sameScope(value, scope);
    const disposers = [
      compose.events.on("budget", event => {
        if (!matches(event)) return;
        setSession(previous => sameScope(previous, scope) ? {
          ...previous,
          budgetLimit: event.snapshot.limitWei ?? previous.budgetLimit,
          budgetUsed: event.snapshot.usedWei ?? previous.budgetUsed,
          budgetLocked: event.snapshot.lockedWei ?? previous.budgetLocked,
          budgetRemaining: event.snapshot.remainingWei ?? previous.budgetRemaining,
        } : previous);
        invalidateBalances();
      }),
      compose.events.on("receipt", event => {
        if (!matches(event)) return;
        invalidateBalances(true);
      }),
      compose.events.on("sessionActive", event => {
        if (!matches(event)) return;
        setSession(previous => sameScope(previous, scope) ? {
          ...previous, active: true,
          budgetLimit: event.budgetLimit ?? previous.budgetLimit, budgetUsed: event.budgetUsed ?? previous.budgetUsed,
          budgetLocked: event.budgetLocked ?? previous.budgetLocked, budgetRemaining: event.budgetRemaining ?? previous.budgetRemaining,
          expiresAt: event.expiresAt ?? previous.expiresAt,
        } : previous);
      }),
      compose.events.on("sessionExpired", event => {
        if (!matches(event)) return;
        void store.closeSessionPlayback(sessionRef.current.token ?? compose.keys.currentToken());
        compose.keys.clearToken();
        setSession(previous => sameScope(previous, scope) ? { ...previous, active: false, token: null, budgetRemaining: "0" } : previous);
      }),
      compose.events.on("sessionInvalid", event => { if (matches(event)) void refreshSession(); }),
    ];
    let settledTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubPayment = onPayment((detail: PaymentEvent) => {
      if (!guard.isCurrent(generation, identityKey)) return;
      if (detail?.budget) {
        setSession(previous => sameScope(previous, scope) ? {
          ...previous,
          budgetLimit: detail.budget?.limitWei ?? previous.budgetLimit,
          budgetUsed: detail.budget?.usedWei ?? previous.budgetUsed,
          budgetLocked: detail.budget?.lockedWei ?? previous.budgetLocked,
          budgetRemaining: detail.budget?.remainingWei ?? previous.budgetRemaining,
        } : previous);
      }
      invalidateBalances(true);
      void refreshSession();
      void refreshCredit();
      void credits.refresh();
      if (detail?.txHash) {
        if (settledTimer) clearTimeout(settledTimer);
        settledTimer = setTimeout(() => {
          settledTimer = null;
          if (mountedRef.current) invalidateBalances(true);
        }, 2500);
      }
    });
    return () => {
      if (settledTimer) clearTimeout(settledTimer);
      unsubPayment();
      disposers.forEach(dispose => dispose());
    };
  }, [key, generation, identityKey, guard, mountedRef, refreshSession, refreshCredit, invalidateBalances, credits.refresh]);

  useEffect(() => {
    if (!scope || !session.active) return;
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of compose.session.subscribe({ userAddress: scope.address, network: scope.network, signal: controller.signal })) void event;
      } catch (cause) {
        if (!controller.signal.aborted) console.warn("[session] events stream ended", cause);
      }
    })();
    return () => controller.abort();
  }, [key, generation, session.active]);

  const createSession = useCallback(async (budgetWei: string, durationHours: number): Promise<KeyCreateResponse> => {
    if (!scope || !config) throw new Error("Connect your account first");
    if (creating.current !== null) throw new Error("Session creation is already in progress");
    if (!/^\d+$/.test(budgetWei) || BigInt(budgetWei) <= 0n || !Number.isFinite(durationHours) || durationHours <= 0) {
      throw new Error("Enter a positive session budget and duration");
    }
    const network = scope.network;
    const amount = BigInt(budgetWei);
    creating.current = generation;
    setCreation({ key, generation, pending: true, error: null });
    try {
      assertCurrent();
      refreshController.current?.abort();
      attach(scope);
      const support = await compose.x402.facilitator.supported();
      assertCurrent();
      const kind = requireSessionSupport(support, network);
      if (isEvmNetwork(network)) {
        if (!account || account.address.toLowerCase() !== scope.address.toLowerCase()) throw new Error("The EVM payment account is not ready");
        const chain = getChainObject(evmChainId(network));
        const spender = kind.extra?.receiverAuthorizer ?? kind.extra?.facilitatorAddress;
        if (!chain || typeof spender !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(spender)) throw new Error(`Session approval is unavailable for ${network}`);
        const contract = getContract({ client: thirdwebClient, chain, address: config.assetAddress as `0x${string}` });
        const [funds, approved] = await Promise.all([
          balanceOf({ contract, address: account.address }),
          allowance({ contract, owner: account.address, spender: spender as `0x${string}` }),
        ]);
        assertCurrent();
        if (funds < amount) throw new Error(`Insufficient ${config.asset} balance. Available: ${(Number(funds) / 1_000_000).toFixed(2)} ${config.asset}`);
        if (network === "eip155:42431" && (adminWallet || evmSignerAddress)) {
          const admin = adminWallet?.getAccount();
          if (!adminWallet || !admin || admin.address !== evmSignerAddress) throw new Error("The admin signer is not ready");
          await approveTempoSession({
            chain, admin, adminWallet, accountAddress: scope.address,
            asset: config.assetAddress, spender, amount, assertCurrent
          });
          assertCurrent();
        } else if (approved < amount) {
          const result = await sendTransaction({ account, transaction: approve({ contract, spender: spender as `0x${string}`, amountWei: amount }) });
          assertCurrent();
          const receipt = await waitForReceipt({ client: thirdwebClient, chain, transactionHash: result.transactionHash });
          assertCurrent();
          if (receipt.status !== "success") throw new Error("Session spending approval failed");
        }
      } else if (isSolanaNetwork(network)) {
        const spender = kind.extra?.feePayer;
        if (typeof spender !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(spender)) throw new Error(`Session approval is unavailable for ${network}`);
        if (isSolanaBrowserAccount(account) && account.address === scope.address) {
          const browserAccount = account;
          const { createSolanaRpcFromNetwork, readSvmTokenBalance, buildDirectSvmApproveTransaction } = await import("@/lib/svm/swig");
          assertCurrent();
          const rpc = createSolanaRpcFromNetwork(network, config.rpcUrl);
          const balance = await readSvmTokenBalance({ owner: scope.address as any, mint: config.assetAddress, rpc });
          assertCurrent();
          if (balance < amount) throw new Error(`Insufficient ${config.asset} balance. Available: ${(Number(balance) / 1_000_000).toFixed(2)} ${config.asset}`);
          const unsignedTransaction = await buildDirectSvmApproveTransaction({
            owner: scope.address,
            usdcMint: config.assetAddress,
            amount,
            feePayer: spender as any,
            network,
            rpcUrl: config.rpcUrl,
            signTransaction: async bytes => {
              assertCurrent();
              const signed = await browserAccount.signSolanaTransaction(bytes);
              assertCurrent();
              return signed;
            },
          });
          assertCurrent();
          const approved = await compose.svm.relay({ unsignedTransaction, network });
          assertCurrent();
          if (!approved.confirmed) throw new Error("Session approval is awaiting confirmation");
        } else {
          const signer = adminWallet?.getAccount();
          if (!signer || signer.address !== evmSignerAddress) throw new Error("EVM signer account not available");
          await activate();
          assertCurrent();
          const { createSolanaRpcFromNetwork, readSvmTokenBalance, buildSwigApproveTransaction } = await import("@/lib/svm/swig");
          const { deriveSwigConfigAddress } = await import("@/lib/svm/account");
          assertCurrent();
          const rpc = createSolanaRpcFromNetwork(network, config.rpcUrl);
          const balance = await readSvmTokenBalance({ owner: scope.address as any, mint: config.assetAddress, rpc });
          assertCurrent();
          if (balance < amount) throw new Error(`Insufficient ${config.asset} balance. Available: ${(Number(balance) / 1_000_000).toFixed(2)} ${config.asset}`);
          const swigConfigAddress = await deriveSwigConfigAddress(signer.address);
          assertCurrent();
          const unsignedTransaction = await buildSwigApproveTransaction({
            swigConfigAddress, expectedWalletAddress: scope.address, evmSignerAddress: signer.address,
            usdcMint: config.assetAddress, amount, feePayer: spender as any, network, rpcUrl: config.rpcUrl,
            signMessage: async bytes => {
              assertCurrent();
              const signed = await signer.signMessage({ message: { raw: bytes } });
              assertCurrent();
              return signed;
            },
          });
          assertCurrent();
          const approved = await compose.svm.relay({ unsignedTransaction, network });
          assertCurrent();
          if (!approved.confirmed) throw new Error("Session approval is awaiting confirmation");
        }
      } else throw new Error(`Unsupported network: ${network}`);

      assertCurrent();
      attach(scope);
      const response = await compose.fetch("/api/keys", {
        method: "POST", key: null, userAddress: scope.address, network,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          budgetLimit: budgetWei, expiresAt: Date.now() + durationHours * 60 * 60 * 1_000,
          network, purpose: "session", name: `Session ${new Date().toISOString().slice(0, 10)}`
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message ?? `Session creation failed (${response.status})`);
      }
      const created = await response.json() as KeyCreateResponse;
      const next = sessionFromKey(scope, created);
      try { writeSession(localStorage, scope, next); } catch { /* Store only the operation's own scope. */ }
      assertCurrent();
      refreshController.current?.abort();
      attach(scope, created.token);
      setSession(next);
      setActiveSource("session");
      invalidateBalances(true);
      return created;
    } catch (cause) {
      if (guard.isCurrent(generation, identityKey)) setCreation({ key, generation, pending: false, error: cause instanceof Error ? cause.message : "Failed to create session" });
      throw cause;
    } finally {
      creating.current = null;
      if (guard.isCurrent(generation, identityKey)) setCreation(previous => ({ ...previous, pending: false }));
    }
  }, [key, generation, identityKey, guard, config, account, adminWallet, evmSignerAddress, activate, assertCurrent, attach, setActiveSource, invalidateBalances]);

  const applyFundedCredit = useCallback((targetScope: Scope, funded: Funded) => {
    const limitBig = BigInt(funded.budgetLimit);
    const remainingBig = BigInt(funded.budgetRemaining);
    const budgetUsed =
      funded.budgetUsed ?? (limitBig > remainingBig ? (limitBig - remainingBig).toString() : "0");
    const next: Credit = {
      active: true,
      userAddress: targetScope.address,
      network: targetScope.network,
      keyId: funded.keyId,
      channelId: funded.channelId,
      token: funded.token,
      budgetLimit: funded.budgetLimit,
      budgetUsed,
      budgetReserved: funded.budgetReserved ?? "0",
      budgetRemaining: funded.budgetRemaining,
      ...(funded.fundingMode ? { fundingMode: funded.fundingMode } : {}),
    };
    try {
      writeCredit(localStorage, targetScope, next);
    } catch (err) {
      console.warn("[credit] Failed to cache funded credit:", err);
    }
    if (!creditScope || !sameScope({ userAddress: targetScope.address, network: targetScope.network }, creditScope)) {
      return;
    }
    creditController.current?.abort();
    creditRef.current = next;
    setCredit(next);
    setActiveSource("credit");
    invalidateBalances(true);
  }, [creditScope, setActiveSource, invalidateBalances]);

  const clearSession = useCallback(() => {
    if (!scope) return;
    assertCurrent();
    void store.closeSessionPlayback(sessionRef.current.token ?? compose.keys.currentToken());
    refreshController.current?.abort();
    attach(scope);
    compose.keys.clearToken();
    try { writeSession(localStorage, scope, emptySession); } catch { /* Optional cache. */ }
    sessionRef.current = emptySession;
    setSession(emptySession);
  }, [key, assertCurrent, attach]);

  const endSession = useCallback(async () => {
    assertCurrent();
    if (!scope) return;
    const closing = sessionRef.current;
    const token = closing.token ?? compose.keys.currentToken();
    const settled = store.closeSessionPlayback(token);
    clearSession();
    if (!await settled) throw new Error("Playback settlement is pending. Refresh the session and retry ending it after settlement completes.");
    assertCurrent();
    if (closing.keyId) {
      const response = await compose.fetch(`/api/keys/${encodeURIComponent(closing.keyId)}`, {
        method: "DELETE", key: token, paymentMode: "key", userAddress: scope.address, network: scope.network,
      });
      if (!response.ok) throw new Error(`Session deletion failed (${response.status})`);
    }
    assertCurrent();
  }, [key, session.keyId, session.token, assertCurrent, attach, clearSession]);

  const handleClaimPromoCredits = useCallback(async () => {
    await credits.claimPromo();
    setActiveSource("promo");
  }, [credits.claimPromo, setActiveSource]);

  const handleCompleteCreditPurchase = useCallback(async (operationId: string) => {
    return credits.completePurchase(operationId);
  }, [credits.completePurchase]);

  return (
    <SessionContext.Provider value={{
      credit, session, activeSource, setActiveSource, hasBudget, hasStreamBudget,
      isCreating: creation.key === key && creation.generation === generation && creation.pending,
      error: creation.key === key && creation.generation === generation ? creation.error : null,
      createSession, applyFundedCredit, refreshCredit, refreshSession, clearSession, endSession,
      credits: credits.balance, creditsLoading: credits.loading, creditsError: credits.error, creditsEnabled: credits.enabled, creditOwner: credits.owner,
      refreshCredits: credits.refresh, claimPromoCredits: handleClaimPromoCredits, completeCreditPurchase: handleCompleteCreditPurchase,
    }}>
      {children}
    </SessionContext.Provider>
  );
}
