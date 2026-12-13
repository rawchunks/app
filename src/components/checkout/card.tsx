import React, { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CreditCard,
  Globe,
  Loader2,
  Mail,
  Trash2,
} from 'lucide-react';
import type {
  AuthenticationResult,
  CollectPaymentMethodOnCompletionRequest,
  CollectPaymentMethodOptions,
  KycInfo,
} from '@stripe/crypto';
import type { EvmNetworkId, NetworkId, SolanaNetworkId } from '@compose-market/sdk/chains';
import * as thirdwebReact from 'thirdweb/react';
import { useActiveAccount, useAdminWallet } from 'thirdweb/react';
import { Button } from '@/components/ui/button';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { getChainByNetwork, isEvmNetwork, isSolanaNetwork } from '@/lib/chain/registry';
import { getSmartAccountAdminWallet } from '@/lib/evm/wallet';
import { credits as formatCredits } from '@/lib/format';
import {
  authorizeOnrampSession,
  checkoutOnrampSession,
  cleanError,
  clearCoordinatorAuthed,
  clearLinkIntentCache,
  clearSavedOnrampEmail,
  createCoordinator,
  createLinkIntent,
  createOnrampSession,
  deletePaymentToken,
  ensureSvmDelegateApproved,
  ERROR_MESSAGES,
  exchangeLinkTokens,
  Fault,
  fetchOnrampConfig,
  fetchOnrampCustomer,
  fetchOnrampQuote,
  fetchOnrampSession,
  invalidateOnrampCustomer,
  isCoordinatorAuthed,
  isCoordinatorAuthError,
  isDocumentRequiredFault,
  markCoordinatorAuthed,
  peekCoordinator,
  peekLinkIntent,
  peekOnrampConfig,
  peekOnrampCustomer,
  peekOnrampQuote,
  readSavedOnrampEmail,
  sanitizeSessionError,
  signEip3009Authorization,
  signSvmDepositAuthorization,
  signWalletOwnershipChallenge,
  stripeNetwork,
  writeSavedOnrampEmail,
  type Config,
  type Coordinator,
  type Credit,
  type Customer,
  type Limits,
  type Mandate,
  type Method,
  type Purpose,
  type Quote,
  type Session,
  type Signer,
} from '@/lib/onramp';
import { cn } from '@/lib/utils';

const LazyKyc = lazy(() => import('./kyc').then((mod) => ({ default: mod.Kyc })));

export type Step =
  | 'loading'
  | 'unsupported'
  | 'email'
  | 'register'
  | 'auth'
  | 'kyc'
  | 'verifying'
  | 'documents'
  | 'payment'
  | 'processing'
  | 'failed';

export interface Props {
  purpose: Purpose;
  network: NetworkId;
  walletAddress: string;
  destinationAmount: string;
  destinationAtomics?: string;
  asset?: string;
  decimals?: number;
  rpcUrl?: string;
  assetAddress?: string;
  creditsLabel?: string;
  cancelLabel?: string;
  notice?: string;
  onFunded?: (session: Session, credit: Credit) => Promise<void> | void;
  onFulfilled?: (session: Session) => Promise<void> | void;
  onStepChange?: (step: Step) => void;
  onSwitchCrypto?: () => void;
  onCancel: () => void;
}

interface Collect extends CollectPaymentMethodOptions {
  preferred_payment_method?: string;
  country_hint?: string;
}

interface Completion extends CollectPaymentMethodOnCompletionRequest {
  kycInfo?: KycInfo;
}

const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 90_000;
const KYC_POLL_INTERVAL_MS = 1_500;
const KYC_POLL_TIMEOUT_MS = 30_000;

const PENDING_VERIFICATION_STATUSES = new Set<string>(['pending', 'processing', 'in_progress']);

const ACCEPTED_BRANDS = [
  { id: 'apple-pay', src: '/payments/apple-pay.svg', alt: 'Apple Pay' },
  { id: 'google-pay', src: '/payments/google-pay.svg', alt: 'Google Pay' },
  { id: 'visa', src: '/payments/visa.svg', alt: 'Visa' },
  { id: 'mastercard', src: '/payments/mastercard.svg', alt: 'Mastercard' },
  { id: 'link', src: '/payments/link.svg', alt: 'Link' },
] as const;

function isValidEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 5) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) <= 32) return false;
  }
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at >= trimmed.length - 3) return false;
  const dot = trimmed.indexOf('.', at + 2);
  return dot > at + 1 && dot < trimmed.length - 1;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function currencySymbol(currency: string): string {
  return currency.trim().toLowerCase() === 'eur' ? '€' : '$';
}

function formatMoney(raw: string | number | null | undefined, currency: string): string | null {
  if (raw === null || raw === undefined) return null;
  const num = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(num)) return null;
  return `${currencySymbol(currency)}${num.toFixed(2)}`;
}

