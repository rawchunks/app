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
