import { api } from './api/client';
import { sanitizePaymentError } from './credits';
import { getStoredOAuthEmail } from './oauth';

export type PayoutAccountStatus = 'unstarted' | 'pending' | 'active' | 'restricted';

export interface PayoutMethod {
  type: 'bank_account' | 'card' | string;
  label?: string | null;
  brand?: string | null;
  bankName?: string | null;
  last4: string | null;
  currency?: string | null;
  country?: string | null;
}

export interface PayoutItem {
  id: string;
  amountAtomics: string;
  currency?: string | null;
  convertedAmountCents?: number | null;
  destinationLabel?: string | null;
  last4?: string | null;
  status: 'pending' | 'processing' | 'paid' | 'failed' | string;
  createdAt: string;
  paidAt?: string | null;
  error?: string | null;
}

export interface PayoutStatusResponse {
  status: PayoutAccountStatus;
  isCreator: boolean;
  country: string | null;
  detectedCountry: string | null;
  detectedEmail: string | null;
  currentlyDue: string[];
  payoutMethod: PayoutMethod | null;
  royaltiesAvailableAtomics: string;
  minPayoutAtomics: string;
  supportedCountries: string[];
  debitCardCountries?: string[];
  financialConnectionsCountries?: string[];
  payouts: PayoutItem[];
}

export interface BankSessionResponse {
  clientSecret: string;
  sessionId: string;
}

export interface IbanLookupResponse {
  valid: boolean;
  country: string | null;
  currency: string | null;
  bankName: string | null;
  bic: string | null;
}

export interface CreatorOnboardPayload {
  email: string;
  firstName: string;
  lastName: string;
  dob: {
    day: number;
    month: number;
    year: number;
  };
  country: string;
  address: {
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode: string;
    country?: string;
  };
  phone?: string;
  ssnLast4?: string;
  idNumber?: string;
  nationality?: string;
  externalAccountToken?: string;
  tosAccepted: true;
}

export interface CreatorOnboardResponse extends PayoutStatusResponse {
  ok: boolean;
}

export interface UpdatePayoutMethodResponse {
  ok: boolean;
  payoutMethod: PayoutMethod | null;
  status: PayoutAccountStatus;
  currentlyDue: string[];
}

export type DocumentMime = 'image/jpeg' | 'image/png' | 'application/pdf';

export interface UploadCreatorDocumentInput {
  frontBase64: string;
  frontMime: DocumentMime;
  backBase64?: string;
  backMime?: DocumentMime;
}

export interface UploadCreatorDocumentResponse {
  ok: boolean;
  status: PayoutAccountStatus;
  currentlyDue: string[];
}

export const MIN_PAYOUT_ATOMICS = 10_000_000n;

function resolveEmail(explicit?: string | null): string | undefined {
  const trimmed = (explicit ?? '').trim();
  if (trimmed) return trimmed;
  return getStoredOAuthEmail() ?? undefined;
}

function normalizeStatusResponse<T extends Partial<PayoutStatusResponse>>(raw: T): T & { currentlyDue: string[] } {
  return {
    ...raw,
    currentlyDue: Array.isArray(raw.currentlyDue)
      ? raw.currentlyDue.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export async function getPayoutStatus(fresh = false): Promise<PayoutStatusResponse> {
  const path = fresh ? '/api/payouts/status?fresh=1' : '/api/payouts/status';
  const response = await api.fetch(path, {
    method: 'GET',
    ...(fresh ? { cache: 'no-store' as const } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not load creator payout status. Please try again.'),
    );
  }
  return normalizeStatusResponse(data as PayoutStatusResponse);
}

export async function createBankSession(input?: {
  country?: string;
  email?: string;
}): Promise<BankSessionResponse> {
  const email = resolveEmail(input?.email);
  const country = input?.country?.trim().toUpperCase() || undefined;
  const body: Record<string, string> = {};
  if (country) body.country = country;
  if (email) body.email = email;

  const response = await api.fetch('/api/payouts/bank-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not start instant bank connection. Please try again.'),
    );
  }
  if (!data || typeof data.clientSecret !== 'string' || !data.clientSecret.trim()) {
    throw new Error('Could not start instant bank connection. Please try again.');
  }
  return {
    clientSecret: data.clientSecret,
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : '',
  };
}

export async function lookupIban(iban: string): Promise<IbanLookupResponse> {
  const clean = iban.split(' ').join('').trim().toUpperCase();
  if (!clean) {
    return { valid: false, country: null, currency: null, bankName: null, bic: null };
  }
  const response = await api.fetch(`/api/payouts/iban/${encodeURIComponent(clean)}`, {
    method: 'GET',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not verify IBAN right now. Please try again.'),
    );
  }
  return {
    valid: Boolean(data?.valid),
    country: typeof data?.country === 'string' ? data.country : null,
    currency: typeof data?.currency === 'string' ? data.currency : null,
    bankName: typeof data?.bankName === 'string' && data.bankName.trim() ? data.bankName.trim() : null,
    bic: typeof data?.bic === 'string' && data.bic.trim() ? data.bic.trim() : null,
  };
}

export async function onboardCreator(
  payload: CreatorOnboardPayload,
): Promise<CreatorOnboardResponse> {
  const response = await api.fetch('/api/payouts/onboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not complete creator verification. Please check your details and try again.'),
    );
  }
  return normalizeStatusResponse(data as CreatorOnboardResponse);
}

export async function updatePayoutMethod(
  externalAccountToken: string,
): Promise<UpdatePayoutMethodResponse> {
  const token = externalAccountToken.trim();
  if (!token) {
    throw new Error('Payout account details are required.');
  }
  const response = await api.fetch('/api/payouts/method', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalAccountToken: token }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not update payout method. Please try again.'),
    );
  }
  return {
    ok: Boolean(data?.ok ?? true),
    payoutMethod: (data?.payoutMethod as PayoutMethod | null) ?? null,
    status: (data?.status as PayoutAccountStatus) ?? 'active',
    currentlyDue: Array.isArray(data?.currentlyDue)
      ? (data.currentlyDue as unknown[]).filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export async function uploadCreatorDocument(
  input: UploadCreatorDocumentInput,
): Promise<UploadCreatorDocumentResponse> {
  const response = await api.fetch('/api/payouts/document', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not upload verification document. Please try again.'),
    );
  }
  return {
    ok: Boolean(data?.ok ?? true),
    status: (data?.status as PayoutAccountStatus) ?? 'pending',
    currentlyDue: Array.isArray(data?.currentlyDue)
      ? (data.currentlyDue as unknown[]).filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export async function withdrawRoyalties(
  amountAtomics: string,
  idempotencyKey?: string,
): Promise<{ ok: boolean; payout: PayoutItem }> {
  const response = await api.fetch('/api/payouts/withdraw', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-idempotency-key': idempotencyKey ?? crypto.randomUUID(),
    },
    body: JSON.stringify({ amountAtomics }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      sanitizePaymentError(data, 'Could not convert royalties. Please try again.'),
    );
  }
  return data as { ok: boolean; payout: PayoutItem };
}
