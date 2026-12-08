import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { FileCheck2, Loader2, ShieldCheck, UserCheck } from 'lucide-react';
import type {
  AlternativeGroup,
  Identifier,
  IdentifierRequirements,
  IdentifierType,
  KycInfo,
} from '@stripe/crypto';
import type { NetworkId } from '@compose-market/sdk/chains';
import { Button } from '@/components/ui/button';
import {
  cleanError,
  fetchOnrampCustomer,
  isCoordinatorAuthError,
  type Coordinator,
  type Customer,
} from '@/lib/onramp';
import { cn } from '@/lib/utils';

export type Mode = 'register' | 'kyc' | 'documents';
export type Tier = 'l0' | 'l1' | 'eu';
export type Stage = 'profile' | 'identifiers' | 'attestation' | 'documents';

export interface Country {
  code: string;
  label: string;
}

export interface Props {
  mode: Mode;
  coordinator: Coordinator;
  email: string;
  customer: Customer | null;
  userAddress: string;
  network: NetworkId;
  walletAddress: string;
  geoCountry?: string | null;
  prefill?: KycInfo | null;
  cancelLabel: string;
  onRegistered: (email: string) => void;
  onCompleted: (customer: Customer) => void;
  onChangeEmail: () => void;
  onAuthExpired: () => void;
  onCancel: () => void;
}

interface Identity {
  givenName: string;
  surname: string;
  dob: string;
  country: string;
  line1: string;
  city: string;
  state: string;
  postalCode: string;
  ssn: string;
  nationality: string;
  birthCountry: string;
  birthCity: string;
}

interface Registration {
  fullName: string;
  phone: string;
  country: string;
}

export const COUNTRIES: readonly Country[] = [
  { code: 'US', label: 'United States' },
  { code: 'AT', label: 'Austria' },
  { code: 'BE', label: 'Belgium' },
  { code: 'BG', label: 'Bulgaria' },
  { code: 'HR', label: 'Croatia' },
  { code: 'CY', label: 'Cyprus' },
  { code: 'CZ', label: 'Czechia' },
  { code: 'DK', label: 'Denmark' },
  { code: 'EE', label: 'Estonia' },
  { code: 'FI', label: 'Finland' },
  { code: 'FR', label: 'France' },
  { code: 'DE', label: 'Germany' },
  { code: 'GR', label: 'Greece' },
  { code: 'HU', label: 'Hungary' },
  { code: 'IE', label: 'Ireland' },
  { code: 'IT', label: 'Italy' },
  { code: 'LV', label: 'Latvia' },
  { code: 'LT', label: 'Lithuania' },
  { code: 'LU', label: 'Luxembourg' },
  { code: 'MT', label: 'Malta' },
  { code: 'NL', label: 'Netherlands' },
  { code: 'PL', label: 'Poland' },
  { code: 'PT', label: 'Portugal' },
  { code: 'RO', label: 'Romania' },
  { code: 'SK', label: 'Slovakia' },
  { code: 'SI', label: 'Slovenia' },
  { code: 'ES', label: 'Spain' },
  { code: 'SE', label: 'Sweden' },
];

export const EU_COUNTRIES: readonly Country[] = COUNTRIES.filter((entry) => entry.code !== 'US');

const COUNTRY_CODES = new Set<string>(COUNTRIES.map((entry) => entry.code));
const EU_CODES = new Set<string>(EU_COUNTRIES.map((entry) => entry.code));

const IDENTIFIER_LABELS: ReadonlyMap<IdentifierType, string> = new Map<IdentifierType, string>([
  ['at_stn', 'Austrian Tax ID (Steuernummer)'],
  ['be_nrn', 'Belgian National Register Number'],
  ['bg_ucn', 'Bulgarian Personal Number (EGN)'],
  ['cy_tic', 'Cypriot Tax Identification Code'],
  ['cz_rc', 'Czech Birth Number (Rodné číslo)'],
  ['de_stn', 'German Tax ID (Steuer-ID)'],
  ['dk_cpr', 'Danish CPR Number'],
  ['ee_ik', 'Estonian Personal Code (Isikukood)'],
  ['es_nif', 'Spanish Tax ID (NIF / NIE)'],
  ['fi_hetu', 'Finnish Personal Identity Code (HETU)'],
  ['fr_nir', 'French National ID (NIR)'],
  ['fr_spi', 'French Tax Number (Numéro fiscal / SPI)'],
  ['gr_afm', 'Greek Tax ID (AFM)'],
  ['hr_oib', 'Croatian Personal ID (OIB)'],
  ['hu_ad', 'Hungarian Tax ID (Adóazonosító jel)'],
  ['ie_ppsn', 'Irish PPS Number'],
  ['is_kt', 'Icelandic ID Number (Kennitala)'],
  ['it_cf', 'Italian Tax Code (Codice Fiscale)'],
  ['lt_ak', 'Lithuanian Personal Code'],
  ['lu_nif', 'Luxembourg Tax ID (Matricule)'],
  ['lv_pk', 'Latvian Personal Code'],
  ['mt_nic', 'Maltese National ID Card'],
  ['mt_pp', 'Maltese Passport Number'],
  ['nl_bsn', 'Dutch Citizen Service Number (BSN)'],
  ['pl_pesel', 'Polish PESEL'],
  ['pl_nip', 'Polish Tax ID (NIP)'],
  ['pt_nif', 'Portuguese Tax ID (NIF)'],
  ['ro_cnp', 'Romanian Personal Numeric Code (CNP)'],
  ['se_pin', 'Swedish Personal Identity Number'],
  ['si_pin', 'Slovenian EMŠO / Tax ID'],
  ['sk_rc', 'Slovak Birth Number (Rodné číslo)'],
]);

