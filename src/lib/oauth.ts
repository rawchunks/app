import { API_URL } from './api/client';

export type RawchunksOAuthProvider = 'google' | 'github' | 'discord' | 'x' | 'telegram';

export interface VerifiedOAuthProfile {
  platform: RawchunksOAuthProvider;
  providerId: string;
  providerUserId: string;
  handle: string;
  url: string;
  email?: string | null;
  name?: string | null;
  avatar?: string | null;
  authIdentifier?: string | null;
}

const STORAGE_KEY = 'oauth-profiles';
const THIRDWEB_LOGIN_REGEX =
  /^https:\/\/embedded-wallet\.thirdweb\.com\/api\/[^/]+\/login\/(google|github|discord|x|telegram)(?:\?|$)/i;

const memoryProfiles = new Map<string, VerifiedOAuthProfile>();
let bridgeInstalled = false;

function loadProfilesFromStorage(): Record<string, VerifiedOAuthProfile> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveProfilesToStorage(map: Record<string, VerifiedOAuthProfile>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function storeVerifiedOAuthProfile(profile: VerifiedOAuthProfile): void {
  if (!profile || !profile.platform) return;
  const key = profile.platform.toLowerCase();
  memoryProfiles.set(key, profile);
  const current = loadProfilesFromStorage();
  current[key] = profile;
  saveProfilesToStorage(current);
}

export function getStoredOAuthProfile(platform: string): VerifiedOAuthProfile | null {
  const key = platform.toLowerCase();
  const mem = memoryProfiles.get(key);
  if (mem) return mem;
  const current = loadProfilesFromStorage();
  return current[key] || null;
}

const PREFERRED_PROVIDERS: readonly RawchunksOAuthProvider[] = [
  'google',
  'github',
  'discord',
  'x',
  'telegram',
];

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || trimmed.includes(' ')) return null;
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@')) return null;
  const domain = trimmed.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  if (dot <= 0 || dot >= domain.length - 1) return null;
  return trimmed;
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || trimmed.includes('@')) return null;
  return trimmed;
}

function getOrderedStoredProfiles(): VerifiedOAuthProfile[] {
  const stored = loadProfilesFromStorage();
  const seen = new Set<string>();
  const orderedKeys: string[] = [];

  for (const provider of PREFERRED_PROVIDERS) {
    orderedKeys.push(provider);
    seen.add(provider);
  }
  for (const key of memoryProfiles.keys()) {
    if (!seen.has(key)) {
      orderedKeys.push(key);
      seen.add(key);
    }
  }
  for (const key of Object.keys(stored)) {
    const lower = key.toLowerCase();
    if (!seen.has(lower)) {
      orderedKeys.push(key);
      seen.add(lower);
    }
  }

  const profiles: VerifiedOAuthProfile[] = [];
  for (const key of orderedKeys) {
    const profile = stored[key] ?? memoryProfiles.get(key.toLowerCase()) ?? null;
    if (profile) profiles.push(profile);
  }
  return profiles;
}

export function getStoredOAuthEmail(): string | null {
  for (const profile of getOrderedStoredProfiles()) {
    const email = normalizeEmail(profile.email) ?? normalizeEmail(profile.authIdentifier);
    if (email) return email;
  }
  return null;
}

export function getStoredOAuthName(): string | null {
  for (const profile of getOrderedStoredProfiles()) {
    const name = normalizeName(profile.name);
    if (name) return name;
  }
  return null;
}

export function clearStoredOAuthProfile(platform: string): void {
  const key = platform.toLowerCase();
  memoryProfiles.delete(key);
  const current = loadProfilesFromStorage();
  if (key in current) {
    delete current[key];
    saveProfilesToStorage(current);
  }
}

export function rewriteThirdwebOAuthUrl(rawUrl?: string | URL): string | URL | undefined {
  if (!rawUrl) return rawUrl;
  const str = typeof rawUrl === 'string' ? rawUrl : rawUrl.toString();
  const match = str.match(THIRDWEB_LOGIN_REGEX);
  if (!match) return rawUrl;

  const provider = match[1].toLowerCase();
  try {
    const parsed = new URL(str);
    const clientId = parsed.searchParams.get('clientId') || '';
    const target = new URL(`${API_URL}/api/oauth/${provider}/start`);
    if (clientId) {
      target.searchParams.set('clientId', clientId);
    }
    if (typeof window !== 'undefined' && window.location?.origin) {
      target.searchParams.set('origin', window.location.origin);
    }
    return target.toString();
  } catch {
    return rawUrl;
  }
}

export function rawchunksOAuthBridge(): void {
  if (bridgeInstalled || typeof window === 'undefined') return;
  bridgeInstalled = true;

  const originalOpen = window.open.bind(window);
  window.open = function (
    url?: string | URL,
    target?: string,
    features?: string
  ): WindowProxy | null {
    const rewritten = rewriteThirdwebOAuthUrl(url);
    return originalOpen(rewritten, target, features);
  };

  let expectedApiOrigin: string | null = null;
  try {
    expectedApiOrigin = new URL(API_URL).origin;
  } catch {
    expectedApiOrigin = null;
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (!expectedApiOrigin || event.origin !== expectedApiOrigin) {
      return;
    }
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'rawchunks-oauth') {
      return;
    }

    if (data.socialProfile) {
      storeVerifiedOAuthProfile(data.socialProfile as VerifiedOAuthProfile);
    }

    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://embedded-wallet.thirdweb.com',
        data: {
          eventType: data.eventType,
          authResult: data.authResult,
          errorString: data.errorString,
        },
      })
    );
  });
}
