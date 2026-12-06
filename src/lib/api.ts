import { ComposeSDK } from "@compose-market/sdk";
import { compose } from "./compose";
import { openGate } from "./gate";
import { store } from "./store";
import { evictNonEssentialLocalStorage, setStorageItemWithEviction } from "./cache";

export { evictNonEssentialLocalStorage, setStorageItemWithEviction };

const env = (import.meta as any).env ?? {};

function trimTrailingSlashes(url: string): string {
  let out = url;
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export const RAWCHUNKS_API_URL = trimTrailingSlashes(
  env.VITE_API_URL || "https://api.rawchunks.space"
);

export const API_BASE_URL = RAWCHUNKS_API_URL;

const retry = { maxRetries: 2, initialDelayMs: 400, maxDelayMs: 6_000, jitter: true };

const memoryFallback = new Map<string, string>();
const apiStorage = {
  getItem(key: string): string | null {
    try {
      if (typeof localStorage !== "undefined") {
        const val = localStorage.getItem(key);
        if (val !== null) return val;
      }
    } catch { /* Fallback to memory */ }
    return memoryFallback.get(key) ?? null;
  },
  setItem(key: string, value: string): void {
    memoryFallback.set(key, value);
    try {
      if (typeof localStorage !== "undefined") {
        setStorageItemWithEviction(localStorage, key, value);
      }
    } catch { /* Memory fallback retains the token for the active session */ }
  },
  removeItem(key: string): void {
    memoryFallback.delete(key);
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(key);
    } catch { /* Ignore */ }
  },
};

(compose as any).storage = apiStorage;

const SIGNED_SESSION_STORAGE_KEY = "rc_session_token";
let signedSessionMemory: string | null = null;
let sessionEnsurer: ((address: string) => Promise<string | null>) | null = null;

interface DecodedSignedSession {
  sub?: string;
  evm?: string;
  svm?: string;
  exp?: number;
}

function decodeSignedSession(token: string): DecodedSignedSession | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  try {
    const base64 = token.slice(0, dot).replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const json = atob(padded);
    const parsed = JSON.parse(json) as DecodedSignedSession;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isSignedSessionValidFor(token: string, forAddress?: string | null): boolean {
  const payload = decodeSignedSession(token);
  if (!payload || typeof payload.sub !== "string" || !payload.sub) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === "number" && payload.exp <= nowSec + 30) return false;
  if (!forAddress) return true;
  const want = forAddress.trim();
  if (!want) return true;
  const norm = want.startsWith("0x") ? want.toLowerCase() : want;
  const allowed = [payload.sub, payload.evm, payload.svm]
    .filter((a): a is string => typeof a === "string" && a.length > 0)
    .map((a) => (a.startsWith("0x") ? a.toLowerCase() : a));
  return allowed.includes(norm);
}

export function getSignedSessionToken(forAddress?: string | null): string | null {
  let candidate = signedSessionMemory;
  if (!candidate) {
    try {
      if (typeof localStorage !== "undefined") {
        candidate = localStorage.getItem(SIGNED_SESSION_STORAGE_KEY);
      }
      if (!candidate && typeof sessionStorage !== "undefined") {
        candidate = sessionStorage.getItem(SIGNED_SESSION_STORAGE_KEY);
      }
    } catch { /* Ignore */ }
  }
  if (!candidate) return null;
  if (!isSignedSessionValidFor(candidate, forAddress)) {
    if (!isSignedSessionValidFor(candidate)) {
      setSignedSessionToken(null);
    }
    return null;
  }
  signedSessionMemory = candidate;
  return candidate;
}

export function setSignedSessionToken(token: string | null): void {
  signedSessionMemory = token && token.trim() ? token.trim() : null;
  try {
    if (typeof localStorage !== "undefined") {
      if (signedSessionMemory) setStorageItemWithEviction(localStorage, SIGNED_SESSION_STORAGE_KEY, signedSessionMemory);
      else localStorage.removeItem(SIGNED_SESSION_STORAGE_KEY);
    }
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(SIGNED_SESSION_STORAGE_KEY);
    }
  } catch { /* Ignore */ }
}

