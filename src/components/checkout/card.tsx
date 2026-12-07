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