import { canonical } from '../address';
import type { Song, Voice } from '../schema';
import type { CreditBalance } from '../credits';
import type { Timed } from './quota';

export type FundingSource = 'promo' | 'credit' | 'session';

export interface CreditsSnapshot {
  balance: CreditBalance;
  updatedAt: number;
}

export interface PublicCreditsConfig {
  paypalClientId: string;
  environment: 'sandbox' | 'live';
  packs?: CreditBalance['packs'];
  promo?: CreditBalance['promo'];
}

const PAYPAL_CONFIG_KEY = 'paypal-config';

export function readCachedCredits(address?: string | null): CreditsSnapshot | null {
  if (typeof window === 'undefined' || !address) return null;
  try {
    const raw = localStorage.getItem(`credits:${canonical(address)}`);
    if (!raw) return null;
    return JSON.parse(raw) as CreditsSnapshot;
  } catch {
    return null;
  }
}

export function writeCachedCredits(address: string, balance: CreditBalance): void {
  if (typeof window === 'undefined' || !address) return;
  try {
    localStorage.setItem(
      `credits:${canonical(address)}`,
      JSON.stringify({ balance, updatedAt: Date.now() } satisfies CreditsSnapshot),
    );
    if (balance.paypalClientId || balance.packs?.length || balance.promo) {
      writeCachedPayPalClientId(balance.paypalClientId, balance.environment, balance.packs, balance.promo);
    }
  } catch { }
}

export function readPreferredFundingSource(owner?: string | null): FundingSource | null {
  if (typeof window === 'undefined' || !owner) return null;
  try {
    const val = localStorage.getItem(`funding-source:${canonical(owner)}`);
    return val === 'promo' || val === 'credit' || val === 'session' ? val : null;
  } catch {
    return null;
  }
}

export function writePreferredFundingSource(owner: string | null | undefined, source: FundingSource): void {
  if (typeof window === 'undefined' || !owner) return;
  try {
    localStorage.setItem(`funding-source:${canonical(owner)}`, source);
  } catch { }
}

export function readCachedPayPalClientId(): PublicCreditsConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(PAYPAL_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        paypalClientId: typeof parsed.paypalClientId === 'string' ? parsed.paypalClientId : '',
        environment: parsed.environment === 'live' ? 'live' : 'sandbox',
        ...(Array.isArray(parsed.packs) && parsed.packs.length > 0 ? { packs: parsed.packs } : {}),
        ...(parsed.promo && typeof parsed.promo === 'object' ? { promo: parsed.promo } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeCachedPayPalClientId(
  paypalClientId: string,
  environment: 'sandbox' | 'live' = 'sandbox',
  packs?: CreditBalance['packs'],
  promo?: CreditBalance['promo'],
): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = readCachedPayPalClientId();
    const publicPromo: CreditBalance['promo'] | undefined = promo
      ? {
          eligible: promo.remaining > 0,
          claimed: false,
          remaining: promo.remaining,
          maxClaims: promo.maxClaims,
          amountAtomics: promo.amountAtomics,
          availableAtomics: '0',
          reservedAtomics: '0',
          spentAtomics: '0',
          ...(promo.remaining <= 0 ? { reason: 'exhausted' as const } : {}),
        }
      : existing?.promo;
    localStorage.setItem(
      PAYPAL_CONFIG_KEY,
      JSON.stringify({
        paypalClientId: paypalClientId || existing?.paypalClientId || '',
        environment: environment || existing?.environment || 'sandbox',
        ...(packs?.length ? { packs } : existing?.packs ? { packs: existing.packs } : {}),
        ...(publicPromo ? { promo: publicPromo } : {}),
      }),
    );
  } catch { }
}

export type SocialPlatform =
  | 'x'
  | 'instagram'
  | 'tiktok'
  | 'farcaster'
  | 'spotify'
  | 'soundcloud'
  | 'youtube'
  | 'discord'
  | 'telegram'
  | 'twitch'
  | 'github'
  | 'google'
  | 'website';