export function registerSessionEnsurer(fn: ((address: string) => Promise<string | null>) | null): void {
  sessionEnsurer = fn;
}

const rawchunksTransport = new ComposeSDK({
  baseUrl: RAWCHUNKS_API_URL,
  userAgent: "rawchunks-web",
  retry,
  storage: apiStorage,
  fetch: (input, init) => globalThis.fetch(input, { credentials: "include", ...init }),
});

function withWalletScope<T extends { userAddress?: string | null; network?: string | null }>(event: T): T {
  const wallet = compose.wallets.current();
  const userAddress = event.userAddress || wallet.address || creditContext?.userAddress || store.getState().userAddress || null;
  const network = event.network || wallet.network || null;
  return { ...event, userAddress, network };
}

rawchunksTransport.events.on("budget", (event) => compose.events.emit("budget", withWalletScope(event)));
rawchunksTransport.events.on("receipt", (event) => compose.events.emit("receipt", withWalletScope(event)));
rawchunksTransport.events.on("sessionInvalid", (event) => compose.events.emit("sessionInvalid", withWalletScope(event)));

function notifyCreditCharge(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("rawchunks:credit-charge"));
  }
}

function normalizePathSegments(pathname: string): string[] {
  const parts = pathname.split("/").filter(Boolean);
  return parts[0] === "api" ? parts.slice(1) : parts;
}

function isCreditsPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  return segs[0] === "credits";
}

function isStreamCheckpointPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  if (segs.length === 4 && segs[0] === "songs" && segs[2] === "stream" && segs[3] === "checkpoint") {
    return true;
  }
  if (segs.length === 3 && segs[0] === "stream" && segs[2] === "checkpoint") {
    return true;
  }
  return false;
}

function isStreamAuthPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  if (segs.length === 3 && segs[0] === "songs" && segs[2] === "stream") {
    return true;
  }
  if (segs.length === 2 && segs[0] === "stream") {
    return true;
  }
  return false;
}

