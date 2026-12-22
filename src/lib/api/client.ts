import { ComposeSDK } from '@compose-market/sdk';
import { compose } from './compose';
import { openGate } from '../gate';
import { emitCreditBudget, emitCreditCharge } from '../bus';
import type { FundingSource } from '../storage/catalog';
import { write as writeStorage } from '../storage/quota';

const env = ((import.meta as any).env ?? {}) as Record<string, string | undefined>;

function trimTrailingSlashes(url: string): string {
  let out = url;
  while (out.endsWith('/')) {
    out = out.slice(0, -1);
  }
  return out;
}

const rawApiUrl = env.VITE_API_URL?.trim();
if (!rawApiUrl) {
  throw new Error('VITE_API_URL is required');
}

export const API_URL = trimTrailingSlashes(rawApiUrl);

export const RETRY_POLICY = {
  maxRetries: 2,
  initialDelayMs: 400,
  maxDelayMs: 6_000,
  jitter: true,
} as const;

const memoryFallback = new Map<string, string>();
const apiStorage = {
  getItem(key: string): string | null {
    try {
      if (typeof localStorage !== 'undefined') {
        const val = localStorage.getItem(key);
        if (val !== null) return val;
      }
    } catch { /* Fallback to memory */ }
    return memoryFallback.get(key) ?? null;
  },
  setItem(key: string, value: string): void {
    memoryFallback.set(key, value);
    try {
      if (typeof localStorage !== 'undefined') {
        writeStorage(localStorage, key, value);
      }
    } catch { /* Memory fallback retains the token for the active session */ }
  },
  removeItem(key: string): void {
    memoryFallback.delete(key);
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    } catch { /* Ignore */ }
  },
};

(compose as any).storage = apiStorage;

const SIGNED_SESSION_STORAGE_KEY = 'rc_session_token';
const SESSION_ENSURE_FAILURE_COOLDOWN_MS = 15_000;
let signedSessionMemory: string | null = null;
let sessionEnsurer: ((address: string) => Promise<string | null>) | null = null;
let addressGetter: (() => string | null) | null = null;
const sessionEnsureCooldownByAddress = new Map<string, number>();

async function ensureSignedSessionWithCooldown(address: string): Promise<string | null> {
  if (!address || !sessionEnsurer) return null;
  const key = address.trim().toLowerCase();
  const blockedUntil = sessionEnsureCooldownByAddress.get(key) ?? 0;
  if (Date.now() < blockedUntil) return null;
  try {
    const token = await sessionEnsurer(address);
    if (token && token.trim()) {
      sessionEnsureCooldownByAddress.delete(key);
      return token.trim();
    }
  } catch (err) {
    console.warn('[api] session refresh failed:', err);
  }
  sessionEnsureCooldownByAddress.set(key, Date.now() + SESSION_ENSURE_FAILURE_COOLDOWN_MS);
  return null;
}

export function registerAddressGetter(fn: (() => string | null) | null): void {
  addressGetter = fn;
}

export interface DecodedSignedSession {
  sub?: string;
  evm?: string;
  svm?: string;
  exp?: number;
}