export interface SocialLinkRecord {
  platform: SocialPlatform;
  handle: string;
  url: string;
  verified?: boolean;
  providerId?: string;
}

export interface CachedProfile {
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  banner?: string | null;
  socials?: SocialLinkRecord[];
  evmAddress?: string | null;
  svmAddress?: string | null;
  updatedAt: number;
}

export function readCachedProfile(address?: string | null): CachedProfile | null {
  if (typeof window === 'undefined' || !address) return null;
  try {
    const raw = localStorage.getItem(`profile:${canonical(address)}`);
    if (!raw) return null;
    return JSON.parse(raw) as CachedProfile;
  } catch {
    return null;
  }
}

export function writeCachedProfile(
  address: string,
  profile: {
    nickname?: string | null;
    avatar?: string | null;
    bio?: string | null;
    banner?: string | null;
    socials?: SocialLinkRecord[];
    evmAddress?: string | null;
    svmAddress?: string | null;
  },
): void {
  if (typeof window === 'undefined' || !address) return;
  try {
    const keyAddr = canonical(address);
    const existing = readCachedProfile(address);
    localStorage.setItem(
      `profile:${keyAddr}`,
      JSON.stringify({
        nickname: profile.nickname !== undefined ? profile.nickname : (existing?.nickname ?? null),
        avatar: profile.avatar !== undefined ? profile.avatar : (existing?.avatar ?? null),
        bio: profile.bio !== undefined ? profile.bio : (existing?.bio ?? null),
        banner: profile.banner !== undefined ? profile.banner : (existing?.banner ?? null),
        socials: profile.socials !== undefined ? profile.socials : (existing?.socials ?? []),
        ...(profile.evmAddress !== undefined
          ? { evmAddress: profile.evmAddress }
          : existing?.evmAddress
            ? { evmAddress: existing.evmAddress }
            : {}),
        ...(profile.svmAddress !== undefined
          ? { svmAddress: profile.svmAddress }
          : existing?.svmAddress
            ? { svmAddress: existing.svmAddress }
            : {}),
        updatedAt: Date.now(),
      }),
    );
  } catch { }
}

