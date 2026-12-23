import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CreditCard,
  FileUp,
  Landmark,
  Loader2,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  AddressElement,
  CardElement,
  Elements,
  LinkAuthenticationElement,
  useElements,
  useStripe,
} from '@stripe/react-stripe-js';
import type {
  Appearance,
  StripeAddressElementChangeEvent,
  StripeAddressElementOptions,
  StripeCardElementOptions,
  StripeLinkAuthenticationElementChangeEvent,
} from '@stripe/stripe-js';
import { toast } from 'sonner';
import { STUDIO_DARK_APPEARANCE } from '@/components/checkout/pay';
import { Modal } from '@/components/ui/modal';
import type { usePayouts } from '@/hooks/use-payouts';
import { formatActionablePaymentError, getStripePromise } from '@/lib/checkout';
import { getStoredOAuthEmail, getStoredOAuthName } from '@/lib/oauth';
import {
  createBankSession,
  lookupIban,
  type CreatorOnboardPayload,
  type DocumentMime,
  type IbanLookupResponse,
} from '@/lib/payouts';
import { cn } from '@/lib/utils';

type PayoutsHook = ReturnType<typeof usePayouts>;

const CANONICAL_COUNTRIES: readonly string[] = [
  'AT', 'AU', 'BE', 'BG', 'CA', 'CH', 'CY', 'CZ', 'DE', 'DK',
  'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IT',
  'LI', 'LT', 'LU', 'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO',
  'SE', 'SG', 'SI', 'SK', 'US',
];

const COUNTRY_CURRENCIES: Readonly<Record<string, string>> = {
  AT: 'eur', AU: 'aud', BE: 'eur', BG: 'bgn', CA: 'cad', CH: 'chf',
  CY: 'eur', CZ: 'czk', DE: 'eur', DK: 'dkk', EE: 'eur', ES: 'eur',
  FI: 'eur', FR: 'eur', GB: 'gbp', GR: 'eur', HR: 'eur', HU: 'huf',
  IE: 'eur', IT: 'eur', LI: 'chf', LT: 'eur', LU: 'eur', LV: 'eur',
  MT: 'eur', NL: 'eur', NO: 'nok', PL: 'pln', PT: 'eur', RO: 'ron',
  SE: 'sek', SG: 'sgd', SI: 'eur', SK: 'eur', US: 'usd',
};

const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18,
  EE: 20, ES: 24, FI: 18, FR: 27, GR: 27, HR: 21, HU: 28, IE: 22,
  IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MT: 31, NL: 18, NO: 15,
  PL: 28, PT: 25, RO: 24, SE: 24, SI: 19, SK: 24,
};

const TIMEZONE_TO_COUNTRY: Readonly<Record<string, string>> = {
  'Europe/Rome': 'IT',
  'Europe/Berlin': 'DE',
  'Europe/Busingen': 'DE',
  'Europe/Paris': 'FR',
  'Europe/London': 'GB',
  'Europe/Madrid': 'ES',
  'Atlantic/Canary': 'ES',
  'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE',
  'Europe/Vienna': 'AT',
  'Europe/Zurich': 'CH',
  'Europe/Dublin': 'IE',
  'Europe/Lisbon': 'PT',
  'Atlantic/Madeira': 'PT',
  'Europe/Stockholm': 'SE',
  'Europe/Oslo': 'NO',
  'Europe/Copenhagen': 'DK',
  'Europe/Helsinki': 'FI',
  'Europe/Warsaw': 'PL',
  'Europe/Prague': 'CZ',
  'Europe/Budapest': 'HU',
  'Europe/Bucharest': 'RO',
  'Europe/Sofia': 'BG',
  'Europe/Athens': 'GR',
  'Europe/Zagreb': 'HR',
  'Europe/Bratislava': 'SK',
  'Europe/Ljubljana': 'SI',
  'Europe/Vilnius': 'LT',
  'Europe/Riga': 'LV',
  'Europe/Tallinn': 'EE',
  'Europe/Luxembourg': 'LU',
  'Europe/Malta': 'MT',
  'Asia/Nicosia': 'CY',
  'Europe/Nicosia': 'CY',
  'Europe/Vaduz': 'LI',
  'Asia/Singapore': 'SG',
  'Australia/Sydney': 'AU',
  'Australia/Melbourne': 'AU',
  'Australia/Brisbane': 'AU',
  'Australia/Perth': 'AU',
  'Australia/Adelaide': 'AU',
  'Australia/Hobart': 'AU',
  'Australia/Darwin': 'AU',
  'America/Toronto': 'CA',
  'America/Vancouver': 'CA',
  'America/Montreal': 'CA',
  'America/Edmonton': 'CA',
  'America/Halifax': 'CA',
  'America/Winnipeg': 'CA',
  'America/St_Johns': 'CA',
  'America/New_York': 'US',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
  'America/Anchorage': 'US',
  'America/Detroit': 'US',
  'America/Boise': 'US',
  'Pacific/Honolulu': 'US',
};

const CREATOR_ELEMENTS_APPEARANCE: Appearance = {
  ...STUDIO_DARK_APPEARANCE,
  variables: {
    ...STUDIO_DARK_APPEARANCE.variables,
    spacingGridRow: '7px',
    spacingGridColumn: '8px',
    fontSizeBase: '13px',
  },
  rules: {
    ...STUDIO_DARK_APPEARANCE.rules,
    '.Input': {
      ...(STUDIO_DARK_APPEARANCE.rules?.['.Input'] ?? {}),
      padding: '8px 10px',
    },
    '.Label': {
      ...(STUDIO_DARK_APPEARANCE.rules?.['.Label'] ?? {}),
      marginBottom: '3px',
    },
  },
};

const DEBIT_CARD_OPTIONS: StripeCardElementOptions = {
  hidePostalCode: true,
  disableLink: true,
  style: {
    base: {
      color: '#f4f4f6',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
      fontSize: '14px',
      fontSmoothing: 'antialiased',
      '::placeholder': {
        color: '#62626d',
      },
    },
    invalid: {
      color: '#ff2a6d',
      iconColor: '#ff2a6d',
    },
  },
};

const ALLOWED_DOC_MIMES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);
const MAX_DOC_BYTES = 8 * 1024 * 1024;

export function currencyForCountry(country: string): string {
  return COUNTRY_CURRENCIES[country.trim().toUpperCase()] ?? 'usd';
}

export function cleanAlnum(raw: string): string {
  let out = '';
  const upper = raw.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90)) {
      out += upper[i];
    }
  }
  return out;
}

export function cleanDigits(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      out += raw[i];
    }
  }
  return out;
}

export function formatIbanDisplay(raw: string): string {
  const clean = cleanAlnum(raw).slice(0, 34);
  const groups: string[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    groups.push(clean.slice(i, i + 4));
  }
  return groups.join(' ');
}