const REJECTION_GUIDANCE: ReadonlyMap<string, string> = new Map<string, string>([
  ['address_validation_failed', 'Verify your street address, city, and postal code, then resubmit.'],
  ['dob_mismatch', 'Check your date of birth and resubmit.'],
  ['name_mismatch', 'Enter your legal first and last name exactly as shown on your ID.'],
  ['id_number_invalid', 'Check your Social Security Number digits and resubmit.'],
  ['id_number_mismatch', 'Check your Social Security Number digits and resubmit.'],
  ['document_unreadable', 'Upload a clear, well-lit photo of your ID document.'],
  ['document_expired', 'Use a valid, unexpired government-issued photo ID.'],
  ['selfie_mismatch', 'Retake your verification photo in bright, even lighting.'],
]);

function extractDigits(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      out += raw[i];
    }
  }
  return out;
}

function parseDob(raw: string): { year: number; month: number; day: number } | null {
  const parts = raw.trim().split('-');
  if (parts.length !== 3) return null;
  const year = Number.parseInt(parts[0], 10);
  const month = Number.parseInt(parts[1], 10);
  const day = Number.parseInt(parts[2], 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function normalizeCountryCode(raw: string | null | undefined, euOnly = false): string | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (euOnly) return EU_CODES.has(upper) ? upper : null;
  return COUNTRY_CODES.has(upper) ? upper : null;
}

function formatDobInput(prefill?: KycInfo | null): string {
  const dob = prefill?.date_of_birth;
  if (!dob || !dob.year || !dob.month || !dob.day) return '';
  const yyyy = String(dob.year).padStart(4, '0');
  const mm = String(dob.month).padStart(2, '0');
  const dd = String(dob.day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function initialEuStage(customer: Customer | null): Stage {
  const fields = customer?.providedFields ?? [];
  if (!fields.includes('nationalities') || !fields.includes('address')) {
    return 'profile';
  }
  if (!fields.includes('identifiers')) {
    return 'identifiers';
  }
  if (!fields.includes('attestation')) {
    return 'attestation';
  }
  return 'documents';
}

function resolveTier(customer: Customer | null, geoCountry?: string | null): Tier {
  const region = customer?.kycRegion?.trim().toLowerCase() ?? '';
  if (region === 'eu') return 'eu';
  if (!region && geoCountry && EU_CODES.has(geoCountry.trim().toUpperCase())) return 'eu';
  const l0 = customer?.kycTiers.find((entry) => entry.tier === 'l0');
  const l1 = customer?.kycTiers.find((entry) => entry.tier === 'l1');
  if (l0?.status === 'verified' && l1?.status !== 'verified') return 'l1';
  if (l1?.status === 'rejected') return 'l1';
  return 'l0';
}

function buildRejectionGuidance(customer: Customer | null): string | null {
  if (!customer) return null;
  const rejectedTiers = customer.kycTiers.filter((entry) => entry.status === 'rejected');
  for (const tier of rejectedTiers) {
    for (const code of tier.errors) {
      const text = REJECTION_GUIDANCE.get(code.trim().toLowerCase());
      if (text) return text;
    }
  }
  if (rejectedTiers.length > 0) {
    return 'Check your identity details and resubmit.';
  }
  return null;
}

function resolveActiveIdentifiers(
  requirements: IdentifierRequirements | null,
  selectedAlternatives: Record<number, boolean>,
): IdentifierType[] {
  if (!requirements) return [];
  const base = requirements.identifiers.map((entry) => entry.type);
  const replaced = new Set<IdentifierType>();
  const added: IdentifierType[] = [];

  requirements.alternatives.forEach((group: AlternativeGroup, idx: number) => {
    if (selectedAlternatives[idx]) {
      for (const orig of group.original_missing_identifiers) {
        replaced.add(orig);
      }
      for (const alt of group.alternative_missing_identifiers) {
        if (!added.includes(alt)) added.push(alt);
      }
    }
  });

  const ordered: IdentifierType[] = [];
  for (const idType of base) {
    if (!replaced.has(idType) && !ordered.includes(idType)) {
      ordered.push(idType);
    }
  }
  for (const idType of added) {
    if (!ordered.includes(idType)) {
      ordered.push(idType);
    }
  }
  return ordered;
}

function formatIdentifierLabel(type: IdentifierType): string {
  return IDENTIFIER_LABELS.get(type) ?? type.toUpperCase();
}

function formatGroupLabel(types: readonly IdentifierType[]): string {
  return types.map(formatIdentifierLabel).join(' + ');
}

export const Kyc: React.FC<Props> = ({
  mode,
  coordinator,
  email,
  customer,
  userAddress,
  network,
  walletAddress,
  geoCountry,
  prefill,
  cancelLabel,
  onRegistered,
  onCompleted,
  onChangeEmail,
  onAuthExpired,
  onCancel,
}) => {
  const fieldPrefix = useId();
  const tier = useMemo(() => resolveTier(customer, geoCountry), [customer, geoCountry]);
  const isEu = tier === 'eu';
  const l0Verified = customer?.kycTiers.find((entry) => entry.tier === 'l0')?.status === 'verified';
  const l1Rejected = customer?.kycTiers.find((entry) => entry.tier === 'l1')?.status === 'rejected';
  const partialL1Only = tier === 'l1' && l0Verified && !l1Rejected;
  const rejectionGuidance = useMemo(() => buildRejectionGuidance(customer), [customer]);

  const defaultCountry = useMemo(() => {
    if (isEu) {
      return (
        normalizeCountryCode(prefill?.address?.country, true) ??
        normalizeCountryCode(geoCountry, true) ??
        'DE'
      );
    }
    return (
      normalizeCountryCode(prefill?.address?.country, false) ??
      normalizeCountryCode(geoCountry, false) ??
      'US'
    );
  }, [geoCountry, isEu, prefill]);

  const [registration, setRegistration] = useState<Registration>(() => ({
    fullName: [prefill?.given_name, prefill?.surname].filter(Boolean).join(' ').trim(),
    phone: '',
    country: normalizeCountryCode(geoCountry, false) ?? 'US',
  }));

  const [identity, setIdentity] = useState<Identity>(() => ({
    givenName: prefill?.given_name ?? '',
    surname: prefill?.surname ?? '',
    dob: formatDobInput(prefill),
    country: defaultCountry,
    line1: prefill?.address?.line1 ?? '',
    city: prefill?.address?.city ?? '',
    state: prefill?.address?.state ?? '',
    postalCode: prefill?.address?.postal_code ?? '',
    ssn: '',
    nationality: prefill?.nationalities?.[0] ?? defaultCountry,
    birthCountry: prefill?.birth_country ?? defaultCountry,
    birthCity: prefill?.birth_city ?? '',
  }));

  const [euStage, setEuStage] = useState<Stage>(() => initialEuStage(customer));
  const [requirements, setRequirements] = useState<IdentifierRequirements | null>(null);
  const [selectedAlternatives, setSelectedAlternatives] = useState<Record<number, boolean>>({});
  const [identifierValues, setIdentifierValues] = useState<Record<string, string>>({});
  const [loadingIdentifiers, setLoadingIdentifiers] = useState(false);

  const [attestationMounted, setAttestationMounted] = useState(false);
  const [attestationRetryNonce, setAttestationRetryNonce] = useState(0);
  const attestationHostRef = useRef<HTMLDivElement | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync EU stage if customer profile refreshes while mounted
  useEffect(() => {
    if (mode === 'kyc' && isEu) {
      setEuStage(initialEuStage(customer));
    }
  }, [customer, isEu, mode]);

  // Load EU missing identifiers when entering 'identifiers' stage
  useEffect(() => {
    if (mode !== 'kyc' || !isEu || euStage !== 'identifiers') return;
    let active = true;
    setLoadingIdentifiers(true);
    setError(null);

    void (async () => {
      try {
        const res = await coordinator.getMissingIdentifiers();
        if (!active) return;
        if (!res.identifiers || res.identifiers.length === 0) {
          setEuStage('attestation');
          return;
        }
        setRequirements(res);
        setSelectedAlternatives({});
      } catch (err) {
        if (!active) return;
        if (isCoordinatorAuthError(err)) {
          onAuthExpired();
          return;
        }
        setError(cleanError(err, 'Could not load verification requirements. Please try again.'));
      } finally {
        if (active) setLoadingIdentifiers(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [coordinator, euStage, isEu, mode, onAuthExpired]);

  // Mount EU CARF attestation element
  useEffect(() => {
    if (mode !== 'kyc' || !isEu || euStage !== 'attestation') return;
    let active = true;
    const host = attestationHostRef.current;
    if (host) host.replaceChildren();
    setAttestationMounted(false);
    setError(null);

    void (async () => {
      try {
        const el = await coordinator.promptUserAttestation('eu_carf', (result) => {
          if (!active) return;
          if (result.result === 'confirmed') {
            setEuStage('documents');
            return;
          }
          setError('Tax residency confirmation was cancelled. Please confirm to continue.');
        });
        if (!active) return;
        if (el && attestationHostRef.current) {
          attestationHostRef.current.replaceChildren(el);
          setAttestationMounted(true);
        }
      } catch (err) {
        if (!active) return;
        if (isCoordinatorAuthError(err)) {
          onAuthExpired();
          return;
        }
        setError(cleanError(err, 'Could not load tax residency confirmation. Please try again.'));
      }
    })();

    return () => {
      active = false;
      if (host) host.replaceChildren();
    };
  }, [attestationRetryNonce, coordinator, euStage, isEu, mode, onAuthExpired]);

  const refreshAndComplete = async () => {
    const profile = await fetchOnrampCustomer(userAddress, {
      fresh: true,
      network,
      walletAddress,
    });
    if (profile.authenticated && profile.customer) {
      onCompleted(profile.customer);
      return;
    }
    onAuthExpired();
  };

  const handleRegisterSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmedPhone = registration.phone.trim();
    if (!trimmedPhone || extractDigits(trimmedPhone).length < 7) {
      setError('Enter a valid phone number including country code (e.g. +14155551234).');
      return;
    }
    const normalizedPhone = trimmedPhone.startsWith('+') ? trimmedPhone : `+${extractDigits(trimmedPhone)}`;
    const countryCode = normalizeCountryCode(registration.country, false) ?? 'US';
    const fullName = registration.fullName.trim();

    setBusy(true);
    setError(null);
    try {
      await coordinator.registerLinkUser(
        email.trim(),
        normalizedPhone,
        countryCode,
        fullName || undefined,
      );
      onRegistered(email.trim());
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        onAuthExpired();
        return;
      }
      setError(cleanError(err, 'Could not create your checkout account. Check your details and try again.'));
    } finally {
      setBusy(false);
    }
  };

  const handleDocumentVerification = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await coordinator.verifyDocuments();
      if (outcome.result === 'abandoned') {
        setError('Photo ID verification was cancelled. You can try again when ready.');
        return;
      }
      await refreshAndComplete();
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        onAuthExpired();
        return;
      }
      setError(cleanError(err, 'Photo ID verification could not be completed. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  const handleUsKycSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;

    const payload: KycInfo = {};

    if (!partialL1Only) {
      const givenName = identity.givenName.trim();
      const surname = identity.surname.trim();
      const line1 = identity.line1.trim();
      const city = identity.city.trim();
      const state = identity.state.trim();
      const postalCode = identity.postalCode.trim();
      if (!givenName || !surname) {
        setError('Enter your legal first and last name.');
        return;
      }
      if (!line1 || !city || !state || !postalCode) {
        setError('Enter your full street address, city, state, and postal code.');
        return;
      }
      payload.given_name = givenName;
      payload.surname = surname;
      payload.address = {
        country: 'US',
        line1,
        city,
        state,
        postal_code: postalCode,
      };
    }

    if (tier === 'l1') {
      const dob = parseDob(identity.dob);
      if (!dob) {
        setError('Enter a valid date of birth.');
        return;
      }
      const ssnDigits = extractDigits(identity.ssn);
      if (ssnDigits.length !== 9 && ssnDigits.length !== 4) {
        setError('Enter the last 4 or full 9 digits of your Social Security Number.');
        return;
      }
      payload.date_of_birth = dob;
      payload.id_number = { type: 'us_ssn', value: ssnDigits };
    }

    setBusy(true);
    setError(null);
    try {
      await coordinator.submitKycInfo(payload);
      await refreshAndComplete();
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        onAuthExpired();
        return;
      }
      setError(cleanError(err, 'Identity verification could not be submitted. Please review your details.'));
    } finally {
      setBusy(false);
    }
  };

  const handleEuProfileSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;

    const givenName = identity.givenName.trim();
    const surname = identity.surname.trim();
    const dob = parseDob(identity.dob);
    const residenceCountry = normalizeCountryCode(identity.country, true);
    const nationality = normalizeCountryCode(identity.nationality, false);
    const birthCountry = normalizeCountryCode(identity.birthCountry, false);
    const birthCity = identity.birthCity.trim();
    const line1 = identity.line1.trim();
    const city = identity.city.trim();
    const state = identity.state.trim();
    const postalCode = identity.postalCode.trim();

    if (!givenName || !surname) {
      setError('Enter your legal first and last name.');
      return;
    }
    if (!dob) {
      setError('Enter a valid date of birth.');
      return;
    }
    if (!residenceCountry) {
      setError('Select a supported European Union country of residence.');
      return;
    }
    if (!nationality) {
      setError('Select your nationality.');
      return;
    }
    if (!birthCountry || !birthCity) {
      setError('Enter your country and city of birth.');
      return;
    }
    if (!line1 || !city || !postalCode) {
      setError('Enter your street address, city, and postal code.');
      return;
    }
    if (residenceCountry === 'IE' && !state) {
      setError('Enter your county.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await coordinator.submitKycInfo({
        given_name: givenName,
        surname,
        date_of_birth: dob,
        nationalities: [nationality],
        birth_country: birthCountry,
        birth_city: birthCity,
        address: {
          country: residenceCountry,
          line1,
          city,
          ...(residenceCountry === 'IE' ? { state } : {}),
          postal_code: postalCode,
        },
      });
      await fetchOnrampCustomer(userAddress, {
        fresh: true,
        network,
        walletAddress,
      }).catch(() => null);
      setEuStage('identifiers');
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        onAuthExpired();
        return;
      }
      setError(cleanError(err, 'Could not submit your verification details. Please check each field.'));
    } finally {
      setBusy(false);
    }
  };

  const activeIdentifierTypes = useMemo(
    () => resolveActiveIdentifiers(requirements, selectedAlternatives),
    [requirements, selectedAlternatives],
  );

  const handleEuIdentifiersSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;

    const payload: Identifier[] = [];
    for (const type of activeIdentifierTypes) {
      const value = (identifierValues[type] ?? '').trim();
      if (!value) {
        setError(`Enter your ${formatIdentifierLabel(type)}.`);
        return;
      }
      payload.push({ type, value });
    }

    setBusy(true);
    setError(null);
    try {
      const res = await coordinator.updateKycInfo(payload);
      if (res.invalid_identifiers && res.invalid_identifiers.length > 0) {
        const invalidLabels = res.invalid_identifiers
          .map((item) => formatIdentifierLabel(item as IdentifierType))
          .join(', ');
        setError(`Check the format of: ${invalidLabels}.`);
        setRequirements({
          identifiers: res.identifiers,
          alternatives: res.alternatives,
          carf_tin_required: res.carf_tin_required,
        });
        return;
      }
      if (res.completed || res.identifiers.length === 0) {
        setEuStage('attestation');
        return;
      }
      setRequirements({
        identifiers: res.identifiers,
        alternatives: res.alternatives,
        carf_tin_required: res.carf_tin_required,
      });
    } catch (err) {
      if (isCoordinatorAuthError(err)) {
        onAuthExpired();
        return;
      }
      setError(cleanError(err, 'Could not verify your identifier details. Please check and retry.'));
    } finally {
      setBusy(false);
    }
  };

  // --------------------------------------------------------------------------
  // Mode 1: Register Link Account (with editable email chip — R7-3)
  // --------------------------------------------------------------------------
  if (mode === 'register') {
    return (
      <form className="card-form" onSubmit={handleRegisterSubmit} noValidate>
        <div className="card-kyc-head">
          <UserCheck className="card-step-icon" size={16} />
          <div>
            <div className="card-kyc-title">Create your checkout profile</div>
            <div className="card-kyc-sub">One-time setup for instant card checkout.</div>
          </div>
        </div>

        <div className="card-email-chip">
          <span className="card-email-chip-val">{email}</span>
          <button
            type="button"
            className="card-inline-link"
            onClick={onChangeEmail}
            disabled={busy}
          >
            CHANGE
          </button>
        </div>

        <div className="card-field">
          <label className="card-label" htmlFor={`${fieldPrefix}-fullname`}>
            FULL NAME
          </label>
          <input
            id={`${fieldPrefix}-fullname`}
            className="card-input"
            type="text"
            autoComplete="name"
            placeholder="Alex Rivera"
            value={registration.fullName}
            onChange={(e) => setRegistration((prev) => ({ ...prev, fullName: e.target.value }))}
            disabled={busy}
          />
        </div>

        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-phone`}>
              MOBILE PHONE
            </label>
            <input
              id={`${fieldPrefix}-phone`}
              className="card-input"
              type="tel"
              autoComplete="tel"
              placeholder="+14155551234"
              value={registration.phone}
              onChange={(e) => setRegistration((prev) => ({ ...prev, phone: e.target.value }))}
              disabled={busy}
              required
            />
          </div>

          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-reg-country`}>
              COUNTRY
            </label>
            <select
              id={`${fieldPrefix}-reg-country`}
              className="card-input"
              value={registration.country}
              onChange={(e) => setRegistration((prev) => ({ ...prev, country: e.target.value }))}
              disabled={busy}
            >
              {COUNTRIES.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <p className="card-legal-note">
          By continuing, you agree to the{' '}
          <a href="https://link.com/terms" target="_blank" rel="noreferrer">
            Link Terms
          </a>{' '}
          and{' '}
          <a href="https://link.com/privacy" target="_blank" rel="noreferrer">
            Privacy Policy
          </a>
          .
        </p>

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
                <Loader2 className="spin" size={14} /> CREATING…
              </>
            ) : (
              'CONTINUE'
            )}
          </Button>
        </div>
      </form>
    );
  }

  // --------------------------------------------------------------------------
  // Mode 2: Document Verification (US L2 fallback OR EU final document stage)
  // --------------------------------------------------------------------------
  if (mode === 'documents' || (mode === 'kyc' && isEu && euStage === 'documents')) {
    return (
      <div className="card-form">
        <div className="card-kyc-head">
          <FileCheck2 className="card-step-icon" size={16} />
          <div>
            <div className="card-kyc-title">Verify your photo ID</div>
            <div className="card-kyc-sub">
              A quick government ID check is required before completing this purchase.
            </div>
          </div>
        </div>

        {rejectionGuidance && (
          <div className="card-guidance" role="note">
            {rejectionGuidance}
          </div>
        )}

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
            onClick={handleDocumentVerification}
            disabled={busy}
          >
            {busy ? (
              <>
                <Loader2 className="spin" size={14} /> VERIFYING…
              </>
            ) : (
              'VERIFY PHOTO ID'
            )}
          </Button>
        </div>
      </div>
    );
  }

  // --------------------------------------------------------------------------
  // Mode 3A: EU MiCA + CARF — Identifiers Stage (with `alternatives` — R9-2)
  // --------------------------------------------------------------------------
  if (isEu && euStage === 'identifiers') {
    return (
      <form className="card-form" onSubmit={handleEuIdentifiersSubmit} noValidate>
        <div className="card-kyc-head">
          <ShieldCheck className="card-step-icon" size={16} />
          <div>
            <div className="card-kyc-title">Tax & national identifier</div>
            <div className="card-kyc-sub">Required under EU regulations before card checkout.</div>
          </div>
        </div>

        {loadingIdentifiers ? (
          <div className="card-status-panel" role="status">
            <Loader2 className="spin" size={16} />
            <span>Loading verification fields…</span>
          </div>
        ) : (
          <>
            {requirements && requirements.alternatives.length > 0 && (
              <div className="card-alt-list">
                {requirements.alternatives.map((group, idx) => {
                  const usingAlt = Boolean(selectedAlternatives[idx]);
                  return (
                    <div key={idx} className="card-alt-group" role="group" aria-label="Identifier option">
                      <button
                        type="button"
                        className={cn('card-alt-btn', !usingAlt && 'is-active')}
                        onClick={() => setSelectedAlternatives((prev) => ({ ...prev, [idx]: false }))}
                        disabled={busy}
                      >
                        {formatGroupLabel(group.original_missing_identifiers)}
                      </button>
                      <button
                        type="button"
                        className={cn('card-alt-btn', usingAlt && 'is-active')}
                        onClick={() => setSelectedAlternatives((prev) => ({ ...prev, [idx]: true }))}
                        disabled={busy}
                      >
                        {formatGroupLabel(group.alternative_missing_identifiers)}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {activeIdentifierTypes.map((idType) => (
              <div key={idType} className="card-field">
                <label className="card-label" htmlFor={`${fieldPrefix}-id-${idType}`}>
                  {formatIdentifierLabel(idType)}
                </label>
                <input
                  id={`${fieldPrefix}-id-${idType}`}
                  className="card-input"
                  type="text"
                  value={identifierValues[idType] ?? ''}
                  onChange={(e) =>
                    setIdentifierValues((prev) => ({ ...prev, [idType]: e.target.value }))
                  }
                  disabled={busy}
                  required
                />
              </div>
            ))}
          </>
        )}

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
            type="submit"
            variant="primary"
            size="sm"
            className="btn-solid"
            disabled={busy || loadingIdentifiers}
          >
            {busy ? (
              <>
                <Loader2 className="spin" size={14} /> SAVING…
              </>
            ) : (
              'CONTINUE'
            )}
          </Button>
        </div>
      </form>
    );
  }

  // --------------------------------------------------------------------------
  // Mode 3B: EU CARF Tax Attestation Stage
  // --------------------------------------------------------------------------
  if (isEu && euStage === 'attestation') {
    return (
      <div className="card-form">
        <div className="card-kyc-head">
          <ShieldCheck className="card-step-icon" size={16} />
          <div>
            <div className="card-kyc-title">Confirm tax residency</div>
            <div className="card-kyc-sub">Complete the short declaration below to continue.</div>
          </div>
        </div>

        {!attestationMounted && !error && (
          <div className="card-status-panel" role="status">
            <Loader2 className="spin" size={16} />
            <span>Loading tax declaration…</span>
          </div>
        )}

        <div key="attestation-embed-host" ref={attestationHostRef} className="card-embed-host" />

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        <div className="card-actions-footer">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
          {error && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="btn-solid"
              onClick={() => setAttestationRetryNonce((n) => n + 1)}
            >
              TRY AGAIN
            </Button>
          )}
        </div>
      </div>
    );
  }

  // --------------------------------------------------------------------------
  // Mode 3C: EU Profile Stage (includes `birth_country` & `birth_city` — R9-2)
  // --------------------------------------------------------------------------
  if (isEu) {
    const showState = identity.country === 'IE';
    return (
      <form className="card-form" onSubmit={handleEuProfileSubmit} noValidate>
        <div className="card-kyc-head">
          <ShieldCheck className="card-step-icon" size={16} />
          <div>
            <div className="card-kyc-title">Verify your identity</div>
            <div className="card-kyc-sub">One-time verification for EU card purchases.</div>
          </div>
        </div>

        {rejectionGuidance && (
          <div className="card-guidance" role="note">
            {rejectionGuidance}
          </div>
        )}

        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-first`}>
              FIRST NAME
            </label>
            <input
              id={`${fieldPrefix}-eu-first`}
              className="card-input"
              type="text"
              autoComplete="given-name"
              value={identity.givenName}
              onChange={(e) => setIdentity((prev) => ({ ...prev, givenName: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-last`}>
              LAST NAME
            </label>
            <input
              id={`${fieldPrefix}-eu-last`}
              className="card-input"
              type="text"
              autoComplete="family-name"
              value={identity.surname}
              onChange={(e) => setIdentity((prev) => ({ ...prev, surname: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
        </div>

        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-dob`}>
              DATE OF BIRTH
            </label>
            <input
              id={`${fieldPrefix}-eu-dob`}
              className="card-input"
              type="date"
              autoComplete="bday"
              value={identity.dob}
              onChange={(e) => setIdentity((prev) => ({ ...prev, dob: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-nat`}>
              NATIONALITY
            </label>
            <select
              id={`${fieldPrefix}-eu-nat`}
              className="card-input"
              value={identity.nationality}
              onChange={(e) => setIdentity((prev) => ({ ...prev, nationality: e.target.value }))}
              disabled={busy}
            >
              {COUNTRIES.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-birth-country`}>
              COUNTRY OF BIRTH
            </label>
            <select
              id={`${fieldPrefix}-eu-birth-country`}
              className="card-input"
              value={identity.birthCountry}
              onChange={(e) => setIdentity((prev) => ({ ...prev, birthCountry: e.target.value }))}
              disabled={busy}
            >
              {COUNTRIES.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-birth-city`}>
              CITY OF BIRTH
            </label>
            <input
              id={`${fieldPrefix}-eu-birth-city`}
              className="card-input"
              type="text"
              value={identity.birthCity}
              onChange={(e) => setIdentity((prev) => ({ ...prev, birthCity: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
        </div>

        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-country`}>
              COUNTRY OF RESIDENCE
            </label>
            <select
              id={`${fieldPrefix}-eu-country`}
              className="card-input"
              value={identity.country}
              onChange={(e) => setIdentity((prev) => ({ ...prev, country: e.target.value }))}
              disabled={busy}
            >
              {EU_COUNTRIES.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-line1`}>
              STREET ADDRESS
            </label>
            <input
              id={`${fieldPrefix}-eu-line1`}
              className="card-input"
              type="text"
              autoComplete="street-address"
              value={identity.line1}
              onChange={(e) => setIdentity((prev) => ({ ...prev, line1: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
        </div>

        <div className={cn('card-kyc-address-row', !showState && 'is-two')}>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-city`}>
              CITY
            </label>
            <input
              id={`${fieldPrefix}-eu-city`}
              className="card-input"
              type="text"
              autoComplete="address-level2"
              value={identity.city}
              onChange={(e) => setIdentity((prev) => ({ ...prev, city: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
          {showState && (
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-eu-state`}>
                COUNTY
              </label>
              <input
                id={`${fieldPrefix}-eu-state`}
                className="card-input"
                type="text"
                autoComplete="address-level1"
                value={identity.state}
                onChange={(e) => setIdentity((prev) => ({ ...prev, state: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
          )}
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-eu-postal`}>
              POSTAL CODE
            </label>
            <input
              id={`${fieldPrefix}-eu-postal`}
              className="card-input"
              type="text"
              autoComplete="postal-code"
              value={identity.postalCode}
              onChange={(e) => setIdentity((prev) => ({ ...prev, postalCode: e.target.value }))}
              disabled={busy}
              required
            />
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
          <Button type="submit" variant="primary" size="sm" className="btn-solid" disabled={busy}>
            {busy ? (
              <>
                <Loader2 className="spin" size={14} /> SAVING…
              </>
            ) : (
              'CONTINUE'
            )}
          </Button>
        </div>
      </form>
    );
  }

  // --------------------------------------------------------------------------
  // Mode 3D: US L0 / L1 Identity Verification
  // --------------------------------------------------------------------------
  return (
    <form className="card-form" onSubmit={handleUsKycSubmit} noValidate>
      <div className="card-kyc-head">
        <ShieldCheck className="card-step-icon" size={16} />
        <div>
          <div className="card-kyc-title">
            {tier === 'l1' ? 'Unlock higher limits' : 'Verify your identity'}
          </div>
          <div className="card-kyc-sub">
            {tier === 'l1'
              ? 'One-time check to raise your purchase limit.'
              : 'One-time verification for card checkout.'}
          </div>
        </div>
      </div>

      {rejectionGuidance && (
        <div className="card-guidance" role="note">
          {rejectionGuidance}
        </div>
      )}

      {!partialL1Only && (
        <>
          <div className="card-kyc-grid">
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-us-first`}>
                FIRST NAME
              </label>
              <input
                id={`${fieldPrefix}-us-first`}
                className="card-input"
                type="text"
                autoComplete="given-name"
                value={identity.givenName}
                onChange={(e) => setIdentity((prev) => ({ ...prev, givenName: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-us-last`}>
                LAST NAME
              </label>
              <input
                id={`${fieldPrefix}-us-last`}
                className="card-input"
                type="text"
                autoComplete="family-name"
                value={identity.surname}
                onChange={(e) => setIdentity((prev) => ({ ...prev, surname: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
          </div>

          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-us-line1`}>
              STREET ADDRESS
            </label>
            <input
              id={`${fieldPrefix}-us-line1`}
              className="card-input"
              type="text"
              autoComplete="street-address"
              value={identity.line1}
              onChange={(e) => setIdentity((prev) => ({ ...prev, line1: e.target.value }))}
              disabled={busy}
              required
            />
          </div>

          <div className="card-kyc-address-row">
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-us-city`}>
                CITY
              </label>
              <input
                id={`${fieldPrefix}-us-city`}
                className="card-input"
                type="text"
                autoComplete="address-level2"
                value={identity.city}
                onChange={(e) => setIdentity((prev) => ({ ...prev, city: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-us-state`}>
                STATE
              </label>
              <input
                id={`${fieldPrefix}-us-state`}
                className="card-input"
                type="text"
                autoComplete="address-level1"
                placeholder="CA"
                value={identity.state}
                onChange={(e) => setIdentity((prev) => ({ ...prev, state: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
            <div className="card-field">
              <label className="card-label" htmlFor={`${fieldPrefix}-us-postal`}>
                ZIP CODE
              </label>
              <input
                id={`${fieldPrefix}-us-postal`}
                className="card-input"
                type="text"
                autoComplete="postal-code"
                value={identity.postalCode}
                onChange={(e) => setIdentity((prev) => ({ ...prev, postalCode: e.target.value }))}
                disabled={busy}
                required
              />
            </div>
          </div>
        </>
      )}

      {tier === 'l1' && (
        <div className="card-kyc-grid">
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-us-dob`}>
              DATE OF BIRTH
            </label>
            <input
              id={`${fieldPrefix}-us-dob`}
              className="card-input"
              type="date"
              autoComplete="bday"
              value={identity.dob}
              onChange={(e) => setIdentity((prev) => ({ ...prev, dob: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
          <div className="card-field">
            <label className="card-label" htmlFor={`${fieldPrefix}-us-ssn`}>
              SSN (LAST 4 OR FULL)
            </label>
            <input
              id={`${fieldPrefix}-us-ssn`}
              className="card-input"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              placeholder="••••"
              value={identity.ssn}
              onChange={(e) => setIdentity((prev) => ({ ...prev, ssn: e.target.value }))}
              disabled={busy}
              required
            />
          </div>
        </div>
      )}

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
              <Loader2 className="spin" size={14} /> VERIFYING…
            </>
          ) : (
            'CONTINUE'
          )}
        </Button>
      </div>
    </form>
  );
};

export default Kyc;