function decodeSignedSession(token: string): DecodedSignedSession | null {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  try {
    const base64 = token.slice(0, dot).replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = atob(padded);
    const parsed = JSON.parse(json) as DecodedSignedSession;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isSignedSessionValidFor(token: string, forAddress?: string | null): boolean {
  const payload = decodeSignedSession(token);
  if (!payload || typeof payload.sub !== 'string' || !payload.sub) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp <= nowSec + 30) return false;
  if (!forAddress) return true;
  const want = forAddress.trim();
  if (!want) return true;
  const norm = want.startsWith('0x') ? want.toLowerCase() : want;
  const allowed = [payload.sub, payload.evm, payload.svm]
    .filter((a): a is string => typeof a === 'string' && a.length > 0)
    .map((a) => (a.startsWith('0x') ? a.toLowerCase() : a));
  return allowed.includes(norm);
}

export function getSignedSessionToken(forAddress?: string | null): string | null {
  let candidate = signedSessionMemory;
  if (!candidate) {
    try {
      if (typeof localStorage !== 'undefined') {
        candidate = localStorage.getItem(SIGNED_SESSION_STORAGE_KEY);
      }
      if (!candidate && typeof sessionStorage !== 'undefined') {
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

export function getSignedSessionPayload(forAddress?: string | null): DecodedSignedSession | null {
  const token = getSignedSessionToken(forAddress);
  if (!token) return null;
  return decodeSignedSession(token);
}

export function setSignedSessionToken(token: string | null): void {
  signedSessionMemory = token && token.trim() ? token.trim() : null;
  if (signedSessionMemory) {
    sessionEnsureCooldownByAddress.clear();
  }
  try {
    if (typeof localStorage !== 'undefined') {
      if (signedSessionMemory) writeStorage(localStorage, SIGNED_SESSION_STORAGE_KEY, signedSessionMemory);
      else localStorage.removeItem(SIGNED_SESSION_STORAGE_KEY);
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SIGNED_SESSION_STORAGE_KEY);
    }
  } catch (err) {
    console.warn('[api] session token storage sync failed:', err);
  }
}

export function registerSessionEnsurer(fn: ((address: string) => Promise<string | null>) | null): void {
  sessionEnsurer = fn;
  sessionEnsureCooldownByAddress.clear();
}

const transport = new ComposeSDK({
  baseUrl: API_URL,
  userAgent: 'rawchunks-web',
  retry: RETRY_POLICY,
  storage: apiStorage,
  fetch: (input, init) => globalThis.fetch(input, { credentials: 'include', ...init }),
});

function withWalletScope<T extends { userAddress?: string | null; network?: string | null }>(event: T): T {
  const wallet = compose.wallets.current();
  const userAddress = event.userAddress || wallet.address || creditContext?.userAddress || addressGetter?.() || null;
  const network = event.network || wallet.network || null;
  return { ...event, userAddress, network };
}

transport.events.on('budget', (event) => compose.events.emit('budget', withWalletScope(event)));
transport.events.on('receipt', (event) => compose.events.emit('receipt', withWalletScope(event)));
transport.events.on('sessionInvalid', (event) => compose.events.emit('sessionInvalid', withWalletScope(event)));

function normalizePathSegments(pathname: string): string[] {
  const parts = pathname.split('/').filter(Boolean);
  return parts[0] === 'api' ? parts.slice(1) : parts;
}

function isCreditsPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  return segs[0] === 'credits';
}

function isCheckoutPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  return segs[0] === 'checkout';
}

function isPayoutsPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  return segs[0] === 'payouts';
}

function isSongLicensePath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  return segs.length === 3 && segs[0] === 'songs' && segs[2] === 'license';
}

function isStreamCheckpointPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  if (segs.length === 4 && segs[0] === 'songs' && segs[2] === 'stream' && segs[3] === 'checkpoint') {
    return true;
  }
  if (segs.length === 3 && segs[0] === 'stream' && segs[2] === 'checkpoint') {
    return true;
  }
  return false;
}

function isStreamAuthPath(pathname: string): boolean {
  const segs = normalizePathSegments(pathname);
  if (segs.length === 3 && segs[0] === 'songs' && segs[2] === 'stream') {
    return true;
  }
  if (segs.length === 2 && segs[0] === 'stream') {
    return true;
  }
  return false;
}