export function readCachedGuidesWithTimestamp(address?: string | null): Timed<string[]> | null {
  if (typeof window === 'undefined' || !address) return null;
  try {
    const keyAddr = canonical(address);
    const raw = localStorage.getItem(`guides:${keyAddr}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === 'string')) return null;
    const tsRaw = localStorage.getItem(`guides_ts:${keyAddr}`);
    const updatedAt = tsRaw ? Number(tsRaw) || 0 : 0;
    return { data: parsed, updatedAt };
  } catch {
    return null;
  }
}

export function readCachedGuides(address?: string | null): string[] | null {
  return readCachedGuidesWithTimestamp(address)?.data ?? null;
}

export function writeCachedGuides(address: string, guides: string[]): void {
  if (typeof window === 'undefined' || !address) return;
  try {
    const keyAddr = canonical(address);
    const unique = Array.from(
      new Set(guides.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)),
    );
    localStorage.setItem(`guides:${keyAddr}`, JSON.stringify(unique));
    localStorage.setItem(`guides_ts:${keyAddr}`, String(Date.now()));
  } catch { }
}

export function readSongsWithTimestamp(address = 'public'): Timed<Song[]> | null {
  try {
    const canon = address === 'public' ? 'public' : (canonical(address) || address);
    const raw =
      localStorage.getItem(`songs:${canon}`) ??
      (canon !== address ? localStorage.getItem(`songs:${address}`) : null);
    if (!raw) return null;
    const songs = JSON.parse(raw);
    if (!Array.isArray(songs) || !songs.every((song) => typeof song.id === 'string')) return null;
    const tsRaw = localStorage.getItem(`songs_ts:${canon}`);
    const updatedAt = tsRaw ? Number(tsRaw) || 0 : 0;
    return { data: songs, updatedAt };
  } catch {
    return null;
  }
}

export function readSongs(address = 'public'): Song[] | null {
  return readSongsWithTimestamp(address)?.data ?? null;
}

export function writeSongs(songs: Song[], address = 'public'): void {
  try {
    const canon = address === 'public' ? 'public' : (canonical(address) || address);
    localStorage.setItem(`songs:${canon}`, JSON.stringify(songs));
    localStorage.setItem(`songs_ts:${canon}`, String(Date.now()));
    if (canon !== address) {
      localStorage.removeItem(`songs:${address}`);
    }
  } catch { /* Storage may be unavailable or full. */ }
}

function voiceOwner(address: string): string {
  return canonical(address);
}

export function isVoice(value: unknown, address?: string): value is Voice {
  if (!value || typeof value !== 'object') return false;
  const voice = value as Record<string, unknown>;
  if (
    typeof voice.id !== 'string' ||
    !voice.id ||
    typeof voice.name !== 'string' ||
    typeof voice.creator !== 'string' ||
    !voice.creator ||
    (address !== undefined && voiceOwner(voice.creator) !== voiceOwner(address)) ||
    typeof voice.created_at !== 'string' ||
    !['saved', 'extracting', 'queued', 'training', 'ready', 'error'].includes(String(voice.status)) ||
    (voice.origin != null && !['song', 'self', 'other'].includes(String(voice.origin))) ||
    (voice.sample_url != null && typeof voice.sample_url !== 'string') ||
    (voice.clean_sample_url != null && typeof voice.clean_sample_url !== 'string') ||
    typeof voice.instant_ready !== 'boolean' ||
    typeof voice.trained_ready !== 'boolean' ||
    (voice.error != null && typeof voice.error !== 'string') ||
    !voice.availability ||
    typeof voice.availability !== 'object'
  ) {
    return false;
  }
  const availability = voice.availability as Record<string, unknown>;
  const entry = availability.hsvc;
  if (!entry || typeof entry !== 'object') return false;
  const output = entry as Record<string, unknown>;
  if (
    output.model !== 'hsvc-48k' ||
    !['unavailable', 'queued', 'training', 'ready', 'error'].includes(String(output.status)) ||
    (output.stage != null && typeof output.stage !== 'string') ||
    (output.error != null && typeof output.error !== 'string') ||
    ['step', 'total_steps', 'progress_epoch', 'total_epochs', 'progress', 'median_f0_hz'].some(
      (key) => output[key] != null && (typeof output[key] !== 'number' || !Number.isFinite(output[key])),
    )
  ) {
    return false;
  }
  if (output.adapter == null) return true;
  if (typeof output.adapter !== 'object') return false;
  const adapter = output.adapter as Record<string, unknown>;
  return (
    typeof adapter.id === 'string' &&
    adapter.model === 'hsvc-48k' &&
    ['queued', 'training', 'ready', 'error'].includes(String(adapter.status))
  );
}

export function readVoicesWithTimestamp(address: string): Timed<Voice[]> | null {
  if (typeof window === 'undefined' || !address) return null;
  try {
    const owner = voiceOwner(address);
    const raw = localStorage.getItem(`voices:${owner}`);
    if (!raw) return null;
    const voices: unknown = JSON.parse(raw);
    if (!Array.isArray(voices) || !voices.every((voice) => isVoice(voice, address))) return null;
    const tsRaw = localStorage.getItem(`voices_ts:${owner}`);
    const updatedAt = tsRaw ? Number(tsRaw) || 0 : 0;
    return { data: voices, updatedAt };
  } catch {
    return null;
  }
}

export function readVoices(address: string): Voice[] | null {
  return readVoicesWithTimestamp(address)?.data ?? null;
}

export function writeVoices(voices: Voice[], address: string): void {
  if (typeof window === 'undefined' || !address || !voices.every((voice) => isVoice(voice, address))) return;
  try {
    const owner = voiceOwner(address);
    localStorage.setItem(`voices:${owner}`, JSON.stringify(voices));
    localStorage.setItem(`voices_ts:${owner}`, String(Date.now()));
  } catch { /* Storage may be unavailable or full. */ }
}