function parseFeePart(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

export function computeFeeTotal(quote: Quote | null | undefined): number | null {
  if (!quote) return null;
  const net = parseFeePart(quote.networkFee);
  const tx = parseFeePart(quote.transactionFee);
  if (net === null && tx === null) return null;
  const total = (net ?? 0) + (tx ?? 0);
  return total > 0 ? total : null;
}

export function maxCardLimitMajor(
  limits: Limits | null | undefined,
  sourceCurrency = 'usd',
): number | null {
  if (!limits) return null;
  const currency = sourceCurrency.trim().toLowerCase();
  const group =
    limits[`${currency}.fiat`] ??
    limits[currency] ??
    limits['usd.fiat'] ??
    limits['eur.fiat'] ??
    limits.usd ??
    limits.eur;
  const bucket = group?.card;
  if (!Array.isArray(bucket) || bucket.length === 0) return null;
  let maxMinor: number | null = null;
  for (const entry of bucket) {
    if (typeof entry?.limit === 'number' && Number.isFinite(entry.limit) && entry.limit >= 0) {
      if (maxMinor === null || entry.limit > maxMinor) {
        maxMinor = entry.limit;
      }
    }
  }
  return maxMinor === null ? null : maxMinor / 100;
}

export function stepForCustomer(
  customer: Customer,
  options?: { amountMajor?: number; sourceCurrency?: string },
): Step {
  const l0 = customer.kycTiers.find((tier) => tier.tier === 'l0');
  const l1 = customer.kycTiers.find((tier) => tier.tier === 'l1');
  const l2 = customer.kycTiers.find((tier) => tier.tier === 'l2');

  const hasPendingTier =
    l0?.status === 'pending' || l1?.status === 'pending' || l2?.status === 'pending';
  const hasPendingVerification = Boolean(
    customer.verifications?.some((entry) =>
      PENDING_VERIFICATION_STATUSES.has(entry.status.trim().toLowerCase()),
    ),
  );
  if (hasPendingTier || hasPendingVerification) {
    return 'verifying';
  }

  const region = customer.kycRegion?.trim().toLowerCase() ?? '';
  if (region === 'eu') {
    const fields = customer.providedFields ?? [];
    if (
      l2?.status === 'verified' &&
      fields.includes('identifiers') &&
      fields.includes('attestation')
    ) {
      return 'payment';
    }
    return 'kyc';
  }

  const limitMajor = maxCardLimitMajor(customer.limits, options?.sourceCurrency ?? 'usd');
  const amount = options?.amountMajor;

  if (l2?.status === 'verified') {
    return 'payment';
  }
  if (l1?.status === 'verified') {
    if (
      typeof amount === 'number' &&
      amount > 0 &&
      limitMajor !== null &&
      amount > limitMajor &&
      customer.l2FallbackEligible
    ) {
      return 'documents';
    }
    return 'payment';
  }
  if (l0?.status === 'verified') {
    if (limitMajor === null || !(typeof amount === 'number' && amount > 0) || amount <= limitMajor) {
      return 'payment';
    }
    if (customer.l2FallbackEligible) {
      return 'documents';
    }
    return 'kyc';
  }
  if (customer.l2FallbackEligible === true) {
    return 'documents';
  }
  return 'kyc';
}

function brandLogoSrc(method: Method): string | null {
  const walletType = method.walletType?.trim().toLowerCase() ?? '';
  if (walletType === 'apple_pay') return '/payments/apple-pay.svg';
  if (walletType === 'google_pay') return '/payments/google-pay.svg';
  const brand = method.brand?.trim().toLowerCase() ?? '';
  if (brand === 'visa') return '/payments/visa.svg';
  if (brand === 'mastercard') return '/payments/mastercard.svg';
  if (brand === 'amex' || brand === 'american_express') return '/payments/amex.svg';
  if (method.type === 'link') return '/payments/link.svg';
  return null;
}

function formatSavedMethod(method: Method): string {
  if (method.type === 'card') {
    const brand = method.brand ? method.brand.toUpperCase() : 'CARD';
    const last4 = method.last4 ? ` •••• ${method.last4}` : '';
    return `${brand}${last4}`;
  }
  if (method.type === 'us_bank_account') {
    const bank = method.bankName || 'BANK';
    const last4 = method.last4 ? ` •••• ${method.last4}` : '';
    return `${bank}${last4}`;
  }
  return 'Card ready';
}

function isSettledSession(session: Session | null, purpose: Purpose): boolean {
  if (!session) return false;
  if (purpose === 'license') {
    return session.status === 'fulfilled' || session.status === 'funded';
  }
  return session.status === 'funded' && Boolean(session.credit);
}

const LinkChevron: React.FC = () => (
  <svg
    className="card-link-chevron"
    viewBox="0 0 12 12"
    width="12"
    height="12"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M4.2 2.4L7.8 6L4.2 9.6"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const Card: React.FC<Props> = ({
  purpose,
  network,
  walletAddress,
  destinationAmount,
  destinationAtomics,
  rpcUrl: rpcUrlProp,
  assetAddress: assetAddressProp,
  creditsLabel,
  cancelLabel = 'CANCEL',
  notice,
  onFunded,
  onFulfilled,
  onStepChange,
  onSwitchCrypto,
  onCancel,
}) => {
  const emailFieldId = useId();
  const account = useActiveAccount();
  const activeWallet =
    typeof thirdwebReact.useActiveWallet === 'function' ? thirdwebReact.useActiveWallet() : undefined;
  const adminWalletFromHook = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, adminWalletFromHook);
  const { activate, assertCurrent } = useSelectedUserAddress();

  const targetNetwork = useMemo(() => stripeNetwork(network), [network]);

  // Synchronous Frame-1 cache hydration (#313)
  const initialConfig = useMemo(() => peekOnrampConfig(), []);
  const initialProfile = useMemo(
    () => peekOnrampCustomer(walletAddress, { network, walletAddress }),
    [network, walletAddress],
  );
  const initialCoordinator = useMemo(
    () => peekCoordinator(initialConfig?.publishableKey),
    [initialConfig?.publishableKey],
  );
  const initialCurrency = useMemo(
    () =>
      initialProfile?.customer?.kycRegion === 'eu'
        ? 'eur'
        : (initialConfig?.geo?.sourceCurrency ?? 'usd'),
    [initialConfig?.geo?.sourceCurrency, initialProfile?.customer?.kycRegion],
  );
  const initialQuote = useMemo(
    () =>
      peekOnrampQuote(
        {
          network,
          destinationAmount,
          sourceCurrency: initialCurrency,
        },
        { allowStale: true },
      ),
    [destinationAmount, initialCurrency, network],
  );
  const initialEmail = useMemo(
    () => initialProfile?.customer?.email?.trim() || readSavedOnrampEmail(walletAddress) || '',
    [initialProfile?.customer?.email, walletAddress],
  );
  const initialPrefetchedIntentId = useMemo(() => {
    if (
      !initialProfile?.authenticated ||
      !initialProfile.customer ||
      !initialConfig?.publishableKey ||
      !initialCoordinator ||
      isCoordinatorAuthed(initialConfig.publishableKey, walletAddress) ||
      !isValidEmail(initialEmail)
    ) {
      return null;
    }
    const cached = peekLinkIntent(initialEmail, walletAddress);
    return cached?.exists && cached.authIntentId ? cached.authIntentId : null;
  }, [
    initialConfig?.publishableKey,
    initialCoordinator,
    initialEmail,
    initialProfile?.authenticated,
    initialProfile?.customer,
    walletAddress,
  ]);

  const [config, setConfig] = useState<Config | null>(initialConfig);
  const [coordinator, setCoordinator] = useState<Coordinator | null>(initialCoordinator);
  const [customer, setCustomer] = useState<Customer | null>(initialProfile?.customer ?? null);
  const [quote, setQuote] = useState<Quote | null>(initialQuote);

  const [email, setEmail] = useState<string>(() => initialEmail);
  const [authIntentId, setAuthIntentId] = useState<string | null>(() => initialPrefetchedIntentId);
  const [selectedToken, setSelectedToken] = useState<string | null>(
    () => initialProfile?.customer?.paymentTokens?.[0]?.id ?? null,
  );
  const [addingMethod, setAddingMethod] = useState<boolean>(false);
  const [deletingTokenId, setDeletingTokenId] = useState<string | null>(null);
  const [prefillKyc, setPrefillKyc] = useState<KycInfo | null>(null);

  const [step, setStep] = useState<Step>(() => {
    if (!targetNetwork) return 'failed';
    if (initialConfig?.geo?.supported === false) return 'unsupported';
    if (
      initialProfile?.authenticated &&
      initialProfile.customer &&
      initialConfig?.publishableKey &&
      initialCoordinator &&
      isCoordinatorAuthed(initialConfig.publishableKey, walletAddress)
    ) {
      return stepForCustomer(initialProfile.customer, {
        amountMajor: Number.parseFloat(destinationAmount),
        sourceCurrency: initialCurrency,
      });
    }
    if (initialPrefetchedIntentId) {
      return 'auth';
    }
    if (!initialProfile?.authenticated) {
      return 'email';
    }
    return 'loading';
  });

  const [embedMounted, setEmbedMounted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    !targetNetwork ? (ERROR_MESSAGES.get('unsupported_network') ?? 'Card checkout is unavailable.') : null,
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [verifyPollNonce, setVerifyPollNonce] = useState(0);
  const [verifyDelayed, setVerifyDelayed] = useState(false);

  // R9-1: Post-payment processing state & idempotent completion retry
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [latestSession, setLatestSession] = useState<Session | null>(null);
  const [pollDelayed, setPollDelayed] = useState(false);
  const [pollAttemptNonce, setPollAttemptNonce] = useState(0);

  const sourceCurrency = useMemo(
    () =>
      customer?.kycRegion === 'eu'
        ? 'eur'
        : (config?.geo?.sourceCurrency ?? 'usd'),
    [config?.geo?.sourceCurrency, customer?.kycRegion],
  );

  // Refs for pack-switch stability (R8-1) and async safety
  const destinationAmountRef = useRef(destinationAmount);
  destinationAmountRef.current = destinationAmount;
  const amountMajorRef = useRef<number>(
    Number.isFinite(Number.parseFloat(destinationAmount)) ? Number.parseFloat(destinationAmount) : 0,
  );
  amountMajorRef.current = Number.isFinite(Number.parseFloat(destinationAmount))
    ? Number.parseFloat(destinationAmount)
    : 0;
  const sourceCurrencyRef = useRef(sourceCurrency);
  sourceCurrencyRef.current = sourceCurrency;
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const configRef = useRef(config);
  configRef.current = config;
  const customerRef = useRef(customer);
  customerRef.current = customer;
  const coordinatorRef = useRef(coordinator);
  coordinatorRef.current = coordinator;
  const emailRef = useRef(email);
  emailRef.current = email;
  const stepRef = useRef(step);
  stepRef.current = step;
  const latestSessionRef = useRef<Session | null>(latestSession);
  latestSessionRef.current = latestSession;
  const onFundedRef = useRef(onFunded);
  onFundedRef.current = onFunded;
  const onFulfilledRef = useRef(onFulfilled);
  onFulfilledRef.current = onFulfilled;

  const authHostRef = useRef<HTMLDivElement | null>(null);
  const paymentHostRef = useRef<HTMLDivElement | null>(null);
  const authGenRef = useRef(0);
  const paymentGenRef = useRef(0);
  const autoReauthCountRef = useRef(0);
  const emailSwitchedRef = useRef(false);
  const emailDirtyRef = useRef(false);
  const pendingExchangeRef = useRef<Promise<unknown> | null>(null);
  const prefetchedAuthIntentRef = useRef<string | null>(initialPrefetchedIntentId);
  const retriedAuthIntentRef = useRef<string | null>(null);
  const completingRef = useRef(false);
  const completedRef = useRef(false);
  const scopeKeyRef = useRef(`${network}:${walletAddress}`);

  useEffect(() => {
    onStepChange?.(step);
  }, [onStepChange, step]);

  // R6-5: Reset mounted component state cleanly when network or walletAddress changes
  useEffect(() => {
    const nextScope = `${network}:${walletAddress}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    authGenRef.current += 1;
    paymentGenRef.current += 1;
    autoReauthCountRef.current = 0;
    emailSwitchedRef.current = false;
    emailDirtyRef.current = false;
    pendingExchangeRef.current = null;
    completingRef.current = false;
    completedRef.current = false;

    const cachedProfile = peekOnrampCustomer(walletAddress, { network, walletAddress });
    setCustomer(cachedProfile?.customer ?? null);
    setSelectedToken(cachedProfile?.customer?.paymentTokens?.[0]?.id ?? null);
    setEmail(cachedProfile?.customer?.email?.trim() || readSavedOnrampEmail(walletAddress) || '');
    setAuthIntentId(null);
    setAddingMethod(false);
    setActiveSessionId(null);
    setLatestSession(null);
    setPollDelayed(false);
    setVerifyDelayed(false);
    setEmbedMounted(false);
    setError(!stripeNetwork(network) ? (ERROR_MESSAGES.get('unsupported_network') ?? 'Card checkout is unavailable.') : null);
    setStep(!stripeNetwork(network) ? 'failed' : 'loading');
  }, [network, walletAddress]);

  const ensureCoordinator = useCallback(async (publishableKey?: string): Promise<Coordinator> => {
    const existing = coordinatorRef.current;
    if (existing) return existing;
    const pk = publishableKey || configRef.current?.publishableKey || (await fetchOnrampConfig()).publishableKey;
    const booted = await createCoordinator(pk);
    setCoordinator(booted);
    return booted;
  }, []);

  // R8-1: hydrateCustomer reads amountMajorRef & sourceCurrencyRef (ZERO destinationAmount dep!)
  const hydrateCustomer = useCallback(
    (nextCustomer: Customer) => {
      setCustomer(nextCustomer);
      if (nextCustomer.email) {
        setEmail(nextCustomer.email);
        writeSavedOnrampEmail(nextCustomer.email, walletAddress);
      }
      const nextStep = stepForCustomer(nextCustomer, {
        amountMajor: amountMajorRef.current,
        sourceCurrency: sourceCurrencyRef.current,
      });
      setSelectedToken((prev) => {
        if (prev && nextCustomer.paymentTokens.some((method) => method.id === prev)) {
          return prev;
        }
        return nextCustomer.paymentTokens[0]?.id ?? null;
      });
      setStep(nextStep);
    },
    [walletAddress],
  );

  const hydrateCustomerRef = useRef(hydrateCustomer);
  hydrateCustomerRef.current = hydrateCustomer;

  // R10-1: Re-evaluate US L0/L1 card limit step-up if user selects a pack exceeding their verified tier limit
  useEffect(() => {
    if (step !== 'payment' || !customer) return;
    const required = stepForCustomer(customer, {
      amountMajor: amountMajorRef.current,
      sourceCurrency,
    });
    if (required === 'kyc' || required === 'documents') {
      setAddingMethod(false);
      setStep(required);
    }
  }, [customer, destinationAmount, sourceCurrency, step]);

  // R3-3: Max-1 silent re-auth on coordinator session expiry
  const handleAuthExpired = useCallback(async () => {
    const pk = configRef.current?.publishableKey;
    clearCoordinatorAuthed(pk ?? null, walletAddress);
    clearLinkIntentCache(walletAddress);
    setAddingMethod(false);
    setEmbedMounted(false);

    const candidateEmail = (emailRef.current || customerRef.current?.email || readSavedOnrampEmail(walletAddress) || '').trim();
    if (autoReauthCountRef.current < 1 && isValidEmail(candidateEmail) && !emailSwitchedRef.current) {
      autoReauthCountRef.current += 1;
      try {
        const [booted, intent] = await Promise.all([
          ensureCoordinator(pk),
          createLinkIntent(candidateEmail, walletAddress, { fresh: true }),
        ]);
        if (booted && intent.exists && intent.authIntentId) {
          setError(null);
          setAuthIntentId(intent.authIntentId);
          setStep('auth');
          return;
        }
      } catch {
        // Fall through cleanly to manual email re-authentication
      }
    }

    setAuthIntentId(null);
    setError(ERROR_MESSAGES.get('crypto_onramp_invalid_customer') ?? 'Your checkout sign-in expired. Please sign in again.');
    setStep('email');
  }, [ensureCoordinator, walletAddress]);

  const handleAuthExpiredRef = useRef(handleAuthExpired);
  handleAuthExpiredRef.current = handleAuthExpired;

  // R8-1: Bootstrap effect NEVER depends on destinationAmount or hydrateCustomer!
  useEffect(() => {
    if (!targetNetwork) {
      setError(ERROR_MESSAGES.get('unsupported_network') ?? 'Card checkout is unavailable.');
      setStep('failed');
      return;
    }

    const controller = new AbortController();

    void (async () => {
      try {
        const [cfg, profile] = await Promise.all([
          fetchOnrampConfig(controller.signal),
          fetchOnrampCustomer(walletAddress, {
            network,
            walletAddress,
            signal: controller.signal,
          }).catch((err) => {
            if (err instanceof Error && err.name === 'AbortError') throw err;
            return { authenticated: false, customer: null };
          }),
        ]);
        if (controller.signal.aborted) return;
        setConfig(cfg);

        if (cfg.geo?.supported === false) {
          setStep('unsupported');
          return;
        }

        // Kick off coordinator boot in background without blocking the email form
        const coordTask = ensureCoordinator(cfg.publishableKey).catch(() => null);

        if (emailSwitchedRef.current || (stepRef.current !== 'loading' && stepRef.current !== 'email')) {
          return;
        }

        if (profile.authenticated && profile.customer) {
          setCustomer(profile.customer);
          const knownEmail =
            profile.customer.email?.trim() || readSavedOnrampEmail(walletAddress) || '';
          if (knownEmail && !emailDirtyRef.current) {
            setEmail(knownEmail);
          }

          const alreadyAuthed = isCoordinatorAuthed(cfg.publishableKey, walletAddress);
          const hadCachedIntent =
            !alreadyAuthed && isValidEmail(knownEmail)
              ? Boolean(peekLinkIntent(knownEmail, walletAddress))
              : false;
          // Overlap Link intent fetch with coordinator boot so Link mounts on the first ready tick
          const intentTask =
            !alreadyAuthed && isValidEmail(knownEmail)
              ? createLinkIntent(knownEmail, walletAddress, { signal: controller.signal })
                  .then((intent) => ({ ok: true as const, intent }))
                  .catch((intentErr) => ({ ok: false as const, intentErr }))
              : null;

          const booted = await coordTask;
          if (
            controller.signal.aborted ||
            emailSwitchedRef.current ||
            (stepRef.current !== 'loading' && stepRef.current !== 'email')
          ) {
            return;
          }
          if (!booted) {
            setError(ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.');
            setStep('failed');
            return;
          }

          if (isCoordinatorAuthed(cfg.publishableKey, walletAddress)) {
            hydrateCustomerRef.current(profile.customer);
            return;
          }

          // #313 Returning-user 0ms re-auth fast-path (reuses prefetched Link intent if present)
          if (intentTask) {
            const outcome = await intentTask;
            if (controller.signal.aborted || emailSwitchedRef.current) return;
            if (outcome.ok) {
              if (outcome.intent.exists && outcome.intent.authIntentId) {
                prefetchedAuthIntentRef.current = hadCachedIntent ? outcome.intent.authIntentId : null;
                setAuthIntentId(outcome.intent.authIntentId);
                setStep('auth');
                return;
              }
            } else {
              // Fall back cleanly to email form
              setError(cleanError(outcome.intentErr, 'Sign in to your checkout account to continue.'));
            }
          }
          setStep('email');
          return;
        }

        // Unauthenticated user stays cleanly on Frame-1 email form (non-blocking)
        if (stepRef.current === 'loading') {
          setStep('email');
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(cleanError(err, 'Card checkout could not load. Check your connection and try again.'));
        setStep('failed');
      }
    })();

    return () => {
      controller.abort();
    };
  }, [ensureCoordinator, network, retryNonce, targetNetwork, walletAddress]);

  // Quote fetch effect — ONLY updates Order Summary & quote on pack switch (R8-1!)
  useEffect(() => {
    if (!targetNetwork) return;
    if (config?.geo?.supported === false) return;
    const fresh = peekOnrampQuote({
      network,
      destinationAmount,
      sourceCurrency,
    });
    if (fresh) {
      setQuote(fresh);
      return;
    }
    const stale = peekOnrampQuote(
      {
        network,
        destinationAmount,
        sourceCurrency,
      },
      { allowStale: true },
    );
    if (stale) {
      setQuote(stale);
    }

    const controller = new AbortController();
    void fetchOnrampQuote(
      { network, destinationAmount, sourceCurrency },
      controller.signal,
    )
      .then((nextQuote) => {
        if (!controller.signal.aborted) setQuote(nextQuote);
      })
      .catch(() => {
        // Keep Order Summary usable with base amount if quote transiently fails
      });

    return () => {
      controller.abort();
    };
  }, [config?.geo?.supported, destinationAmount, network, sourceCurrency, targetNetwork]);

  // R9-1: Idempotent completion handler (wallet tx / credit sync) — NEVER recharges card!
  const invokeCompletion = useCallback(
    async (target: Session) => {
      if (completingRef.current || completedRef.current) return;
      completingRef.current = true;
      setBusy(true);
      setError(null);
      setPollDelayed(false);
      latestSessionRef.current = target;
      setLatestSession(target);

      try {
        if (purpose === 'license') {
          if (onFulfilledRef.current) {
            await onFulfilledRef.current(target);
          }
        } else if (target.credit && onFundedRef.current) {
          await onFundedRef.current(target, target.credit);
        }
        completedRef.current = true;
      } catch (err) {
        latestSessionRef.current = target;
        setLatestSession(target);
        setError(
          cleanError(
            err,
            purpose === 'license'
              ? 'Payment received, but license confirmation could not finish. Click Retry to complete without paying again.'
              : 'Payment received, but credit balance sync could not finish. Click Retry to complete without paying again.',
          ),
        );
        setPollDelayed(true);
      } finally {
        completingRef.current = false;
        setBusy(false);
      }
    },
    [purpose],
  );

  const invokeCompletionRef = useRef(invokeCompletion);
  invokeCompletionRef.current = invokeCompletion;

  // R9-1: AbortController-managed post-payment polling effect on `step === 'processing'`
  useEffect(() => {
    if (step !== 'processing' || !activeSessionId) return;
    if (completedRef.current) return;

    // If session already settled (e.g. awaiting user Retry after completion error), do not re-poll
    if (isSettledSession(latestSessionRef.current, purpose)) {
      return;
    }

    const controller = new AbortController();

    void (async () => {
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (!controller.signal.aborted && Date.now() < deadline) {
        try {
          const current = await fetchOnrampSession(activeSessionId, walletAddress, controller.signal);
          if (controller.signal.aborted) return;
          latestSessionRef.current = current;
          setLatestSession(current);

          if (current.status === 'failed') {
            setError(sanitizeSessionError(current.lastError));
            setStep('failed');
            return;
          }

          if (isSettledSession(current, purpose)) {
            await invokeCompletionRef.current(current);
            return;
          }
        } catch (pollErr) {
          if (controller.signal.aborted) return;
          if (pollErr instanceof Fault && (pollErr.status === 404 || pollErr.status === 403)) {
            setError(cleanError(pollErr));
            setStep('failed');
            return;
          }
          // Transient network / 5xx error: keep polling until POLL_TIMEOUT_MS!
        }

        await sleepAbortable(POLL_INTERVAL_MS, controller.signal);
      }

      if (!controller.signal.aborted) {
        setPollDelayed(true);
        setError(
          ERROR_MESSAGES.get('session_timeout') ??
            'Payment confirmation is taking longer than expected. Click Check Again shortly.',
        );
      }
    })();

    return () => {
      controller.abort();
    };
  }, [activeSessionId, pollAttemptNonce, purpose, step, walletAddress]);

  const handleProcessingRetry = useCallback(() => {
    const settled = latestSessionRef.current;
    if (isSettledSession(settled, purpose) && settled) {
      void invokeCompletionRef.current(settled);
      return;
    }
    setError(null);
    setPollDelayed(false);
    setPollAttemptNonce((n) => n + 1);
  }, [purpose]);

  // R3-2: Auto-poll customer KYC status while `step === 'verifying'`
  useEffect(() => {
    if (step !== 'verifying') return;
    const controller = new AbortController();
    setVerifyDelayed(false);

    void (async () => {
      const deadline = Date.now() + KYC_POLL_TIMEOUT_MS;
      while (!controller.signal.aborted && Date.now() < deadline) {
        await sleepAbortable(KYC_POLL_INTERVAL_MS, controller.signal);
        if (controller.signal.aborted) return;
        try {
          const profile = await fetchOnrampCustomer(walletAddress, {
            fresh: true,
            network,
            walletAddress,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (profile.authenticated && profile.customer) {
            const nextStep = stepForCustomer(profile.customer, {
              amountMajor: amountMajorRef.current,
              sourceCurrency: sourceCurrencyRef.current,
            });
            if (nextStep !== 'verifying') {
              hydrateCustomerRef.current(profile.customer);
              return;
            }
          }
        } catch {
          // Keep polling until deadline
        }
      }
      if (!controller.signal.aborted) {
        setVerifyDelayed(true);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [network, step, verifyPollNonce, walletAddress]);

  // R8-1 & R9-5 & R3-3: Authenticate effect (NEVER depends on destinationAmount or hydrateCustomer!)
  useEffect(() => {
    if (step !== 'auth' || !coordinator || !authIntentId) return;
    const gen = ++authGenRef.current;
    let active = true;
    const host = authHostRef.current;
    if (host) host.replaceChildren();
    setEmbedMounted(false);
    setError(null);

    void (async () => {
      try {
        const el = await coordinator.authenticate(authIntentId, (result: AuthenticationResult) => {
          if (!active || authGenRef.current !== gen) return;
          if (result.result === 'success' && result.crypto_customer_id) {
            const pk = configRef.current?.publishableKey;
            if (pk) markCoordinatorAuthed(pk, walletAddress);
            autoReauthCountRef.current = 0;

            const currentEmail = emailRef.current.trim();
            const exchangePromise = exchangeLinkTokens(
              {
                authIntentId,
                customerId: result.crypto_customer_id,
                ...(currentEmail ? { email: currentEmail } : {}),
              },
              walletAddress,
            );
            pendingExchangeRef.current = exchangePromise;

            // #313 0ms fast-path: if we already have an authenticated customer profile, advance right away
            // while exchangeLinkTokens finishes in parallel (executePayment awaits pendingExchangeRef!)
            if (customerRef.current) {
              hydrateCustomerRef.current(customerRef.current);
              void exchangePromise
                .then(() =>
                  fetchOnrampCustomer(walletAddress, {
                    fresh: true,
                    network,
                    walletAddress,
                  }),
                )
                .then((profile) => {
                  if (profile.authenticated && profile.customer && !emailSwitchedRef.current) {
                    setCustomer(profile.customer);
                  }
                })
                .catch(() => {
                  // executePayment will surface exchange failure if it did not complete
                })
                .finally(() => {
                  if (pendingExchangeRef.current === exchangePromise) {
                    pendingExchangeRef.current = null;
                  }
                });
              return;
            }

            void exchangePromise
              .then(() =>
                fetchOnrampCustomer(walletAddress, {
                  fresh: true,
                  network,
                  walletAddress,
                }),
              )
              .then((profile) => {
                if (authGenRef.current !== gen) return;
                if (profile.authenticated && profile.customer) {
                  hydrateCustomerRef.current(profile.customer);
                } else {
                  setStep('email');
                }
              })
              .catch((exchangeErr) => {
                if (authGenRef.current !== gen) return;
                setError(cleanError(exchangeErr, 'Could not complete sign-in. Please try again.'));
                setStep('email');
              })
              .finally(() => {
                if (pendingExchangeRef.current === exchangePromise) {
                  pendingExchangeRef.current = null;
                }
              });
            return;
          }

          if (result.result === 'abandoned') {
            setError('Sign-in was cancelled. Enter your email to continue.');
          } else {
            setError('Sign-in could not be completed. Please try again.');
          }
          setAuthIntentId(null);
          setStep('email');
        });

        if (!active || authGenRef.current !== gen) return;
        if (el && authHostRef.current) {
          authHostRef.current.replaceChildren(el);
          setEmbedMounted(true);
        }
        // When el === null (silent Link cookie re-auth), embedMounted stays false so spinner renders!
      } catch (err) {
        if (!active || authGenRef.current !== gen) return;
        const retryEmail = emailRef.current.trim();
        if (
          prefetchedAuthIntentRef.current === authIntentId &&
          retriedAuthIntentRef.current !== authIntentId &&
          isValidEmail(retryEmail)
        ) {
          retriedAuthIntentRef.current = authIntentId;
          prefetchedAuthIntentRef.current = null;
          try {
            const freshIntent = await createLinkIntent(retryEmail, walletAddress, { fresh: true });
            if (!active || authGenRef.current !== gen) return;
            if (freshIntent.exists && freshIntent.authIntentId) {
              setAuthIntentId(freshIntent.authIntentId);
              return;
            }
          } catch {
            // Fall through to surface the error cleanly below
          }
        }
        setError(cleanError(err, 'Could not start checkout verification. Please try again.'));
        setAuthIntentId(null);
        setStep('email');
      }
    })();

    return () => {
      active = false;
      if (host) host.replaceChildren();
    };
  }, [authIntentId, coordinator, network, step, walletAddress]);

  const executePayment = useCallback(
    async (tokenId: string, isBank = false) => {
      if (busy) return;
      if (!targetNetwork) {
        setError(ERROR_MESSAGES.get('unsupported_network') ?? 'Card checkout is unavailable.');
        return;
      }

      setBusy(true);
      setError(null);

      try {
        if (pendingExchangeRef.current) {
          await pendingExchangeRef.current;
        }

        const coord = await ensureCoordinator();

        // Ensure destination wallet is registered with Stripe consumer profile
        const existingWallets = customerRef.current?.wallets ?? [];
        const hasWallet = existingWallets.some(
          (w) =>
            w.network === targetNetwork &&
            (isEvmNetwork(network)
              ? w.address.toLowerCase() === walletAddress.toLowerCase()
              : w.address === walletAddress),
        );
        if (!hasWallet) {
          await coord.registerWalletAddress(walletAddress, targetNetwork);
        }

        const signer: Signer = { account, adminWallet };

        const createWithRecovery = async () => {
          const payload = {
            purpose,
            network,
            walletAddress,
            destinationAmount: destinationAmountRef.current,
            paymentToken: tokenId,
            sourceCurrency: sourceCurrencyRef.current,
          };
          try {
            return await createOnrampSession(payload, walletAddress);
          } catch (createErr) {
            if (createErr instanceof Fault) {
              const lower = createErr.code.trim().toLowerCase();
              if (lower === 'wallet_not_registered') {
                await coord.registerWalletAddress(walletAddress, targetNetwork);
                return createOnrampSession(payload, walletAddress);
              }
              if (
                lower === 'wallet_ownership_required' ||
                lower === 'wallet_ownership_challenge_required' ||
                lower === 'wallet_ownership_verification_required'
              ) {
                const challenge = await coord.getWalletOwnershipChallenge({
                  walletAddress,
                  network: targetNetwork,
                });
                const signature = await signWalletOwnershipChallenge({
                  network,
                  walletAddress,
                  message: challenge.message,
                  signer,
                });
                await coord.submitWalletOwnershipSignature({
                  challengeId: challenge.challengeId,
                  signature,
                });
                return createOnrampSession(payload, walletAddress);
              }
            }
            throw createErr;
          }
        };

        const prepared = await createWithRecovery();

        // Pre-checkout credit sweep authorization (topup only; license uses depositMode: 'none')
        if (purpose === 'topup' && prepared.channel) {
          if (prepared.channel.mode === 'evm-batch' && isEvmNetwork(network)) {
            const sweep = await signEip3009Authorization({
              network: network as EvmNetworkId,
              channel: prepared.channel,
              signer,
            });
            await authorizeOnrampSession(prepared.session.id, sweep, walletAddress);
          } else if (prepared.channel.mode === 'svm-batch' && isSolanaNetwork(network)) {
            const chainMeta = getChainByNetwork(network);
            const rpcUrl = rpcUrlProp ?? chainMeta?.rpcUrl;
            const assetAddress = assetAddressProp ?? chainMeta?.assetAddress;
            if (!rpcUrl || !assetAddress) {
              throw new Fault(
                ERROR_MESSAGES.get('deposit_unavailable') ?? 'Credit delivery is temporarily unavailable.',
                'deposit_unavailable',
                503,
                true,
              );
            }
            await ensureSvmDelegateApproved({
              network: network as SolanaNetworkId,
              rpcUrl,
              walletAddress,
              assetAddress,
              channel: prepared.channel,
              signer,
              activate,
              assertCurrent,
            });
            const svmAuth = await signSvmDepositAuthorization({
              network: network as SolanaNetworkId,
              walletAddress,
              channel: prepared.channel,
              signer,
            });
            await authorizeOnrampSession(prepared.session.id, svmAuth, walletAddress);
          }
        }

        // R6-4 & R10-2: Capture checkoutFault & send mandate ONLY for us_bank_account checkouts
        let checkoutFault: unknown = null;
        const mandate: Mandate | undefined = isBank
          ? {
              acceptedAt: Math.floor(Date.now() / 1000),
              userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
            }
          : undefined;

        const checkoutOutcome = await coord.performCheckout(
          prepared.session.stripeSessionId,
          async () => {
            try {
              const out = await checkoutOnrampSession(prepared.session.id, mandate, walletAddress);
              return out.clientSecret;
            } catch (err) {
              checkoutFault = err;
              throw err;
            }
          },
        );

        if (checkoutFault) {
          throw checkoutFault;
        }
        if (!checkoutOutcome?.successful) {
          throw new Fault(
            ERROR_MESSAGES.get('checkout_abandoned') ?? 'Checkout was cancelled before payment completed.',
            'checkout_abandoned',
            400,
            false,
          );
        }

        // R9-1: Hand off to AbortController-managed polling effect on `step === 'processing'`
        completedRef.current = false;
        completingRef.current = false;
        latestSessionRef.current = null;
        setLatestSession(null);
        setPollDelayed(false);
        setError(null);
        setActiveSessionId(prepared.session.id);
        setPollAttemptNonce((n) => n + 1);
        setStep('processing');
      } catch (err) {
        if (isCoordinatorAuthError(err)) {
          await handleAuthExpiredRef.current();
          return;
        }
        if (isDocumentRequiredFault(err)) {
          setError(null);
          setStep('documents');
          return;
        }
        if (err instanceof Fault && err.code.trim().toLowerCase() === 'identity_verification_required') {
          setError(null);
          setStep('kyc');
          return;
        }
        setError(cleanError(err, 'Card payment could not be completed. Please try again.'));
      } finally {
        setBusy(false);
      }
    },
    [
      account,
      activate,
      adminWallet,
      assertCurrent,
      assetAddressProp,
      busy,
      ensureCoordinator,
      network,
      purpose,
      rpcUrlProp,
      targetNetwork,
      walletAddress,
    ],
  );

  const executePaymentRef = useRef(executePayment);
  executePaymentRef.current = executePayment;

  const savedMethods = customer?.paymentTokens ?? [];
  const showPaymentEmbed = step === 'payment' && (addingMethod || savedMethods.length === 0);

  // R6-6 & R9-5: Mount Stripe collectPaymentMethod with preferred_payment_method + country_hint + kycInfo prefill + auto-checkout
  useEffect(() => {
    if (!showPaymentEmbed || !coordinator) return;
    const gen = ++paymentGenRef.current;
    let active = true;
    const host = paymentHostRef.current;
    if (host) host.replaceChildren();
    setEmbedMounted(false);

    const countryHint = configRef.current?.geo?.country ?? undefined;
    const region =
      customerRef.current?.kycRegion?.trim().toLowerCase() ||
      (sourceCurrencyRef.current === 'eur' ? 'eu' : 'us');
    const options: Collect = {
      payment_method_types: region === 'us' ? ['card', 'us_bank_account'] : ['card'],
      preferred_payment_method: 'card',
      ...(countryHint ? { country_hint: countryHint } : {}),
      wallets: {
        applePay: 'always',
        googlePay: 'always',
      },
    };

    void (async () => {
      try {
        const el = await coordinator.collectPaymentMethod(options, (request) => {
          if (!active || paymentGenRef.current !== gen) return;
          const completed = request as Completion;
          if (completed.kycInfo) {
            setPrefillKyc(completed.kycInfo);
          }
          const token = completed.cryptoPaymentToken;
          if (!token) return;
          const isBank = completed.paymentMethodDetails?.type === 'us_bank_account';
          setSelectedToken(token);
          setAddingMethod(false);
          setError(null);
          // Auto-execute checkout on submission (zero double-click!)
          void executePaymentRef.current(token, isBank);
        });

        if (!active || paymentGenRef.current !== gen) return;
        if (el && paymentHostRef.current) {
          paymentHostRef.current.replaceChildren(el);
          setEmbedMounted(true);
        }
      } catch (err) {
        if (!active || paymentGenRef.current !== gen) return;
        if (isCoordinatorAuthError(err)) {
          void handleAuthExpiredRef.current();
          return;
        }
        setError(cleanError(err, 'Could not load payment methods. Please try again.'));
      }
    })();

    return () => {
      active = false;
      if (host) host.replaceChildren();
    };
  }, [coordinator, showPaymentEmbed]);

  const handleEmailSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!isValidEmail(trimmed)) {
      setError('Enter a valid email address.');
      return;
    }

    setBusy(true);
    setError(null);
    emailSwitchedRef.current = false;
    if (
      customerRef.current &&
      (customerRef.current.email ?? '').trim().toLowerCase() !== trimmed.toLowerCase()
    ) {
      customerRef.current = null;
      setCustomer(null);
      setSelectedToken(null);
    }

    try {
      const hadCachedIntent = Boolean(peekLinkIntent(trimmed, walletAddress));
      const [booted, intent] = await Promise.all([
        ensureCoordinator(),
        createLinkIntent(trimmed, walletAddress),
      ]);
      if (!booted) {
        throw new Fault(
          ERROR_MESSAGES.get('sdk_unavailable') ?? 'Card checkout could not load.',
          'sdk_unavailable',
          503,
          true,
        );
      }
      writeSavedOnrampEmail(trimmed, walletAddress);
      if (intent.exists && intent.authIntentId) {
        prefetchedAuthIntentRef.current = hadCachedIntent ? intent.authIntentId : null;
        setAuthIntentId(intent.authIntentId);
        setStep('auth');
      } else {
        prefetchedAuthIntentRef.current = null;
        setAuthIntentId(null);
        setStep('register');
      }
    } catch (err) {
      setError(cleanError(err, 'Could not verify your email right now. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  // R8-1: Cleanly clear all auth/email/customer state when switching email
  const handleUseAnotherEmail = useCallback(() => {
    authGenRef.current += 1;
    paymentGenRef.current += 1;
    emailSwitchedRef.current = true;
    emailDirtyRef.current = false;
    pendingExchangeRef.current = null;
    clearLinkIntentCache(walletAddress);
    clearCoordinatorAuthed(configRef.current?.publishableKey ?? null, walletAddress);
    clearSavedOnrampEmail(walletAddress);
    invalidateOnrampCustomer(walletAddress);
    setCustomer(null);
    setSelectedToken(null);
    setAddingMethod(false);
    setAuthIntentId(null);
    setEmail('');
    setError(null);
    setEmbedMounted(false);
    setStep('email');
  }, [walletAddress]);

  const handleRemoveSavedMethod = async (tokenId: string) => {
    if (deletingTokenId || busy) return;
    setDeletingTokenId(tokenId);
    setError(null);
    try {
      await deletePaymentToken(tokenId, walletAddress);
      const profile = await fetchOnrampCustomer(walletAddress, {
        fresh: true,
        network,
        walletAddress,
      });
      if (profile.authenticated && profile.customer) {
        setCustomer(profile.customer);
        const remaining = profile.customer.paymentTokens;
        setSelectedToken(remaining[0]?.id ?? null);
        if (remaining.length === 0) {
          setAddingMethod(true);
        }
      }
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        await handleAuthExpired();
        return;
      }
      setError(cleanError(err, 'Could not remove that payment method. Please try again.'));
    } finally {
      setDeletingTokenId(null);
    }
  };

  // Order summary derived values (zero USDC/session/vendor leaks!)
  const summaryTitle = useMemo(() => {
    if (creditsLabel) return creditsLabel;
    if (purpose === 'license') return 'Remix License';
    if (destinationAtomics) return `${formatCredits(destinationAtomics)} Credits`;
    const major = Number.parseFloat(destinationAmount);
    if (Number.isFinite(major) && major > 0) {
      return `${Math.round(major * 100).toLocaleString()} Credits`;
    }
    return 'Credits';
  }, [creditsLabel, destinationAmount, destinationAtomics, purpose]);

  const feeTotal = useMemo(() => computeFeeTotal(quote), [quote]);
  const subtotalDisplay =
    formatMoney(quote?.sourceAmount ?? destinationAmount, sourceCurrency) ??
    `${currencySymbol(sourceCurrency)}${destinationAmount}`;
  const feeDisplay = feeTotal !== null ? formatMoney(feeTotal, sourceCurrency) : null;
  const totalDisplay =
    formatMoney(quote?.sourceTotalAmount, sourceCurrency) ??
    (feeTotal !== null
      ? formatMoney(
          (Number.parseFloat(quote?.sourceAmount ?? destinationAmount) || 0) + feeTotal,
          sourceCurrency,
        )
      : subtotalDisplay);

  const selectedMethod = savedMethods.find((method) => method.id === selectedToken) ?? savedMethods[0] ?? null;
  const isSettled = isSettledSession(latestSession, purpose);

  const renderOrderSummary = () => (
    <div className="card-summary-box">
      <div className="card-summary-row is-head">
        <span className="card-summary-item">{summaryTitle}</span>
        <span className="card-summary-amount">{subtotalDisplay}</span>
      </div>
      {feeDisplay && (
        <div className="card-summary-row is-fee">
          <span className="card-summary-label">Processing fee</span>
          <span className="card-summary-val">{feeDisplay}</span>
        </div>
      )}
      <div className="card-summary-row is-total">
        <span className="card-summary-label">Total</span>
        <span className="card-summary-total">{totalDisplay}</span>
      </div>
      {notice && <div className="card-summary-note">{notice}</div>}
    </div>
  );

  const renderAcceptedBrands = () => (
    <div className="card-methods-bar" aria-label="Accepted payment methods">
      {ACCEPTED_BRANDS.map((brand) => (
        <span key={brand.id} className="card-brand-pill">
          <img src={brand.src} alt={brand.alt} className="card-brand-logo" />
        </span>
      ))}
    </div>
  );

  // ==========================================================================
  // Render Steps
  // ==========================================================================

  if (step === 'unsupported') {
    return (
      <div key="step-unsupported" className="card-flow">
        {renderOrderSummary()}
        <div className="card-status-panel is-warning" role="status">
          <Globe size={18} />
          <div className="card-status-copy">
            <div className="card-status-title">Card checkout is unavailable in your region</div>
            <div className="card-status-sub">
              Card top-ups are currently supported in the United States and the European Union.
            </div>
          </div>
        </div>
        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          {onSwitchCrypto && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="btn-solid"
              onClick={onSwitchCrypto}
            >
              TOP UP WITH CRYPTO
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (step === 'loading') {
    return (
      <div key="step-loading" className="card-flow">
        {renderOrderSummary()}
        <div className="card-status-panel" role="status">
          <Loader2 className="spin" size={16} />
          <span>Preparing card checkout…</span>
        </div>
        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
        </div>
      </div>
    );
  }

  if (step === 'failed') {
    return (
      <div key="step-failed" className="card-flow">
        {renderOrderSummary()}
        <div className="card-status-panel is-error" role="alert">
          <AlertTriangle size={16} />
          <span>{error ?? 'Card checkout could not be completed.'}</span>
        </div>
        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          {targetNetwork && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="btn-solid"
              onClick={() => {
                setError(null);
                setActiveSessionId(null);
                setLatestSession(null);
                setPollDelayed(false);
                setStep('loading');
                setRetryNonce((n) => n + 1);
              }}
            >
              TRY AGAIN
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (step === 'email') {
    return (
      <form key="step-email" className="card-flow" onSubmit={handleEmailSubmit} noValidate>
        <div className="card-split-grid">
          <div className="card-split-left">
            {renderOrderSummary()}
            {renderAcceptedBrands()}
          </div>
          <div className="card-split-right">
            <div className="card-link-box">
              <div className="card-link-head">
                <Mail size={14} className="card-step-icon" />
                <span>Express checkout</span>
              </div>
              <div className="card-field">
                <label className="card-label" htmlFor={emailFieldId}>
                  EMAIL ADDRESS
                </label>
                <input
                  id={emailFieldId}
                  className="card-input"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => {
                    emailDirtyRef.current = true;
                    setEmail(e.target.value);
                  }}
                  disabled={busy}
                  required
                />
              </div>

              {error && (
                <div className="alert alert-error" role="alert">
                  {error}
                </div>
              )}

              <div className="card-actions-footer">
                <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                  {cancelLabel}
                </Button>
                <Button type="submit" variant="primary" size="sm" className="btn-solid" disabled={busy}>
                  {busy ? (
                    <>
                      <Loader2 className="spin" size={14} /> CONTINUING…
                    </>
                  ) : (
                    <>
                      CONTINUE WITH LINK <LinkChevron />
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </form>
    );
  }

  if (step === 'auth') {
    return (
      <div key="step-auth" className="card-flow">
        <div className="card-split-grid">
          <div className="card-split-left">
            {renderOrderSummary()}
            <div className="card-email-chip">
              <span className="card-email-chip-val">{email}</span>
              <button
                type="button"
                className="card-inline-link"
                onClick={handleUseAnotherEmail}
              >
                USE ANOTHER EMAIL
              </button>
            </div>
          </div>
          <div className="card-split-right">
            {!embedMounted && !error && (
              <div className="card-status-panel" role="status">
                <Loader2 className="spin" size={16} />
                <span>Confirming your checkout…</span>
              </div>
            )}
            <div key="auth-embed-host" ref={authHostRef} className="card-embed-host" />
            {error && (
              <div className="alert alert-error" role="alert">
                {error}
              </div>
            )}
            <div className="card-actions-footer">
              <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
                {cancelLabel}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (step === 'register' || step === 'kyc' || step === 'documents') {
    if (!coordinator) {
      return (
        <div className="card-flow">
          {renderOrderSummary()}
          <div className="card-status-panel" role="status">
            <Loader2 className="spin" size={16} />
            <span>Loading verification…</span>
          </div>
          <div className="card-actions-footer">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              {cancelLabel}
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div key="step-kyc" className="card-flow">
        <Suspense
          fallback={
            <div className="card-status-panel" role="status">
              <Loader2 className="spin" size={16} />
              <span>Loading verification…</span>
            </div>
          }
        >
          <LazyKyc
            mode={step}
            coordinator={coordinator}
            email={email}
            customer={customer}
            userAddress={walletAddress}
            network={network}
            walletAddress={walletAddress}
            geoCountry={config?.geo?.country ?? null}
            prefill={prefillKyc}
            cancelLabel={cancelLabel}
            onRegistered={async (registeredEmail) => {
              setEmail(registeredEmail);
              writeSavedOnrampEmail(registeredEmail, walletAddress);
              try {
                const intent = await createLinkIntent(registeredEmail, walletAddress, { fresh: true });
                if (intent.exists && intent.authIntentId) {
                  setAuthIntentId(intent.authIntentId);
                  setStep('auth');
                  return;
                }
                setStep('email');
              } catch (err) {
                setError(cleanError(err, 'Could not start verification. Please sign in again.'));
                setStep('email');
              }
            }}
            onCompleted={(updatedCustomer) => {
              setError(null);
              hydrateCustomer(updatedCustomer);
            }}
            onChangeEmail={handleUseAnotherEmail}
            onAuthExpired={() => {
              void handleAuthExpired();
            }}
            onCancel={onCancel}
          />
        </Suspense>
      </div>
    );
  }

  if (step === 'verifying') {
    return (
      <div key="step-verifying" className="card-flow">
        {renderOrderSummary()}
        <div className="card-status-panel" role="status">
          {verifyDelayed ? <Clock size={16} /> : <Loader2 className="spin" size={16} />}
          <div className="card-status-copy">
            <div className="card-status-title">
              {verifyDelayed ? 'Verification is still in review' : 'Verifying your identity…'}
            </div>
            <div className="card-status-sub">
              {verifyDelayed
                ? 'This usually finishes in a minute. Click Check Again to refresh.'
                : 'This only takes a moment.'}
            </div>
          </div>
        </div>
        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="btn-solid"
            onClick={() => {
              setVerifyDelayed(false);
              setVerifyPollNonce((n) => n + 1);
            }}
          >
            CHECK AGAIN
          </Button>
        </div>
      </div>
    );
  }

  if (step === 'processing') {
    return (
      <div key="step-processing" className="card-flow">
        {renderOrderSummary()}
        <div
          className={cn('card-status-panel', isSettled && !error && 'is-success', error && 'is-warning')}
          role="status"
        >
          {error ? (
            <AlertTriangle size={16} />
          ) : isSettled ? (
            <CheckCircle2 size={16} />
          ) : (
            <Loader2 className="spin" size={16} />
          )}
          <div className="card-status-copy">
            <div className="card-status-title">
              {error
                ? isSettled
                  ? 'Payment received — finish delivery'
                  : 'Confirmation is taking longer than expected'
                : isSettled
                  ? purpose === 'license'
                    ? 'Payment received — activating your license…'
                    : 'Payment received — updating your credits…'
                  : 'Confirming your payment…'}
            </div>
            <div className="card-status-sub">
              {error
                ? 'Your payment will not be charged again.'
                : 'Keep this window open for a few seconds.'}
            </div>
          </div>
        </div>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          {(pollDelayed || error) && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="btn-solid"
              onClick={handleProcessingRetry}
              disabled={busy}
            >
              {busy ? (
                <>
                  <Loader2 className="spin" size={14} /> RETRYING…
                </>
              ) : isSettled ? (
                'RETRY'
              ) : (
                'CHECK AGAIN'
              )}
            </Button>
          )}
        </div>
      </div>
    );
  }

  // ==========================================================================
  // Step: `payment` (Saved methods OR Stripe Payment Element)
  // ==========================================================================
  return (
    <div key="step-payment" className="card-flow">
      <div className="card-split-grid">
        <div className="card-split-left">
          {renderOrderSummary()}
          {renderAcceptedBrands()}
          {email && (
            <div className="card-email-chip">
              <span className="card-email-chip-val">{email}</span>
              <button
                type="button"
                className="card-inline-link"
                onClick={handleUseAnotherEmail}
                disabled={busy}
              >
                USE ANOTHER EMAIL
              </button>
            </div>
          )}
        </div>

        <div className="card-split-right">
          {showPaymentEmbed ? (
            <div key="payment-embed-form" className="card-form">
              {!embedMounted && !error && (
                <div className="card-status-panel" role="status">
                  <Loader2 className="spin" size={16} />
                  <span>Loading payment methods…</span>
                </div>
              )}
              <div key="payment-embed-host" ref={paymentHostRef} className="card-embed-host" />
              {error && (
                <div className="alert alert-error" role="alert">
                  {error}
                </div>
              )}
              <div className="card-actions-footer">
                {savedMethods.length > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setAddingMethod(false);
                      setError(null);
                    }}
                    disabled={busy}
                  >
                    USE SAVED METHOD
                  </Button>
                ) : (
                  <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                    {cancelLabel}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div key="payment-saved-form" className="card-form">
              <div className="card-saved-list" role="radiogroup" aria-label="Saved payment methods">
                {savedMethods.map((method) => {
                  const logoSrc = brandLogoSrc(method);
                  const active = selectedMethod?.id === method.id;
                  return (
                    <div
                      key={method.id}
                      className={cn('card-saved-row', active && 'is-selected')}
                    >
                      <button
                        type="button"
                        className="card-saved-pick"
                        role="radio"
                        aria-checked={active}
                        onClick={() => {
                          setSelectedToken(method.id);
                          setError(null);
                        }}
                        disabled={busy || deletingTokenId === method.id}
                      >
                        {logoSrc ? (
                          <img src={logoSrc} alt={method.brand ?? 'Card'} className="card-saved-logo" />
                        ) : (
                          <CreditCard size={16} className="card-step-icon" />
                        )}
                        <span className="card-saved-label">{formatSavedMethod(method)}</span>
                      </button>
                      <div className="card-saved-actions">
                        <button
                          type="button"
                          className="card-inline-link"
                          onClick={() => {
                            setAddingMethod(true);
                            setError(null);
                          }}
                          disabled={busy}
                        >
                          CHANGE
                        </button>
                        <button
                          type="button"
                          className="card-remove-btn"
                          aria-label={`Remove ${formatSavedMethod(method)}`}
                          onClick={() => void handleRemoveSavedMethod(method.id)}
                          disabled={busy || deletingTokenId !== null}
                        >
                          {deletingTokenId === method.id ? (
                            <Loader2 className="spin" size={13} />
                          ) : (
                            <Trash2 size={13} />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {error && (
                <div className="alert alert-error" role="alert">
                  {error}
                </div>
              )}

              <div className="card-actions-footer">
                <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                  {cancelLabel}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  disabled={busy || !selectedMethod}
                  onClick={() => {
                    if (selectedMethod) {
                      void executePayment(
                        selectedMethod.id,
                        selectedMethod.type === 'us_bank_account',
                      );
                    }
                  }}
                >
                  {busy ? (
                    <>
                      <Loader2 className="spin" size={14} /> PROCESSING…
                    </>
                  ) : (
                    `PAY ${totalDisplay}`
                  )}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default Card;