export function isPublicReadRequest(
  url: URL,
  init?: Parameters<ComposeSDK["fetch"]>[1]
): boolean {
  const method = (init?.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (init?.userAddress) return false;
  if (init?.headers) {
    const h = new Headers(init.headers);
    if (
      h.has("authorization") ||
      h.has("x-user-address") ||
      h.has("x-session-user-address") ||
      h.has("x-wallet-auth-token") ||
      h.has("x-credit-source")
    ) {
      return false;
    }
  }
  const segs = normalizePathSegments(url.pathname);
  if (segs.length === 0) return false;
  const root = segs[0];
  if (root === "options" || root === "users" || root === "blog" || root === "showcase") return true;
  if (root === "market" && segs[1] === "folds") return true;
  if (root === "genres" && segs[1] === "covers") return true;
  if (root === "user" && segs.length >= 2) return true;
  if (root === "songs") {
    if (segs.length === 1) {
      const hasCreator = url.searchParams.has("creator");
      const isPublicQuery =
        url.searchParams.get("paginated") === "true" ||
        url.searchParams.has("sort") ||
        url.searchParams.has("genre") ||
        url.searchParams.has("search") ||
        url.searchParams.has("sinceMinutes");
      return !hasCreator || isPublicQuery;
    }
    if (segs.length === 2 && (segs[1] === "new" || segs[1] === "popular")) return true;
    if (segs.length === 3 && segs[2] === "comments") return true;
    return false;
  }
  if (root === "albums") {
    return segs.length === 1 && url.searchParams.get("public") === "true" && !url.searchParams.has("creator");
  }
  if (root === "playlists") {
    return !url.searchParams.has("creator");
  }
  if (root === "creators" && segs.length === 3 && segs[2] === "social") {
    return true;
  }
  return false;
}

export type FundingSource = 'usdc' | 'promo';

export interface CreditRequestContext {
  userAddress: string;
  authToken?: string | null;
  preferredSource?: FundingSource;
  usdcActive?: boolean;
  promoAvailableAtomics?: string;
  /** Optional explicit override for unit tests */
  creditSource?: 'promo' | null;
}

let creditContext: CreditRequestContext | null = null;
export function setCreditRequestContext(value: CreditRequestContext | null): void {
  creditContext = value;
}

function parseAtomics(value?: string | null): bigint {
  if (!value) return 0n;
  const trimmed = value.trim();
  if (!trimmed) return 0n;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return 0n;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

export function hasStreamBudget(): boolean {
  return Boolean(compose.keys.currentToken());
}

export function hasStudioBudget(): boolean {
  const hasPromo = Boolean(creditContext?.userAddress && parseAtomics(creditContext.promoAvailableAtomics) > 0n);
  const hasExplicitPromo = creditContext?.creditSource === 'promo';
  return hasPromo || hasExplicitPromo || hasStreamBudget();
}

export function hasPromoCreditsOnly(): boolean {
  const hasPromo = Boolean(creditContext?.userAddress && parseAtomics(creditContext.promoAvailableAtomics) > 0n);
  return hasPromo && !hasStreamBudget();
}

function buildCandidateSources(pathname: string): FundingSource[] {
  if (isStreamCheckpointPath(pathname) || isStreamAuthPath(pathname)) {
    return ['usdc'];
  }

  if (creditContext?.creditSource === 'promo') {
    return ['promo'];
  }

  const hasUser = Boolean(creditContext?.userAddress);
  const promoAvail = hasUser ? parseAtomics(creditContext?.promoAvailableAtomics) > 0n : false;
  const usdcAvail = Boolean(compose.keys.currentToken());
  const pref = creditContext?.preferredSource;

  const eligibleOrder: FundingSource[] = ['promo', 'usdc'];
  const fundedMap: Record<FundingSource, boolean> = {
    promo: promoAvail,
    usdc: usdcAvail,
  };

  const candidates: FundingSource[] = [];
  if (pref && eligibleOrder.includes(pref) && fundedMap[pref]) {
    candidates.push(pref);
  }
  for (const source of eligibleOrder) {
    if (fundedMap[source] && !candidates.includes(source)) {
      candidates.push(source);
    }
  }
  if (candidates.length === 0) {
    candidates.push('usdc');
  }
  return candidates;
}

export interface StreamBilling {
  source: 'usdc';
  token: string | null;
  account: string;
  network: string;
  walletToken: string | null;
}

export function captureStreamBilling(account: string): StreamBilling[] {
  const wallet = compose.wallets.current();
  return [{
    source: 'usdc',
    token: compose.keys.currentToken(),
    account: account || creditContext?.userAddress || wallet.address || '',
    network: wallet.network || '',
    walletToken: creditContext?.authToken || null,
  }];
}

export type StreamFetchOptions = Omit<NonNullable<Parameters<ComposeSDK['fetch']>[1]>, 'headers'> & {
  headers: Record<string, string>;
};

export function streamOptions(billing: StreamBilling): StreamFetchOptions {
  const walletToken = billing.walletToken || creditContext?.authToken || null;
  const signedSession = getSignedSessionToken(billing.account);
  return {
    key: billing.token,
    paymentMode: 'key',
    userAddress: billing.account,
    network: billing.network as any,
    headers: {
      'x-session-user-address': billing.account,
      'x-network-id': billing.network,
      ...(walletToken ? { 'x-wallet-auth-token': walletToken } : {}),
      ...(signedSession ? { 'x-session-token': signedSession } : {}),
    },
  };
}

async function rawchunksFetch(
  input: RequestInfo | URL,
  init?: Parameters<ComposeSDK["fetch"]>[1]
): Promise<Response> {
  let target = input;
  if (typeof target === "string" && !target.startsWith("http://") && !target.startsWith("https://")) {
    const normalized = target.startsWith("/") ? target : `/${target}`;
    target = `${RAWCHUNKS_API_URL}${normalized}`;
  }

  const url = new URL(typeof target === "string" ? target : target instanceof URL ? target.href : target.url);
  const isRawchunksOrigin = url.origin === new URL(RAWCHUNKS_API_URL).origin;

  if (!isRawchunksOrigin) {
    return compose.fetch(target, init);
  }

  // Public unauthenticated GET/HEAD reads omit custom auth/billing headers so browsers issue
  // simple CORS requests (zero OPTIONS preflight round-trips) and reuse HTTP Cache-Control.
  if (isPublicReadRequest(url, init)) {
    const method = (init?.method || "GET").toUpperCase();
    return globalThis.fetch(target, {
      method,
      signal: init?.signal,
      ...(init?.cache ? { cache: init.cache } : {}),
    });
  }

  const currentWallet = compose.wallets.current();
  const currentToken = compose.keys.currentToken();

  if (init && 'key' in init && (isStreamAuthPath(url.pathname) || isStreamCheckpointPath(url.pathname))) {
    const playback = new ComposeSDK({
      baseUrl: RAWCHUNKS_API_URL,
      userAgent: 'rawchunks-web',
      key: init.key ?? undefined,
      userAddress: init.userAddress,
      network: init.network,
      storage: { getItem: () => null, setItem: () => { }, removeItem: () => { } },
    });
    const scoped = <T extends { userAddress?: string | null; network?: string | null }>(event: T): T => ({
      ...event,
      userAddress: event.userAddress || init.userAddress || null,
      network: event.network || init.network || null,
    });
    const disposers = [
      playback.events.on('budget', event => compose.events.emit('budget', scoped(event))),
      playback.events.on('receipt', event => compose.events.emit('receipt', scoped(event))),
      playback.events.on('sessionInvalid', event => compose.events.emit('sessionInvalid', scoped(event))),
    ];
    try {
      return await playback.fetch(target, init);
    } finally {
      disposers.forEach(dispose => dispose());
    }
  }

  const effectiveUserAddress = init?.userAddress || creditContext?.userAddress || store.getState().userAddress || currentWallet.address || "";
  const effectiveNetwork = init?.network ?? (currentWallet.network as any) ?? undefined;

  if (isCreditsPath(url.pathname)) {
    const headers = new Headers(init?.headers);
    headers.delete("x-credit-source");
    for (const name of ["authorization", "payment-signature", "x-x402-max-amount-wei"]) {
      headers.delete(name);
    }
    if (creditContext?.authToken && !headers.has("x-wallet-auth-token")) {
      headers.set("x-wallet-auth-token", creditContext.authToken);
    }
    if (creditContext?.userAddress && !headers.has("x-session-user-address")) {
      headers.set("x-session-user-address", creditContext.userAddress);
    }
    if (effectiveUserAddress && !headers.has("x-session-user-address")) {
      headers.set("x-session-user-address", effectiveUserAddress);
    }
    let signedSession = getSignedSessionToken(effectiveUserAddress);
    if (!signedSession && !headers.has("x-wallet-auth-token") && effectiveUserAddress && sessionEnsurer) {
      signedSession = await sessionEnsurer(effectiveUserAddress).catch(() => null);
    }
    if (signedSession) {
      headers.set("x-session-token", signedSession);
    }
    return rawchunksTransport.fetch(target, {
      ...init,
      headers: Object.fromEntries(headers.entries()),
      userAddress: effectiveUserAddress || undefined,
      network: effectiveNetwork,
      key: null,
      paymentMode: "key",
      paymentSignature: undefined,
    });
  }

  const candidates = buildCandidateSources(url.pathname);
  let lastResponse: Response | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const source = candidates[i];
    const usePrepaidCredits = source === 'promo' && Boolean(effectiveUserAddress);
    const headers = new Headers(init?.headers);
    headers.delete("x-wallet-auth-token");
    headers.delete("x-credit-source");

    if (creditContext?.authToken) {
      headers.set("x-wallet-auth-token", creditContext.authToken);
    }
    if (creditContext?.userAddress) {
      headers.set("x-session-user-address", creditContext.userAddress);
    }
    if (effectiveUserAddress && !headers.has("x-session-user-address")) {
      headers.set("x-session-user-address", effectiveUserAddress);
    }

    if (usePrepaidCredits) {
      headers.set("x-credit-source", source);
      for (const name of ["authorization", "payment-signature", "x-x402-max-amount-wei"]) {
        headers.delete(name);
      }
    }

    const activeKey = init && 'key' in init ? init.key : currentToken;
    let signedSession = getSignedSessionToken(effectiveUserAddress);
    if (
      !signedSession &&
      !headers.has("x-wallet-auth-token") &&
      !activeKey &&
      effectiveUserAddress &&
      sessionEnsurer
    ) {
      signedSession = await sessionEnsurer(effectiveUserAddress).catch(() => null);
    }
    if (signedSession) {
      headers.set("x-session-token", signedSession);
    }

    let response = await rawchunksTransport.fetch(target, {
      ...init,
      headers: Object.fromEntries(headers.entries()),
      userAddress: effectiveUserAddress || undefined,
      network: effectiveNetwork,
      ...(usePrepaidCredits
        ? { key: null, paymentMode: "key", paymentSignature: undefined }
        : { key: activeKey }),
    });

    if (response.status === 401 && effectiveUserAddress && sessionEnsurer && !headers.has("x-session-retry")) {
      setSignedSessionToken(null);
      const refreshed = await sessionEnsurer(effectiveUserAddress).catch(() => null);
      if (refreshed) {
        headers.set("x-session-token", refreshed);
        headers.set("x-session-retry", "1");
        response = await rawchunksTransport.fetch(target, {
          ...init,
          headers: Object.fromEntries(headers.entries()),
          userAddress: effectiveUserAddress || undefined,
          network: effectiveNetwork,
          ...(usePrepaidCredits
            ? { key: null, paymentMode: "key", paymentSignature: undefined }
            : { key: activeKey }),
        });
      }
    }

    lastResponse = response;
    if (response.status !== 402 || i === candidates.length - 1) {
      break;
    }
  }

  if (lastResponse && lastResponse.ok && lastResponse.headers.get("x-credit-hold-id")) {
    notifyCreditCharge();
  }

  if (lastResponse && lastResponse.status === 402) {
    const isStream = isStreamAuthPath(url.pathname) || isStreamCheckpointPath(url.pathname);
    void openGate({
      steps: ['login', 'funding'],
      action: isStream ? 'stream' : 'studio',
      reason: isStream && hasPromoCreditsOnly()
        ? 'Welcome credits are for Studio creation only. Start a session to stream.'
        : 'Session or credit budget exhausted',
      force: true,
    });
  }

  return lastResponse!;
}

export const api = {
  baseUrl: RAWCHUNKS_API_URL,
  fetch: rawchunksFetch,
  getSignedSessionToken,
  setSignedSessionToken,
  registerSessionEnsurer,
};

export async function watch(
  path: string,
  signal: AbortSignal,
  receive: (value: any) => boolean | Promise<boolean>,
  options?: Parameters<ComposeSDK["fetch"]>[1]
): Promise<void> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    let response: Response | undefined;
    let disconnected: unknown;
    try {
      response = await api.fetch(path, { ...options, signal });
    } catch (error) {
      disconnected = error;
    }
    if (signal.aborted) return;
    if (response && !response.ok) {
      const result = await response.json();
      throw new Error(result.error || "Could not follow generation");
    }
    if (response) {
      if (!response.body) throw new Error("Generation stream is unavailable");
      const reader = response.body.getReader();
      const abort = () => {
        void reader.cancel().catch(() => { });
      };
      signal.addEventListener("abort", abort, { once: true });
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!signal.aborted) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            disconnected = error;
            break;
          }
          if (chunk.done) {
            disconnected = new Error("Generation stream interrupted");
            break;
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim() && (await receive(JSON.parse(line)))) return;
          }
        }
      } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => { });
        reader.releaseLock();
      }
    }
    if (signal.aborted) return;
    if (attempt >= retry.maxRetries) throw disconnected;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(retry.initialDelayMs * 2 ** attempt, retry.maxDelayMs));
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