export function isPublicRead(
  url: URL,
  init?: Parameters<ComposeSDK['fetch']>[1],
): boolean {
  const method = (init?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (init?.userAddress) return false;
  if (init?.headers) {
    const h = new Headers(init.headers);
    if (
      h.has('authorization') ||
      h.has('x-user-address') ||
      h.has('x-session-user-address') ||
      h.has('x-wallet-auth-token') ||
      h.has('x-credit-source')
    ) {
      return false;
    }
  }
  const segs = normalizePathSegments(url.pathname);
  if (segs.length === 0) return false;
  const root = segs[0];
  if (root === 'checkout' && segs[1] === 'config') return true;
  if (root === 'options' || root === 'users' || root === 'blog' || root === 'showcase' || root === 'snippets') return true;
  if (root === 'lyrics' && url.searchParams.get('scope') !== 'editor') return true;
  if (root === 'market' && segs[1] === 'folds') return true;
  if (root === 'genres' && segs[1] === 'covers') return true;
  if (root === 'editing' && segs[1] === 'peaks') return true;
  if (root === 'user' && segs.length >= 2) return true;
  if (root === 'songs') {
    if (segs.length === 1) {
      const hasCreator = url.searchParams.has('creator');
      const isPublicQuery =
        url.searchParams.get('paginated') === 'true' ||
        url.searchParams.has('sort') ||
        url.searchParams.has('genre') ||
        url.searchParams.has('search') ||
        url.searchParams.has('sinceMinutes');
      return !hasCreator || isPublicQuery;
    }
    if (segs.length === 2) return true;
    if (segs.length === 3 && segs[2] === 'comments') return true;
    return false;
  }
  if (root === 'albums') {
    return segs.length === 1 && url.searchParams.get('public') === 'true' && !url.searchParams.has('creator');
  }
  if (root === 'playlists') {
    return !url.searchParams.has('creator');
  }
  if (root === 'creators' && segs.length === 3 && segs[2] === 'social') {
    return true;
  }
  return false;
}

export type { FundingSource };

export interface CreditRequestContext {
  userAddress: string;
  authToken?: string | null;
  preferredSource?: FundingSource;
  creditToken?: string | null;
  creditAddress?: string | null;
  creditNetwork?: string | null;
  creditAvailableAtomics?: string;
  sessionAvailableAtomics?: string;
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

function hasCreditBudget(): boolean {
  return Boolean(creditContext?.creditToken && parseAtomics(creditContext.creditAvailableAtomics) > 0n);
}

function hasSessionBudget(): boolean {
  return Boolean(compose.keys.currentToken());
}

export function hasStreamBudget(): boolean {
  return hasCreditBudget() || hasSessionBudget();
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
  const creditAvail = hasCreditBudget();
  const sessionAvail = hasSessionBudget();
  const pref = creditContext?.preferredSource;

  if (isStreamCheckpointPath(pathname) || isStreamAuthPath(pathname)) {
    const streamOrder: FundingSource[] = ['credit', 'session'];
    const fundedStream: Record<'credit' | 'session', boolean> = {
      credit: creditAvail,
      session: sessionAvail,
    };
    const streamCandidates: FundingSource[] = [];
    if ((pref === 'credit' || pref === 'session') && fundedStream[pref]) {
      streamCandidates.push(pref);
    }
    for (const source of streamOrder) {
      if (fundedStream[source as 'credit' | 'session'] && !streamCandidates.includes(source)) {
        streamCandidates.push(source);
      }
    }
    if (streamCandidates.length === 0) {
      streamCandidates.push(creditContext?.creditToken ? 'credit' : 'session');
    }
    return streamCandidates;
  }

  if (creditContext?.creditSource === 'promo') {
    return ['promo'];
  }

  const hasUser = Boolean(creditContext?.userAddress);
  const promoAvail = hasUser ? parseAtomics(creditContext?.promoAvailableAtomics) > 0n : false;

  const eligibleOrder: FundingSource[] = ['promo', 'credit', 'session'];
  const fundedMap: Record<FundingSource, boolean> = {
    promo: promoAvail,
    credit: creditAvail,
    session: sessionAvail,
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
    candidates.push(creditContext?.creditToken ? 'credit' : 'session');
  }
  return candidates;
}

export interface StreamBilling {
  source: 'credit' | 'session';
  token: string | null;
  account: string;
  network: string;
  walletToken: string | null;
}

export function captureStreamBilling(account: string): StreamBilling[] {
  const wallet = compose.wallets.current();
  const sessionToken = compose.keys.currentToken();
  const creditAvail = hasCreditBudget();
  const pref = creditContext?.preferredSource;

  const creditEntry: StreamBilling | null = creditAvail
    ? {
      source: 'credit',
      token: creditContext?.creditToken ?? null,
      account: creditContext?.creditAddress || account || creditContext?.userAddress || wallet.address || '',
      network: creditContext?.creditNetwork || wallet.network || '',
      walletToken: creditContext?.authToken || null,
    }
    : null;

  const sessionEntry: StreamBilling | null = sessionToken
    ? {
      source: 'session',
      token: sessionToken,
      account: account || creditContext?.userAddress || wallet.address || '',
      network: wallet.network || '',
      walletToken: creditContext?.authToken || null,
    }
    : null;

  const ordered: StreamBilling[] = [];
  if (pref === 'session') {
    if (sessionEntry) ordered.push(sessionEntry);
    if (creditEntry) ordered.push(creditEntry);
  } else {
    if (creditEntry) ordered.push(creditEntry);
    if (sessionEntry) ordered.push(sessionEntry);
  }

  if (ordered.length > 0) return ordered;
  return [{
    source: 'session',
    token: null,
    account: account || creditContext?.userAddress || wallet.address || '',
    network: wallet.network || '',
    walletToken: creditContext?.authToken || null,
  }];
}

function extractKeyBudget(headers: Headers) {
  const limitWei = headers.get('x-key-budget-limit') ?? undefined;
  const usedWei = headers.get('x-key-budget-used') ?? undefined;
  const lockedWei = headers.get('x-key-budget-reserved') ?? undefined;
  const remainingWei = headers.get('x-key-budget-remaining') ?? undefined;
  if (!limitWei && !usedWei && !lockedWei && !remainingWei) return null;
  return { limitWei, usedWei, lockedWei, remainingWei };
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

export async function request(
  input: RequestInfo | URL,
  init?: Parameters<ComposeSDK['fetch']>[1],
): Promise<Response> {
  let target = input;
  if (typeof target === 'string' && !target.startsWith('http://') && !target.startsWith('https://')) {
    const normalized = target.startsWith('/') ? target : `/${target}`;
    target = `${API_URL}${normalized}`;
  }

  const url = new URL(typeof target === 'string' ? target : target instanceof URL ? target.href : target.url);
  const isApiOrigin = url.origin === new URL(API_URL).origin;

  if (!isApiOrigin) {
    return compose.fetch(target, init);
  }

  // Public unauthenticated GET/HEAD reads omit custom auth/billing headers so browsers issue
  // simple CORS requests (zero OPTIONS preflight round-trips) and reuse HTTP Cache-Control.
  if (isPublicRead(url, init)) {
    const method = (init?.method || 'GET').toUpperCase();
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
      baseUrl: API_URL,
      userAgent: 'rawchunks-web',
      key: init.key ?? undefined,
      userAddress: init.userAddress,
      network: init.network,
      storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: (reqInput, reqInit) => globalThis.fetch(reqInput, { credentials: 'include', ...reqInit }),
    });
    const scoped = <T extends { userAddress?: string | null; network?: string | null }>(event: T): T => ({
      ...event,
      userAddress: event.userAddress || init.userAddress || null,
      network: event.network || init.network || null,
    });
    const disposers = [
      playback.events.on('budget', (event) => compose.events.emit('budget', scoped(event))),
      playback.events.on('receipt', (event) => compose.events.emit('receipt', scoped(event))),
      playback.events.on('sessionInvalid', (event) => compose.events.emit('sessionInvalid', scoped(event))),
    ];
    try {
      const response = await playback.fetch(target, init);
      const keyBudget = extractKeyBudget(response.headers);
      if (keyBudget) {
        emitCreditBudget({
          ...keyBudget,
          userAddress: init.userAddress || creditContext?.creditAddress || creditContext?.userAddress || null,
          network: (init.network as string | undefined) || creditContext?.creditNetwork || null,
        });
      } else if (
        response.ok &&
        Boolean(init.key && creditContext?.creditToken && init.key === creditContext.creditToken) &&
        !response.headers.get('x-session-budget-remaining')
      ) {
        emitCreditCharge();
      }
      return response;
    } finally {
      disposers.forEach((dispose) => dispose());
    }
  }

  const effectiveUserAddress = init?.userAddress || creditContext?.userAddress || addressGetter?.() || currentWallet.address || '';
  const effectiveNetwork = init?.network ?? (currentWallet.network as any) ?? undefined;

  if (
    isCreditsPath(url.pathname) ||
    isCheckoutPath(url.pathname) ||
    isPayoutsPath(url.pathname) ||
    isSongLicensePath(url.pathname)
  ) {
    const retryableAuthPath =
      isCheckoutPath(url.pathname) || isPayoutsPath(url.pathname) || isSongLicensePath(url.pathname);
    const headers = new Headers(init?.headers);
    headers.delete('x-credit-source');
    for (const name of ['authorization', 'payment-signature', 'x-x402-max-amount-wei']) {
      headers.delete(name);
    }
    if (creditContext?.authToken && !headers.has('x-wallet-auth-token')) {
      headers.set('x-wallet-auth-token', creditContext.authToken);
    }
    if (creditContext?.userAddress && !headers.has('x-session-user-address')) {
      headers.set('x-session-user-address', creditContext.userAddress);
    }
    if (effectiveUserAddress && !headers.has('x-session-user-address')) {
      headers.set('x-session-user-address', effectiveUserAddress);
    }
    let signedSession = getSignedSessionToken(effectiveUserAddress);
    if (!signedSession && !headers.has('x-wallet-auth-token') && effectiveUserAddress && sessionEnsurer) {
      signedSession = await ensureSignedSessionWithCooldown(effectiveUserAddress);
    }
    if (signedSession) {
      headers.set('x-session-token', signedSession);
    }
    let response = await transport.fetch(target, {
      ...init,
      headers: Object.fromEntries(headers.entries()),
      userAddress: effectiveUserAddress || undefined,
      network: effectiveNetwork,
      key: null,
      paymentMode: 'key',
      paymentSignature: undefined,
    });
    if (
      retryableAuthPath &&
      response.status === 401 &&
      effectiveUserAddress &&
      sessionEnsurer &&
      !headers.has('x-session-retry')
    ) {
      setSignedSessionToken(null);
      const refreshed = await ensureSignedSessionWithCooldown(effectiveUserAddress);
      if (refreshed) {
        headers.set('x-session-token', refreshed);
        headers.set('x-session-retry', '1');
        response = await transport.fetch(target, {
          ...init,
          headers: Object.fromEntries(headers.entries()),
          userAddress: effectiveUserAddress || undefined,
          network: effectiveNetwork,
          key: null,
          paymentMode: 'key',
          paymentSignature: undefined,
        });
      }
    }
    return response;
  }

  const candidates = buildCandidateSources(url.pathname);
  let lastResponse: Response | null = null;
  let usedSource: FundingSource = candidates[0];

  for (let i = 0; i < candidates.length; i++) {
    const source = candidates[i];
    usedSource = source;
    const usePrepaidCredits = source === 'promo' && Boolean(effectiveUserAddress);
    const useCreditKey = source === 'credit';
    const headers = new Headers(init?.headers);
    headers.delete('x-wallet-auth-token');
    headers.delete('x-credit-source');

    const candidateUser = useCreditKey
      ? (creditContext?.creditAddress || effectiveUserAddress)
      : effectiveUserAddress;
    const candidateNetwork = useCreditKey
      ? ((creditContext?.creditNetwork as any) || effectiveNetwork)
      : effectiveNetwork;

    if (creditContext?.authToken) {
      headers.set('x-wallet-auth-token', creditContext.authToken);
    }
    if (candidateUser) {
      headers.set('x-session-user-address', candidateUser);
    }
    if (candidateNetwork) {
      headers.set('x-network-id', String(candidateNetwork));
    }

    if (usePrepaidCredits) {
      headers.set('x-credit-source', source);
      for (const name of ['authorization', 'payment-signature', 'x-x402-max-amount-wei']) {
        headers.delete(name);
      }
    }

    const activeKey = init && 'key' in init
      ? init.key
      : useCreditKey
        ? (creditContext?.creditToken ?? null)
        : currentToken;
    let signedSession = getSignedSessionToken(candidateUser);
    if (
      !signedSession &&
      !headers.has('x-wallet-auth-token') &&
      !activeKey &&
      candidateUser &&
      sessionEnsurer
    ) {
      signedSession = await ensureSignedSessionWithCooldown(candidateUser);
    }
    if (signedSession) {
      headers.set('x-session-token', signedSession);
    }

    let response = await transport.fetch(target, {
      ...init,
      headers: Object.fromEntries(headers.entries()),
      userAddress: candidateUser || undefined,
      network: candidateNetwork,
      ...(usePrepaidCredits
        ? { key: null, paymentMode: 'key', paymentSignature: undefined }
        : { key: activeKey }),
    });

    if (
      (response.status === 401 || (response.status === 403 && !headers.has('x-session-token'))) &&
      candidateUser &&
      sessionEnsurer &&
      !headers.has('x-session-retry')
    ) {
      setSignedSessionToken(null);
      const refreshed = await ensureSignedSessionWithCooldown(candidateUser);
      if (refreshed) {
        headers.set('x-session-token', refreshed);
        headers.set('x-session-retry', '1');
        response = await transport.fetch(target, {
          ...init,
          headers: Object.fromEntries(headers.entries()),
          userAddress: candidateUser || undefined,
          network: candidateNetwork,
          ...(usePrepaidCredits
            ? { key: null, paymentMode: 'key', paymentSignature: undefined }
            : { key: activeKey }),
        });
      }
    }

    lastResponse = response;
    if (response.status !== 402 || i === candidates.length - 1) {
      break;
    }
  }

  if (lastResponse) {
    const keyBudget = extractKeyBudget(lastResponse.headers);
    if (keyBudget) {
      emitCreditBudget({
        ...keyBudget,
        userAddress: usedSource === 'credit'
          ? (creditContext?.creditAddress || effectiveUserAddress || null)
          : (effectiveUserAddress || null),
        network: usedSource === 'credit'
          ? (creditContext?.creditNetwork || (effectiveNetwork as string | undefined) || null)
          : ((effectiveNetwork as string | undefined) || null),
      });
    } else if (
      lastResponse.ok &&
      (lastResponse.headers.get('x-credit-hold-id') ||
        (usedSource === 'credit' && !lastResponse.headers.get('x-session-budget-remaining')))
    ) {
      emitCreditCharge();
    }
  }

  if (lastResponse && lastResponse.status === 402) {
    const isStream = isStreamAuthPath(url.pathname) || isStreamCheckpointPath(url.pathname);
    void openGate({
      steps: ['login', 'funding'],
      action: isStream ? 'stream' : 'studio',
      reason: isStream && hasPromoCreditsOnly()
        ? 'Welcome credits are for Studio creation only. Add credits to stream.'
        : 'Out of credits. Add credits to continue.',
      force: true,
    });
  }

  return lastResponse!;
}

export async function requestJson<T>(
  input: RequestInfo | URL,
  init?: Parameters<ComposeSDK['fetch']>[1],
  fallbackError = 'Request failed',
): Promise<T> {
  const response = await request(input, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof (data as { error?: unknown })?.error === 'string' && (data as { error: string }).error
      ? (data as { error: string }).error
      : fallbackError;
    throw new Error(message);
  }
  return data as T;
}

export const api = {
  baseUrl: API_URL,
  fetch: request,
  json: requestJson,
  getSignedSessionToken,
  getSignedSessionPayload,
  setSignedSessionToken,
  registerSessionEnsurer,
};
