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