export function formatSortCode(raw: string): string {
  const digits = cleanDigits(raw).slice(0, 6);
  const parts: string[] = [];
  for (let i = 0; i < digits.length; i += 2) {
    parts.push(digits.slice(i, i + 2));
  }
  return parts.join('-');
}

export function formatBsb(raw: string): string {
  const digits = cleanDigits(raw).slice(0, 6);
  if (digits.length <= 3) return digits;
  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

/** Pure ISO-13616 Mod-97 IBAN checksum validation (zero regex). */
export function validateIbanMod97(raw: string): boolean {
  const clean = cleanAlnum(raw);
  if (clean.length < 15 || clean.length > 34) return false;

  const c0 = clean.charCodeAt(0);
  const c1 = clean.charCodeAt(1);
  const d0 = clean.charCodeAt(2);
  const d1 = clean.charCodeAt(3);
  if (c0 < 65 || c0 > 90 || c1 < 65 || c1 > 90) return false;
  if (d0 < 48 || d0 > 57 || d1 < 48 || d1 > 57) return false;

  const country = clean.slice(0, 2);
  const expectedLen = IBAN_LENGTHS[country];
  if (expectedLen && clean.length !== expectedLen) return false;

  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const value = code - 55;
      remainder = (remainder * 100 + value) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

export function detectInitialCountry(
  supported: readonly string[],
  accountCountry?: string | null,
  detectedCountry?: string | null,
): string {
  const allowed = new Set(supported.map((c) => c.toUpperCase()));
  const pick = (candidate?: string | null): string | null => {
    if (!candidate) return null;
    const upper = candidate.trim().toUpperCase();
    return allowed.has(upper) ? upper : null;
  };

  const fromAccount = pick(accountCountry);
  if (fromAccount) return fromAccount;

  const fromHeader = pick(detectedCountry);
  if (fromHeader) return fromHeader;

  if (typeof Intl !== 'undefined') {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const fromTz = pick(TIMEZONE_TO_COUNTRY[tz]);
      if (fromTz) return fromTz;
      if (tz && tz.startsWith('Australia/')) {
        const au = pick('AU');
        if (au) return au;
      }
    } catch {
      // Ignore timezone errors
    }
  }

  if (typeof navigator !== 'undefined') {
    const langs = Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : [];
    for (const tag of langs) {
      const normalized = tag.replace('_', '-');
      const parts = normalized.split('-');
      if (parts.length >= 2) {
        const region = pick(parts[parts.length - 1]);
        if (region) return region;
      }
    }
  }

  return allowed.has('US') ? 'US' : (supported[0] ?? 'US');
}

function splitLegalName(fullName: string): { firstName: string; lastName: string } | null {
  const parts = fullName
    .trim()
    .split(' ')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

function parseDob(raw: string): { day: number; month: number; year: number } | null {
  const parts = raw.trim().split('-');
  if (parts.length !== 3) return null;
  const year = Number.parseInt(parts[0], 10);
  const month = Number.parseInt(parts[1], 10);
  const day = Number.parseInt(parts[2], 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  const now = new Date();
  const minAdult = new Date(
    Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate()),
  );
  if (date > minAdult) return null;
  return { day, month, year };
}

function maxDobIso(): string {
  const now = new Date();
  const y = now.getUTCFullYear() - 18;
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readFileAsBase64(file: File): Promise<{ base64: string; mime: DocumentMime }> {
  if (!ALLOWED_DOC_MIMES.has(file.type)) {
    return Promise.reject(new Error('Accepted formats: JPG, PNG, or PDF.'));
  }
  if (file.size <= 0 || file.size > MAX_DOC_BYTES) {
    return Promise.reject(new Error('File must be under 8 MB.'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      const base64 = comma >= 0 ? result.slice(comma + 1) : result;
      if (!base64) {
        reject(new Error('Unable to read selected file.'));
        return;
      }
      resolve({ base64, mime: file.type as DocumentMime });
    };
    reader.onerror = () => reject(new Error('Unable to read selected file.'));
    reader.readAsDataURL(file);
  });
}

interface InstantBankState {
  token: string;
  bankName: string | null;
  last4: string | null;
  currency: string | null;
}

interface PayoutMethodFieldsProps {
  country: string;
  email?: string;
  holderName?: string;
  debitCardCountries?: readonly string[];
  financialConnectionsCountries?: readonly string[];
  showTerms?: boolean;
  submitLabel: string;
  submittingLabel: string;
  cancelLabel: string;
  showBackArrow?: boolean;
  busy: boolean;
  onCancel: () => void;
  onSubmitToken: (token: string) => Promise<void>;
}

const PayoutMethodFields: React.FC<PayoutMethodFieldsProps> = ({
  country,
  email,
  holderName,
  debitCardCountries,
  financialConnectionsCountries,
  showTerms = false,
  submitLabel,
  submittingLabel,
  cancelLabel,
  showBackArrow = false,
  busy,
  onCancel,
  onSubmitToken,
}) => {
  const stripe = useStripe();
  const elements = useElements();
  const ibanId = useId();
  const routingId = useId();
  const accountId = useId();
  const transitId = useId();
  const institutionId = useId();
  const bankCodeId = useId();
  const branchCodeId = useId();

  const upperCountry = country.trim().toUpperCase();
  const currency = currencyForCountry(upperCountry);

  const debitAllowed = useMemo(() => {
    if (!debitCardCountries || debitCardCountries.length === 0) return true;
    return debitCardCountries.includes(upperCountry);
  }, [debitCardCountries, upperCountry]);

  const usesFinancialConnections = useMemo(() => {
    const fcList =
      financialConnectionsCountries && financialConnectionsCountries.length > 0
        ? financialConnectionsCountries
        : ['US', 'CA'];
    return fcList.includes(upperCountry);
  }, [financialConnectionsCountries, upperCountry]);

  const isIbanCountry =
    !usesFinancialConnections &&
    upperCountry !== 'GB' &&
    upperCountry !== 'AU' &&
    upperCountry !== 'SG';

  const [railTab, setRailTab] = useState<'bank' | 'card'>('bank');
  const [instantBank, setInstantBank] = useState<InstantBankState | null>(null);
  const [connectingBank, setConnectingBank] = useState(false);
  const [manualBankMode, setManualBankMode] = useState(false);

  // Manual bank fields
  const [ibanInput, setIbanInput] = useState('');
  const [ibanLookup, setIbanLookup] = useState<IbanLookupResponse | null>(null);
  const [ibanChecking, setIbanChecking] = useState(false);

  const [routingInput, setRoutingInput] = useState('');
  const [accountInput, setAccountInput] = useState('');
  const [transitInput, setTransitInput] = useState('');
  const [institutionInput, setInstitutionInput] = useState('');
  const [bankCodeInput, setBankCodeInput] = useState('');
  const [branchCodeInput, setBranchCodeInput] = useState('');

  // Debit card
  const [cardComplete, setCardComplete] = useState(false);
  const [tosAccepted, setTosAccepted] = useState(!showTerms);
  const [tokenizing, setTokenizing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!debitAllowed && railTab === 'card') {
      setRailTab('bank');
    }
  }, [debitAllowed, railTab]);

  // Reset country-specific bank state when country changes
  const prevCountryRef = useRef(upperCountry);
  useEffect(() => {
    if (prevCountryRef.current === upperCountry) return;
    prevCountryRef.current = upperCountry;
    setInstantBank(null);
    setManualBankMode(false);
    setIbanLookup(null);
    setError(null);
  }, [upperCountry]);

  const cleanIban = useMemo(() => cleanAlnum(ibanInput), [ibanInput]);
  const ibanMod97Valid = useMemo(
    () => (isIbanCountry && cleanIban.length >= 15 ? validateIbanMod97(cleanIban) : false),
    [isIbanCountry, cleanIban],
  );
  const expectedIbanLength = IBAN_LENGTHS[cleanIban.slice(0, 2)] ?? IBAN_LENGTHS[upperCountry] ?? 0;

  // Debounced live IBAN Bank Name & BIC lookup
  useEffect(() => {
    if (!isIbanCountry || !ibanMod97Valid) {
      setIbanLookup(null);
      setIbanChecking(false);
      return;
    }
    let cancelled = false;
    setIbanChecking(true);
    const timer = setTimeout(() => {
      void lookupIban(cleanIban)
        .then((res) => {
          if (cancelled) return;
          setIbanLookup(res);
          if (!res.valid) {
            setError('Check your IBAN digits — checksum or bank code could not be verified.');
          } else {
            setError(null);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setIbanLookup({
              valid: true,
              country: cleanIban.slice(0, 2),
              currency,
              bankName: null,
              bic: null,
            });
          }
        })
        .finally(() => {
          if (!cancelled) setIbanChecking(false);
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isIbanCountry, ibanMod97Valid, cleanIban, currency]);

  const handleInstantConnect = async () => {
    if (!stripe || connectingBank || busy) return;
    setError(null);
    setConnectingBank(true);
    try {
      const session = await createBankSession({
        country: upperCountry,
        ...(email ? { email } : {}),
      });
      const result = await stripe.collectBankAccountToken({
        clientSecret: session.clientSecret,
      });
      if (result.error) {
        setError(
          formatActionablePaymentError(
            result.error,
            'Bank connection was not completed. You can retry or enter routing details manually.',
          ),
        );
        return;
      }
      if (!result.token?.id) {
        // User dismissed the Financial Connections modal cleanly
        return;
      }
      setInstantBank({
        token: result.token.id,
        bankName: result.token.bank_account?.bank_name ?? null,
        last4: result.token.bank_account?.last4 ?? null,
        currency: result.token.bank_account?.currency ?? currency,
      });
    } catch (err) {
      setError(
        formatActionablePaymentError(
          err,
          'Could not connect your bank right now. Try again or enter routing details manually.',
        ),
      );
    } finally {
      setConnectingBank(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || tokenizing || connectingBank) return;
    setError(null);

    if (showTerms && !tosAccepted) {
      setError('Accept the Creator Terms and Connected Account Agreement to continue.');
      return;
    }

    if (!stripe) {
      setError('Payment verification is still loading. Please wait a moment and try again.');
      return;
    }

    setTokenizing(true);
    try {
      let tokenId = '';

      if (railTab === 'card') {
        if (!elements) {
          throw new Error('Card input is still loading. Please try again.');
        }
        const cardEl = elements.getElement(CardElement);
        if (!cardEl) {
          throw new Error('Card input is still loading. Please try again.');
        }
        const res = await stripe.createToken(cardEl, {
          ...(holderName ? { name: holderName } : {}),
          currency,
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your debit card details and try again.'),
          );
        }
        if (res.token.card?.funding !== 'debit') {
          throw new Error(
            'Only debit cards can receive payouts. Enter a Visa or Mastercard debit card, or switch to Bank Account.',
          );
        }
        tokenId = res.token.id;
      } else if (usesFinancialConnections && instantBank?.token && !manualBankMode) {
        tokenId = instantBank.token;
      } else if (usesFinancialConnections && !manualBankMode) {
        throw new Error('Connect your bank account first, or enter routing & account details manually.');
      } else if (isIbanCountry) {
        if (!ibanMod97Valid || ibanLookup?.valid === false) {
          throw new Error('Enter a valid IBAN before continuing.');
        }
        const bankCurrency = (ibanLookup?.currency || currency).toLowerCase();
        const ibanCountry = cleanIban.slice(0, 2);
        const res = await stripe.createToken('bank_account', {
          country: ibanCountry,
          currency: bankCurrency,
          account_number: cleanIban,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your IBAN details and try again.'),
          );
        }
        tokenId = res.token.id;
      } else if (upperCountry === 'US') {
        const routing = cleanDigits(routingInput);
        const account = cleanDigits(accountInput);
        if (routing.length !== 9) {
          throw new Error('Enter a valid 9-digit US routing number.');
        }
        if (account.length < 4) {
          throw new Error('Enter a valid bank account number.');
        }
        const res = await stripe.createToken('bank_account', {
          country: 'US',
          currency: 'usd',
          routing_number: routing,
          account_number: account,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your routing and account numbers.'),
          );
        }
        tokenId = res.token.id;
      } else if (upperCountry === 'CA') {
        const transit = cleanDigits(transitInput);
        const inst = cleanDigits(institutionInput);
        const account = cleanDigits(accountInput);
        if (transit.length !== 5 || inst.length !== 3) {
          throw new Error('Enter a 5-digit transit number and 3-digit institution number.');
        }
        if (account.length < 5) {
          throw new Error('Enter a valid bank account number.');
        }
        const res = await stripe.createToken('bank_account', {
          country: 'CA',
          currency: 'cad',
          routing_number: `${transit}-${inst}`,
          account_number: account,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your Canadian bank details.'),
          );
        }
        tokenId = res.token.id;
      } else if (upperCountry === 'GB') {
        const sortCode = cleanDigits(routingInput);
        const account = cleanDigits(accountInput);
        if (sortCode.length !== 6) {
          throw new Error('Enter a valid 6-digit UK sort code.');
        }
        if (account.length !== 8) {
          throw new Error('Enter a valid 8-digit UK account number.');
        }
        const res = await stripe.createToken('bank_account', {
          country: 'GB',
          currency: 'gbp',
          routing_number: sortCode,
          account_number: account,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your UK sort code and account number.'),
          );
        }
        tokenId = res.token.id;
      } else if (upperCountry === 'AU') {
        const bsb = cleanDigits(routingInput);
        const account = cleanDigits(accountInput);
        if (bsb.length !== 6) {
          throw new Error('Enter a valid 6-digit BSB number.');
        }
        if (account.length < 5) {
          throw new Error('Enter a valid account number.');
        }
        const res = await stripe.createToken('bank_account', {
          country: 'AU',
          currency: 'aud',
          routing_number: bsb,
          account_number: account,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your BSB and account number.'),
          );
        }
        tokenId = res.token.id;
      } else if (upperCountry === 'SG') {
        const bankCode = cleanDigits(bankCodeInput);
        const branchCode = cleanDigits(branchCodeInput);
        const account = cleanDigits(accountInput);
        if (bankCode.length !== 4 || branchCode.length !== 3) {
          throw new Error('Enter a 4-digit bank code and 3-digit branch code.');
        }
        if (account.length < 5) {
          throw new Error('Enter a valid bank account number.');
        }
        const res = await stripe.createToken('bank_account', {
          country: 'SG',
          currency: 'sgd',
          routing_number: `${bankCode}-${branchCode}`,
          account_number: account,
          ...(holderName ? { account_holder_name: holderName } : {}),
          account_holder_type: 'individual',
        });
        if (res.error || !res.token) {
          throw new Error(
            formatActionablePaymentError(res.error, 'Check your Singapore bank details.'),
          );
        }
        tokenId = res.token.id;
      }

      await onSubmitToken(tokenId);
    } catch (err) {
      setError(formatActionablePaymentError(err, 'Could not verify payout account details.'));
    } finally {
      setTokenizing(false);
    }
  };

  const isWorking = busy || tokenizing;
  const canSubmit =
    !isWorking &&
    !connectingBank &&
    (!showTerms || tosAccepted) &&
    (railTab === 'card'
      ? cardComplete
      : usesFinancialConnections && !manualBankMode
        ? Boolean(instantBank?.token)
        : isIbanCountry
          ? ibanMod97Valid && ibanLookup?.valid !== false
          : upperCountry === 'CA'
            ? cleanDigits(transitInput).length === 5 &&
              cleanDigits(institutionInput).length === 3 &&
              cleanDigits(accountInput).length >= 5
            : upperCountry === 'SG'
              ? cleanDigits(bankCodeInput).length === 4 &&
                cleanDigits(branchCodeInput).length === 3 &&
                cleanDigits(accountInput).length >= 5
              : cleanDigits(routingInput).length >= 6 && cleanDigits(accountInput).length >= 4);

  return (
    <form className="cr-form" onSubmit={(e) => void handleSubmit(e)}>
      {debitAllowed && (
        <div className="cr-rail-tabs" role="tablist" aria-label="Payout destination type">
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'bank'}
            className={cn('cr-rail-tab', railTab === 'bank' && 'is-active')}
            disabled={isWorking}
            onClick={() => {
              setError(null);
              setRailTab('bank');
            }}
          >
            <Landmark size={13} aria-hidden="true" />
            <span>BANK ACCOUNT</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'card'}
            className={cn('cr-rail-tab', railTab === 'card' && 'is-active')}
            disabled={isWorking}
            onClick={() => {
              setError(null);
              setRailTab('card');
            }}
          >
            <CreditCard size={13} aria-hidden="true" />
            <span>DEBIT CARD</span>
          </button>
        </div>
      )}

      {railTab === 'bank' ? (
        usesFinancialConnections ? (
          instantBank && !manualBankMode ? (
            <div className="cr-bank-badge" role="status">
              <span className="cr-bank-badge-left">
                <Check size={14} aria-hidden="true" />
                <span>
                  {instantBank.bankName
                    ? `${instantBank.bankName.toUpperCase()} · `
                    : 'BANK CONNECTED · '}
                  •••• {instantBank.last4 ?? '••••'}
                </span>
              </span>
              <button
                type="button"
                className="cr-inline-link"
                disabled={isWorking || connectingBank}
                onClick={() => {
                  setInstantBank(null);
                  setError(null);
                }}
              >
                Change
              </button>
            </div>
          ) : !manualBankMode ? (
            <div className="cr-fc-stack">
              <div className="cr-fc-card">
                <div className="cr-fc-head">
                  <div className="cr-fc-copy">
                    <span className="cr-fc-title">Connect your bank in 1 click</span>
                    <span className="cr-fc-sub">
                      Instant verification — no routing or account numbers to type
                    </span>
                  </div>
                  <span className="cr-instant-tag">INSTANT</span>
                </div>
                <button
                  type="button"
                  className="cr-instant-btn"
                  disabled={!stripe || connectingBank || isWorking}
                  onClick={() => void handleInstantConnect()}
                >
                  {connectingBank ? (
                    <Loader2 size={14} className="spin-icon" aria-hidden="true" />
                  ) : (
                    <Zap size={14} aria-hidden="true" />
                  )}
                  <span>{connectingBank ? 'CONNECTING BANK…' : 'CONNECT BANK INSTANTLY'}</span>
                </button>
              </div>
              <button
                type="button"
                className="cr-manual-toggle"
                disabled={connectingBank || isWorking}
                onClick={() => {
                  setError(null);
                  setManualBankMode(true);
                }}
              >
                Or enter routing &amp; account number manually
              </button>
            </div>
          ) : (
            <div className="cr-manual-bank-stack">
              {upperCountry === 'US' ? (
                <div className="cr-two-col">
                  <div className="cr-field">
                    <label className="cr-label" htmlFor={routingId}>
                      Routing number
                    </label>
                    <input
                      id={routingId}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      className="cr-input cr-mono-input"
                      placeholder="110000000"
                      maxLength={9}
                      value={routingInput}
                      disabled={isWorking}
                      onChange={(e) => {
                        setError(null);
                        setRoutingInput(cleanDigits(e.target.value).slice(0, 9));
                      }}
                    />
                  </div>
                  <div className="cr-field">
                    <label className="cr-label" htmlFor={accountId}>
                      Account number
                    </label>
                    <input
                      id={accountId}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      className="cr-input cr-mono-input"
                      placeholder="000123456789"
                      maxLength={17}
                      value={accountInput}
                      disabled={isWorking}
                      onChange={(e) => {
                        setError(null);
                        setAccountInput(cleanDigits(e.target.value).slice(0, 17));
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div className="cr-three-col">
                  <div className="cr-field">
                    <label className="cr-label" htmlFor={transitId}>
                      Transit (5)
                    </label>
                    <input
                      id={transitId}
                      type="text"
                      inputMode="numeric"
                      className="cr-input cr-mono-input"
                      placeholder="12345"
                      maxLength={5}
                      value={transitInput}
                      disabled={isWorking}
                      onChange={(e) => {
                        setError(null);
                        setTransitInput(cleanDigits(e.target.value).slice(0, 5));
                      }}
                    />
                  </div>
                  <div className="cr-field">
                    <label className="cr-label" htmlFor={institutionId}>
                      Institution (3)
                    </label>
                    <input
                      id={institutionId}
                      type="text"
                      inputMode="numeric"
                      className="cr-input cr-mono-input"
                      placeholder="001"
                      maxLength={3}
                      value={institutionInput}
                      disabled={isWorking}
                      onChange={(e) => {
                        setError(null);
                        setInstitutionInput(cleanDigits(e.target.value).slice(0, 3));
                      }}
                    />
                  </div>
                  <div className="cr-field">
                    <label className="cr-label" htmlFor={accountId}>
                      Account #
                    </label>
                    <input
                      id={accountId}
                      type="text"
                      inputMode="numeric"
                      className="cr-input cr-mono-input"
                      placeholder="0001234567"
                      maxLength={12}
                      value={accountInput}
                      disabled={isWorking}
                      onChange={(e) => {
                        setError(null);
                        setAccountInput(cleanDigits(e.target.value).slice(0, 12));
                      }}
                    />
                  </div>
                </div>
              )}
              <button
                type="button"
                className="cr-manual-toggle"
                disabled={isWorking}
                onClick={() => {
                  setError(null);
                  setManualBankMode(false);
                }}
              >
                ← Connect bank instantly instead
              </button>
            </div>
          )
        ) : isIbanCountry ? (
          <div className="cr-iban-stack">
            <div className="cr-field">
              <div className="cr-label-row">
                <label className="cr-label" htmlFor={ibanId}>
                  IBAN
                </label>
                <span className="cr-label-hint">Auto-formatted &amp; verified live</span>
              </div>
              <div className={cn('cr-input-wrap', ibanMod97Valid && 'is-valid')}>
                <input
                  id={ibanId}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  className="cr-input cr-mono-input cr-iban-input"
                  placeholder={
                    upperCountry === 'IT'
                      ? 'IT60 X054 2811 1010 0000 0123 456'
                      : `${upperCountry}00 0000 0000 0000 0000 00`
                  }
                  value={ibanInput}
                  disabled={isWorking}
                  onChange={(e) => {
                    setError(null);
                    setIbanInput(formatIbanDisplay(e.target.value));
                  }}
                />
                {ibanChecking ? (
                  <Loader2 size={14} className="cr-input-check spin-icon" aria-hidden="true" />
                ) : ibanMod97Valid && ibanLookup?.valid !== false ? (
                  <Check size={14} className="cr-input-check is-ok" aria-hidden="true" />
                ) : null}
              </div>
            </div>

            {ibanLookup?.valid && (
              <div className="cr-bank-badge" role="status">
                <span className="cr-bank-badge-left">
                  <Check size={14} aria-hidden="true" />
                  <span>{ibanLookup.bankName ? ibanLookup.bankName.toUpperCase() : 'IBAN VERIFIED'}</span>
                </span>
                <span className="cr-bank-badge-right">
                  {ibanLookup.bic ? `${ibanLookup.bic} · ` : ''}
                  {(ibanLookup.currency || currency).toUpperCase()}
                </span>
              </div>
            )}

            {expectedIbanLength > 0 && cleanIban.length >= expectedIbanLength && !ibanMod97Valid && !error && (
              <div className="co-error-alert" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>Check your IBAN digits — checksum is invalid.</span>
              </div>
            )}
          </div>
        ) : upperCountry === 'GB' ? (
          <div className="cr-two-col">
            <div className="cr-field">
              <label className="cr-label" htmlFor={routingId}>
                Sort code
              </label>
              <input
                id={routingId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="10-88-00"
                maxLength={8}
                value={formatSortCode(routingInput)}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setRoutingInput(cleanDigits(e.target.value).slice(0, 6));
                }}
              />
            </div>
            <div className="cr-field">
              <label className="cr-label" htmlFor={accountId}>
                Account number
              </label>
              <input
                id={accountId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="00012345"
                maxLength={8}
                value={accountInput}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setAccountInput(cleanDigits(e.target.value).slice(0, 8));
                }}
              />
            </div>
          </div>
        ) : upperCountry === 'AU' ? (
          <div className="cr-two-col">
            <div className="cr-field">
              <label className="cr-label" htmlFor={routingId}>
                BSB
              </label>
              <input
                id={routingId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="000-000"
                maxLength={7}
                value={formatBsb(routingInput)}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setRoutingInput(cleanDigits(e.target.value).slice(0, 6));
                }}
              />
            </div>
            <div className="cr-field">
              <label className="cr-label" htmlFor={accountId}>
                Account number
              </label>
              <input
                id={accountId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="000123456"
                maxLength={10}
                value={accountInput}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setAccountInput(cleanDigits(e.target.value).slice(0, 10));
                }}
              />
            </div>
          </div>
        ) : (
          <div className="cr-three-col">
            <div className="cr-field">
              <label className="cr-label" htmlFor={bankCodeId}>
                Bank code
              </label>
              <input
                id={bankCodeId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="1100"
                maxLength={4}
                value={bankCodeInput}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setBankCodeInput(cleanDigits(e.target.value).slice(0, 4));
                }}
              />
            </div>
            <div className="cr-field">
              <label className="cr-label" htmlFor={branchCodeId}>
                Branch
              </label>
              <input
                id={branchCodeId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="000"
                maxLength={3}
                value={branchCodeInput}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setBranchCodeInput(cleanDigits(e.target.value).slice(0, 3));
                }}
              />
            </div>
            <div className="cr-field">
              <label className="cr-label" htmlFor={accountId}>
                Account #
              </label>
              <input
                id={accountId}
                type="text"
                inputMode="numeric"
                className="cr-input cr-mono-input"
                placeholder="000123456"
                maxLength={16}
                value={accountInput}
                disabled={isWorking}
                onChange={(e) => {
                  setError(null);
                  setAccountInput(cleanDigits(e.target.value).slice(0, 16));
                }}
              />
            </div>
          </div>
        )
      ) : (
        <div className="cr-debit-stack">
          <div className="cr-field">
            <label className="cr-label">Debit card</label>
            <div className="cr-card-element-box">
              <CardElement
                options={DEBIT_CARD_OPTIONS}
                onChange={(event) => {
                  setCardComplete(event.complete);
                  if (event.error) {
                    setError(formatActionablePaymentError(event.error));
                  } else {
                    setError(null);
                  }
                }}
              />
            </div>
          </div>
          <span className="cr-debit-hint">
            Visa or Mastercard debit card only. Credit and prepaid cards cannot receive payouts.
          </span>
        </div>
      )}

      {showTerms && (
        <label className="cr-terms-row">
          <input
            type="checkbox"
            className="cr-terms-checkbox"
            checked={tosAccepted}
            disabled={isWorking}
            onChange={(e) => {
              setError(null);
              setTosAccepted(e.target.checked);
            }}
          />
          <span className="cr-terms-copy">
            I accept the{' '}
            <a href="/terms" target="_blank" rel="noopener noreferrer">
              Creator Terms
            </a>{' '}
            &amp;{' '}
            <a
              href="https://stripe.com/connect-account/legal"
              target="_blank"
              rel="noopener noreferrer"
            >
              Connected Account Agreement
            </a>
            .
          </span>
        </label>
      )}

      {error && (
        <div className="co-error-alert" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <div className="cr-footer">
        <button
          type="button"
          className="cr-ghost-btn"
          disabled={isWorking || connectingBank}
          onClick={onCancel}
        >
          {showBackArrow && <ArrowLeft size={13} aria-hidden="true" />}
          <span>{cancelLabel}</span>
        </button>
        <button type="submit" className="cr-primary-btn" disabled={!canSubmit}>
          {isWorking ? (
            <Loader2 size={14} className="spin-icon" aria-hidden="true" />
          ) : (
            <Sparkles size={13} aria-hidden="true" />
          )}
          <span>{isWorking ? submittingLabel : submitLabel}</span>
        </button>
      </div>
    </form>
  );
};

export interface PayoutMethodFormProps {
  payouts: PayoutsHook;
  onDone: () => void;
  onCancel: () => void;
}

export const PayoutMethodForm: React.FC<PayoutMethodFormProps> = ({
  payouts,
  onDone,
  onCancel,
}) => {
  const supported = useMemo(
    () =>
      payouts.data?.supportedCountries && payouts.data.supportedCountries.length > 0
        ? payouts.data.supportedCountries
        : [...CANONICAL_COUNTRIES],
    [payouts.data?.supportedCountries],
  );
  const country = useMemo(
    () => detectInitialCountry(supported, payouts.data?.country, payouts.data?.detectedCountry),
    [supported, payouts.data?.country, payouts.data?.detectedCountry],
  );
  const initialCurrency = useMemo(() => currencyForCountry(country), [country]);
  const stripePromise = useMemo(() => getStripePromise().catch(() => null), []);
  const elementsOptions = useMemo(
    () => ({
      mode: 'setup' as const,
      currency: initialCurrency,
      appearance: CREATOR_ELEMENTS_APPEARANCE,
    }),
    [initialCurrency],
  );

  const email = payouts.data?.detectedEmail ?? getStoredOAuthEmail() ?? undefined;
  const holderName = getStoredOAuthName() ?? undefined;

  return (
    <Elements stripe={stripePromise} options={elementsOptions}>
      <PayoutMethodFields
        country={country}
        email={email}
        holderName={holderName}
        debitCardCountries={payouts.data?.debitCardCountries}
        financialConnectionsCountries={payouts.data?.financialConnectionsCountries}
        submitLabel="SAVE PAYOUT METHOD"
        submittingLabel="SAVING…"
        cancelLabel="CANCEL"
        busy={payouts.isUpdatingMethod}
        onCancel={onCancel}
        onSubmitToken={async (token) => {
          await payouts.updateMethod(token);
          toast.success('Payout method updated');
          onDone();
        }}
      />
    </Elements>
  );
};

interface IdentitySnapshot {
  email: string;
  firstName: string;
  lastName: string;
  dob: { day: number; month: number; year: number };
  country: string;
  address: {
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode: string;
    country: string;
  };
  phone?: string;
  ssnLast4?: string;
  idNumber?: string;
  nationality?: string;
}

interface CreatorInnerProps {
  payouts: PayoutsHook;
  supportedCountries: string[];
  initialCountry: string;
  initialEmail: string;
  initialName: string;
  initialStep: 'identity' | 'document';
  mode: 'onboard' | 'identity' | 'document';
  onClose: () => void;
}

const CreatorInner: React.FC<CreatorInnerProps> = ({
  payouts,
  supportedCountries,
  initialCountry,
  initialEmail,
  initialName,
  initialStep,
  mode,
  onClose,
}) => {
  const elements = useElements();
  const dobFieldId = useId();
  const extraFieldId = useId();
  const frontFileId = useId();
  const backFileId = useId();

  const [step, setStep] = useState<'identity' | 'payout' | 'document'>(initialStep);
  const [email, setEmail] = useState(initialEmail);
  const [country, setCountry] = useState(initialCountry);
  const [dobInput, setDobInput] = useState('');
  const [ssnLast4, setSsnLast4] = useState('');
  const [idNumber, setIdNumber] = useState('');
  const [addressValue, setAddressValue] = useState<StripeAddressElementChangeEvent['value'] | null>(
    null,
  );
  const [identitySnapshot, setIdentitySnapshot] = useState<IdentitySnapshot | null>(null);
  const [step1Error, setStep1Error] = useState<string | null>(null);

  // Optional post-threshold ID verification state
  const [frontFile, setFrontFile] = useState<File | null>(null);
  const [backFile, setBackFile] = useState<File | null>(null);
  const [docError, setDocError] = useState<string | null>(null);

  const currentlyDue = payouts.data?.currentlyDue ?? [];
  const needsPhone = currentlyDue.some((item) => item.includes('phone'));
  const needsSsnLast4 =
    country === 'US' || currentlyDue.some((item) => item.includes('ssn_last_4'));
  const needsIdNumber =
    country === 'SG' || currentlyDue.some((item) => item.includes('id_number'));
  const needsExternalAccount =
    !payouts.data?.payoutMethod ||
    currentlyDue.some((item) => item.includes('external_account'));

  const linkAuthOptions = useMemo(
    () => (initialEmail ? { defaultValues: { email: initialEmail } } : {}),
    [initialEmail],
  );

  const addressOptions = useMemo<StripeAddressElementOptions>(
    () => ({
      mode: 'billing',
      allowedCountries: supportedCountries,
      autocomplete: { mode: 'automatic' },
      fields: { phone: needsPhone ? 'always' : 'never' },
      ...(needsPhone ? { validation: { phone: { required: 'always' } } } : {}),
      display: { name: 'full' },
      defaultValues: {
        ...(initialName ? { name: initialName } : {}),
        address: { country: initialCountry },
      },
    }),
    [supportedCountries, needsPhone, initialName, initialCountry],
  );

  const handleLinkAuthChange = useCallback((event: StripeLinkAuthenticationElementChangeEvent) => {
    const nextEmail = event.value?.email?.trim() ?? '';
    if (nextEmail) setEmail(nextEmail);
    setStep1Error(null);
  }, []);

  const handleAddressChange = useCallback((event: StripeAddressElementChangeEvent) => {
    setAddressValue(event.value);
    const nextCountry = event.value?.address?.country?.trim().toUpperCase();
    if (nextCountry && nextCountry.length === 2) {
      setCountry(nextCountry);
    }
    setStep1Error(null);
  }, []);

  const handleIdentityNext = async (e: React.FormEvent) => {
    e.preventDefault();
    setStep1Error(null);

    const trimmedEmail = email.trim();
    const at = trimmedEmail.indexOf('@');
    if (
      trimmedEmail.length < 5 ||
      at <= 0 ||
      at !== trimmedEmail.lastIndexOf('@') ||
      !trimmedEmail.slice(at + 1).includes('.')
    ) {
      setStep1Error('Enter a valid email address.');
      return;
    }

    let latestAddr = addressValue;
    let addrComplete = false;
    const addressEl = elements?.getElement(AddressElement);
    if (addressEl) {
      const live = await addressEl.getValue();
      latestAddr = live.value;
      addrComplete = live.complete;
      setAddressValue(live.value);
    }

    if (!latestAddr) {
      setStep1Error('Complete your legal name and address to continue.');
      return;
    }

    const parsedName = splitLegalName(latestAddr.name || '');
    if (!parsedName) {
      setStep1Error('Enter your full legal name (first and last name).');
      return;
    }

    const resolvedCountry = (latestAddr.address.country || country).trim().toUpperCase();
    if (
      !latestAddr.address.line1?.trim() ||
      !latestAddr.address.city?.trim() ||
      !latestAddr.address.postal_code?.trim()
    ) {
      setStep1Error('Enter your street address, city, and postal code.');
      return;
    }
    if (needsPhone && !latestAddr.phone?.trim()) {
      setStep1Error('Enter your phone number to complete verification.');
      return;
    }
    if (!addrComplete && resolvedCountry === 'US' && !latestAddr.address.state?.trim()) {
      setStep1Error('Select your state to complete your address.');
      return;
    }

    const parsedDob = parseDob(dobInput);
    if (!parsedDob) {
      setStep1Error('Enter a valid date of birth (you must be at least 18).');
      return;
    }

    const cleanSsn = cleanDigits(ssnLast4);
    if (needsSsnLast4 && cleanSsn.length !== 4) {
      setStep1Error('Enter the last 4 digits of your SSN.');
      return;
    }

    const trimmedId = idNumber.trim().toUpperCase();
    if (needsIdNumber && trimmedId.length < 5) {
      setStep1Error('Enter your NRIC or FIN number.');
      return;
    }

    const snapshot: IdentitySnapshot = {
      email: trimmedEmail,
      firstName: parsedName.firstName,
      lastName: parsedName.lastName,
      dob: parsedDob,
      country: resolvedCountry,
      address: {
        line1: latestAddr.address.line1.trim(),
        ...(latestAddr.address.line2?.trim() ? { line2: latestAddr.address.line2.trim() } : {}),
        city: latestAddr.address.city.trim(),
        ...(latestAddr.address.state?.trim() ? { state: latestAddr.address.state.trim() } : {}),
        postalCode: latestAddr.address.postal_code.trim(),
        country: resolvedCountry,
      },
      ...(latestAddr.phone?.trim() ? { phone: latestAddr.phone.trim() } : {}),
      ...(needsSsnLast4 ? { ssnLast4: cleanSsn } : {}),
      ...(needsIdNumber ? { idNumber: trimmedId, nationality: resolvedCountry } : {}),
    };

    setIdentitySnapshot(snapshot);
    setCountry(resolvedCountry);

    if (mode === 'identity' && !needsExternalAccount) {
      try {
        const res = await payouts.onboard({
          ...snapshot,
          tosAccepted: true,
        });
        if (res.status === 'active' || res.isCreator) {
          toast.success('Creators tier unlocked');
          onClose();
          return;
        }
        if (res.currentlyDue.some((item) => item.includes('document'))) {
          setStep('document');
          return;
        }
        toast.success('Verification details updated');
        onClose();
      } catch (err) {
        setStep1Error(formatActionablePaymentError(err, 'Could not update verification details.'));
      }
      return;
    }

    setStep('payout');
  };

  const handleCompleteOnboarding = async (externalAccountToken: string) => {
    if (!identitySnapshot) {
      setStep('identity');
      return;
    }
    const payload: CreatorOnboardPayload = {
      ...identitySnapshot,
      externalAccountToken,
      tosAccepted: true,
    };
    const res = await payouts.onboard(payload);
    if (res.status === 'active' || res.isCreator) {
      toast.success('Creators tier unlocked');
      onClose();
      return;
    }
    if (res.currentlyDue.some((item) => item.includes('document'))) {
      toast.info('One more step: upload a photo ID to activate payouts.');
      setStep('document');
      return;
    }
    toast.success('Creator details submitted');
    onClose();
  };

  const handleDocumentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!frontFile || payouts.isUploadingDocument) return;
    setDocError(null);
    try {
      const front = await readFileAsBase64(frontFile);
      const back = backFile ? await readFileAsBase64(backFile) : null;
      const res = await payouts.uploadDocument({
        frontBase64: front.base64,
        frontMime: front.mime,
        ...(back ? { backBase64: back.base64, backMime: back.mime } : {}),
      });
      await payouts.refresh(true);
      toast.success(
        res.status === 'active'
          ? 'Creators tier unlocked'
          : 'Verification document uploaded',
      );
      onClose();
    } catch (err) {
      setDocError(formatActionablePaymentError(err, 'Could not upload verification document.'));
    }
  };

  const holderName = identitySnapshot
    ? `${identitySnapshot.firstName} ${identitySnapshot.lastName}`
    : addressValue?.name || initialName;

  return (
    <div className="cr-modal-body">
      {step !== 'document' ? (
        <div className="cr-stepper" aria-label="Verification steps">
          <div className={cn('cr-step', step === 'identity' ? 'is-current' : 'is-done')}>
            <span className="cr-step-num">
              {step === 'payout' ? <Check size={11} aria-hidden="true" /> : '1'}
            </span>
            <span className="cr-step-label">IDENTITY</span>
          </div>
          <span className={cn('cr-step-line', step === 'payout' && 'is-done')} aria-hidden="true" />
          <div className={cn('cr-step', step === 'payout' && 'is-current')}>
            <span className="cr-step-num">2</span>
            <span className="cr-step-label">PAYOUT</span>
          </div>
        </div>
      ) : (
        <div className="cr-stepper" aria-label="Identity document verification">
          <div className="cr-step is-current">
            <span className="cr-step-num">
              <FileUp size={11} aria-hidden="true" />
            </span>
            <span className="cr-step-label">VERIFY ID</span>
          </div>
        </div>
      )}

      {/* Keep Step 1 mounted while on Step 2 so clicking Back preserves Stripe Link & Address autofill */}
      <form
        className={cn('cr-form', step !== 'identity' && 'cr-is-hidden')}
        onSubmit={(e) => void handleIdentityNext(e)}
      >
        <div className="cr-element-slot">
          <LinkAuthenticationElement
            options={linkAuthOptions}
            onChange={handleLinkAuthChange}
          />
        </div>

        <div className="cr-element-slot">
          <AddressElement options={addressOptions} onChange={handleAddressChange} />
        </div>

        <div className={cn('cr-extra-row', (needsSsnLast4 || needsIdNumber) && 'is-two-col')}>
          <div className="cr-field">
            <label className="cr-label" htmlFor={dobFieldId}>
              Date of birth
            </label>
            <input
              id={dobFieldId}
              type="date"
              autoComplete="bday"
              min="1900-01-01"
              max={maxDobIso()}
              className="cr-input cr-date-input"
              value={dobInput}
              disabled={payouts.isOnboarding}
              onChange={(e) => {
                setStep1Error(null);
                setDobInput(e.target.value);
              }}
            />
          </div>

          {needsSsnLast4 && (
            <div className="cr-field">
              <label className="cr-label" htmlFor={extraFieldId}>
                SSN last 4
              </label>
              <input
                id={extraFieldId}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                placeholder="1234"
                className="cr-input cr-mono-input"
                value={ssnLast4}
                disabled={payouts.isOnboarding}
                onChange={(e) => {
                  setStep1Error(null);
                  setSsnLast4(cleanDigits(e.target.value).slice(0, 4));
                }}
              />
            </div>
          )}

          {!needsSsnLast4 && needsIdNumber && (
            <div className="cr-field">
              <label className="cr-label" htmlFor={extraFieldId}>
                NRIC / FIN
              </label>
              <input
                id={extraFieldId}
                type="text"
                autoComplete="off"
                maxLength={16}
                placeholder="S1234567A"
                className="cr-input cr-mono-input"
                value={idNumber}
                disabled={payouts.isOnboarding}
                onChange={(e) => {
                  setStep1Error(null);
                  setIdNumber(e.target.value.toUpperCase());
                }}
              />
            </div>
          )}
        </div>

        {step1Error && (
          <div className="co-error-alert" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{step1Error}</span>
          </div>
        )}

        <div className="cr-footer">
          <button
            type="button"
            className="cr-ghost-btn"
            disabled={payouts.isOnboarding}
            onClick={onClose}
          >
            <span>CANCEL</span>
          </button>
          <button
            type="submit"
            className="cr-primary-btn"
            disabled={payouts.isOnboarding}
          >
            {payouts.isOnboarding ? (
              <Loader2 size={14} className="spin-icon" aria-hidden="true" />
            ) : (
              <>
                <span>
                  {mode === 'identity' && !needsExternalAccount
                    ? 'SAVE DETAILS'
                    : 'NEXT · PAYOUT'}
                </span>
                {!(mode === 'identity' && !needsExternalAccount) && (
                  <ArrowRight size={13} aria-hidden="true" />
                )}
              </>
            )}
          </button>
        </div>
      </form>

      {step === 'payout' && (
        <PayoutMethodFields
          country={country}
          email={identitySnapshot?.email || email}
          holderName={holderName}
          debitCardCountries={payouts.data?.debitCardCountries}
          financialConnectionsCountries={payouts.data?.financialConnectionsCountries}
          showTerms
          submitLabel="UNLOCK CREATORS TIER"
          submittingLabel="ACTIVATING…"
          cancelLabel="BACK"
          showBackArrow
          busy={payouts.isOnboarding}
          onCancel={() => setStep('identity')}
          onSubmitToken={handleCompleteOnboarding}
        />
      )}

      {step === 'document' && (
        <form className="cr-form" onSubmit={(e) => void handleDocumentSubmit(e)}>
          <div className="cr-doc-grid">
            <label className={cn('cr-doc-box', frontFile && 'has-file')} htmlFor={frontFileId}>
              <input
                id={frontFileId}
                type="file"
                accept="image/jpeg,image/png,application/pdf"
                className="cr-doc-input"
                disabled={payouts.isUploadingDocument}
                onChange={(e) => {
                  setDocError(null);
                  setFrontFile(e.target.files?.[0] ?? null);
                }}
              />
              <FileUp size={16} aria-hidden="true" />
              <span className="cr-doc-title">
                {frontFile ? frontFile.name : 'Front of ID (required)'}
              </span>
              <span className="cr-doc-sub">Passport, driver&apos;s license, or national ID · JPG/PNG/PDF</span>
            </label>

            <label className={cn('cr-doc-box', backFile && 'has-file')} htmlFor={backFileId}>
              <input
                id={backFileId}
                type="file"
                accept="image/jpeg,image/png,application/pdf"
                className="cr-doc-input"
                disabled={payouts.isUploadingDocument}
                onChange={(e) => {
                  setDocError(null);
                  setBackFile(e.target.files?.[0] ?? null);
                }}
              />
              <FileUp size={16} aria-hidden="true" />
              <span className="cr-doc-title">
                {backFile ? backFile.name : 'Back of ID (optional)'}
              </span>
              <span className="cr-doc-sub">Required only for two-sided ID cards · Max 8 MB</span>
            </label>
          </div>

          {docError && (
            <div className="co-error-alert" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{docError}</span>
            </div>
          )}

          <div className="cr-footer">
            <button
              type="button"
              className="cr-ghost-btn"
              disabled={payouts.isUploadingDocument}
              onClick={onClose}
            >
              <span>CANCEL</span>
            </button>
            <button
              type="submit"
              className="cr-primary-btn"
              disabled={!frontFile || payouts.isUploadingDocument}
            >
              {payouts.isUploadingDocument ? (
                <Loader2 size={14} className="spin-icon" aria-hidden="true" />
              ) : (
                <Check size={14} aria-hidden="true" />
              )}
              <span>{payouts.isUploadingDocument ? 'UPLOADING…' : 'SUBMIT DOCUMENT'}</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

export interface CreatorModalProps {
  isOpen: boolean;
  onClose: () => void;
  payouts: PayoutsHook;
  mode?: 'onboard' | 'identity' | 'document';
}

export const CreatorModal: React.FC<CreatorModalProps> = ({
  isOpen,
  onClose,
  payouts,
  mode = 'onboard',
}) => {
  const supportedCountries = useMemo(
    () =>
      payouts.data?.supportedCountries && payouts.data.supportedCountries.length > 0
        ? payouts.data.supportedCountries
        : [...CANONICAL_COUNTRIES],
    [payouts.data?.supportedCountries],
  );

  const initialCountry = useMemo(
    () =>
      detectInitialCountry(
        supportedCountries,
        payouts.data?.country,
        payouts.data?.detectedCountry,
      ),
    [supportedCountries, payouts.data?.country, payouts.data?.detectedCountry],
  );

  const initialEmail = useMemo(
    () => payouts.data?.detectedEmail ?? getStoredOAuthEmail() ?? '',
    [payouts.data?.detectedEmail],
  );
  const initialName = useMemo(() => getStoredOAuthName() ?? '', []);
  const initialCurrency = useMemo(() => currencyForCountry(initialCountry), [initialCountry]);

  const stripePromise = useMemo(() => getStripePromise().catch(() => null), []);
  const elementsOptions = useMemo(
    () => ({
      mode: 'setup' as const,
      currency: initialCurrency,
      appearance: CREATOR_ELEMENTS_APPEARANCE,
    }),
    [initialCurrency],
  );

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="CREATORS TIER"
      headerMeta={<span className="cr-free-pill">FREE</span>}
      size="md"
      className="session-modal creator-studio-modal"
    >
      <Elements stripe={stripePromise} options={elementsOptions}>
        <CreatorInner
          payouts={payouts}
          supportedCountries={supportedCountries}
          initialCountry={initialCountry}
          initialEmail={initialEmail}
          initialName={initialName}
          initialStep={mode === 'document' ? 'document' : 'identity'}
          mode={mode}
          onClose={onClose}
        />
      </Elements>
    </Modal>
  );
};
