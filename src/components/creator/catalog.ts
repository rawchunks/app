import type { SocialPlatform } from '@/hooks/use-profile';
import { address as formatAddress } from '@/lib/format';

export type ThirdwebStrategy =
  | 'x'
  | 'tiktok'
  | 'farcaster'
  | 'discord'
  | 'telegram'
  | 'twitch'
  | 'github'
  | 'google';

export interface PlatformMeta {
  platform: SocialPlatform;
  label: string;
  shortLabel: string;
  placeholder: string;
  baseUrl: string;
  thirdwebStrategy?: ThirdwebStrategy;
}

export const PLATFORMS: readonly PlatformMeta[] = [
  {
    platform: 'x',
    label: 'X (Twitter)',
    shortLabel: 'X',
    placeholder: '@handle or https://x.com/...',
    baseUrl: 'https://x.com/',
    thirdwebStrategy: 'x',
  },
  {
    platform: 'instagram',
    label: 'Instagram',
    shortLabel: 'Instagram',
    placeholder: '@handle or https://instagram.com/...',
    baseUrl: 'https://instagram.com/',
  },
  {
    platform: 'tiktok',
    label: 'TikTok',
    shortLabel: 'TikTok',
    placeholder: '@handle or https://tiktok.com/@...',
    baseUrl: 'https://tiktok.com/@',
    thirdwebStrategy: 'tiktok',
  },
  {
    platform: 'farcaster',
    label: 'Farcaster',
    shortLabel: 'Farcaster',
    placeholder: '@handle or https://warpcast.com/...',
    baseUrl: 'https://warpcast.com/',
    thirdwebStrategy: 'farcaster',
  },
  {
    platform: 'spotify',
    label: 'Spotify',
    shortLabel: 'Spotify',
    placeholder: 'https://open.spotify.com/artist/... or artist name',
    baseUrl: 'https://open.spotify.com/search/',
  },
  {
    platform: 'soundcloud',
    label: 'SoundCloud',
    shortLabel: 'SoundCloud',
    placeholder: '@handle or https://soundcloud.com/...',
    baseUrl: 'https://soundcloud.com/',
  },
  {
    platform: 'youtube',
    label: 'YouTube',
    shortLabel: 'YouTube',
    placeholder: '@channel or https://youtube.com/@...',
    baseUrl: 'https://youtube.com/@',
  },
  {
    platform: 'discord',
    label: 'Discord',
    shortLabel: 'Discord',
    placeholder: 'Invite URL or username...',
    baseUrl: 'https://discord.com/users/',
    thirdwebStrategy: 'discord',
  },
  {
    platform: 'telegram',
    label: 'Telegram',
    shortLabel: 'Telegram',
    placeholder: '@username or https://t.me/...',
    baseUrl: 'https://t.me/',
    thirdwebStrategy: 'telegram',
  },
  {
    platform: 'twitch',
    label: 'Twitch',
    shortLabel: 'Twitch',
    placeholder: '@channel or https://twitch.tv/...',
    baseUrl: 'https://twitch.tv/',
    thirdwebStrategy: 'twitch',
  },
  {
    platform: 'github',
    label: 'GitHub',
    shortLabel: 'GitHub',
    placeholder: '@username or https://github.com/...',
    baseUrl: 'https://github.com/',
    thirdwebStrategy: 'github',
  },
  {
    platform: 'google',
    label: 'Email / Google',
    shortLabel: 'Email',
    placeholder: 'you@domain.com or https://...',
    baseUrl: 'mailto:',
    thirdwebStrategy: 'google',
  },
];

export const LOGIN_PLATFORMS = PLATFORMS.filter(
  (meta): meta is PlatformMeta & { thirdwebStrategy: ThirdwebStrategy } =>
    Boolean(meta.thirdwebStrategy),
);

export function findPlatform(platform: string): PlatformMeta | undefined {
  return PLATFORMS.find((m) => m.platform === platform);
}

/**
 * Strips raw EVM (`0x...`) or Solana base58 addresses and truncated `0x1234...5678` strings
 * so wallet addresses are never mistaken for custom creator nicknames.
 */
export function sanitizeCreatorNickname(
  nickname?: string | null,
  address?: string | null,
): string | null {
  const n = (nickname || '').trim();
  if (!n) return null;
  if (address && n.toLowerCase() === address.trim().toLowerCase()) return null;
  if (/^0x[a-fA-F0-9]{14,}$/.test(n)) return null;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(n)) return null;
  if (/^(0x[a-fA-F0-9]{4,8}|[1-9A-HJ-NP-Za-km-z]{4,8})(…|\.\.\.)[a-fA-F0-9A-HJ-NP-Za-km-z]{4,8}$/.test(n)) {
    return null;
  }
  return n;
}

export function formatCreatorShortAddress(addr?: string | null): string | null {
  const formatted = formatAddress(addr);
  return formatted || null;
}

export function buildSocialUrl(
  platform: SocialPlatform,
  rawInput: string,
): { handle: string; url: string } | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  const meta = findPlatform(platform);

  if (/^mailto:/i.test(trimmed)) {
    const email = trimmed.slice('mailto:'.length).trim();
    if (!email || !email.includes('@')) return null;
    return { handle: email, url: `mailto:${email}` };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathParts = parsed.pathname.split('/').filter(Boolean);
      const lastSegment = pathParts[pathParts.length - 1] || parsed.hostname;
      const handle = lastSegment.startsWith('@') ? lastSegment : `@${lastSegment}`;
      return { handle, url: parsed.toString() };
    } catch {
      return null;
    }
  }

  if (meta?.baseUrl === 'mailto:' || (platform === 'google' && trimmed.includes('@'))) {
    const cleanEmail = trimmed.replace(/^mailto:/i, '').trim();
    if (!cleanEmail || !cleanEmail.includes('@')) return null;
    return {
      handle: cleanEmail,
      url: `mailto:${cleanEmail}`,
    };
  }

  const cleanHandle = trimmed.replace(/^@+/, '').replace(/\/+$/, '');
  if (!cleanHandle) return null;
  const baseUrl = meta?.baseUrl || 'https://';
  return {
    handle: `@${cleanHandle}`,
    url: `${baseUrl}${encodeURIComponent(cleanHandle)}`,
  };
}

export function isAlreadyLinkedCollisionError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown; statusCode?: unknown }).status
      ?? (err as { statusCode?: unknown }).statusCode;
    if (status === 409) return true;
  }
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('already linked') ||
    msg.includes('already associated') ||
    msg.includes('another account') ||
    msg.includes('another user') ||
    msg.includes('different creator') ||
    msg.includes('already exists') ||
    msg.includes('account already') ||
    msg.includes('409')
  );
}
