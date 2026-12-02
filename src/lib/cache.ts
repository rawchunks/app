import type { Account, Wallet } from 'thirdweb/wallets';
import type { Song, Stem, Voice } from './schema';
import type { Take, Commit, DAWState } from './daw/store';
import type { CreditBalance } from './credits';

export type SmartAccountAdminWallet = Pick<Wallet, "getAccount">;

export function getSmartAccountAdminWallet(
    activeWallet?: Wallet | null,
    activeAccount?: Account | null,
    adminWallet?: Wallet | null,
): SmartAccountAdminWallet | undefined {
    const directAdmin = activeWallet?.getAdminAccount?.();
    if (
        directAdmin &&
        (!activeAccount || directAdmin.address.toLowerCase() !== activeAccount.address.toLowerCase())
    ) {
        return {
            getAccount: () => activeWallet?.getAdminAccount?.(),
        };
    }
    const fallbackAdmin =
        adminWallet && adminWallet !== activeWallet ? adminWallet.getAccount?.() : undefined;
    if (
        fallbackAdmin &&
        (!activeAccount || fallbackAdmin.address.toLowerCase() !== activeAccount.address.toLowerCase())
    ) {
        return adminWallet ?? undefined;
    }
    return undefined;
}

// Cached addresses support display and project reads. Signing requires the live account.

export const EVICTABLE_PREFIXES = [
    "video-bundle:",
    "market:",
    "waveform:",
    "project:",
    "wip:",
    "songs:",
    "lic:",
];

function evictPrefixFromStorage(storage: Storage, prefix: string, excludeKey?: string): number {
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k !== excludeKey && k.startsWith(prefix)) toRemove.push(k);
    }
    for (const k of toRemove) storage.removeItem(k);
    return toRemove.length;
}

export function evictNonEssentialLocalStorage(storage: Storage): void {
    try {
        for (const prefix of EVICTABLE_PREFIXES) {
            if (evictPrefixFromStorage(storage, prefix) > 0) return;
        }
    } catch { /* Ignore storage enumeration errors */ }
}

export function setStorageItemWithEviction(storage: Storage, key: string, value: string): void {
    try {
        storage.setItem(key, value);
        return;
    } catch (initialError) {
        let lastError: unknown = initialError;
        for (const prefix of EVICTABLE_PREFIXES) {
            let removed = 0;
            try {
                removed = evictPrefixFromStorage(storage, prefix, key);
            } catch {
                continue;
            }
            if (removed === 0) continue;
            try {
                storage.setItem(key, value);
                return;
            } catch (retryError) {
                lastError = retryError;
            }
        }
        throw lastError;
    }
}

export function canonicalAddress(address?: string | null): string {
    if (!address) return '';
    const trimmed = address.trim();
    if (!trimmed) return '';
    return /^0x[0-9a-f]{40}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export interface TimedCacheEntry<T> {
    data: T;
    updatedAt: number;
}

export function readTimedCache<T>(key: string): TimedCacheEntry<T> | null {
    if (typeof window === "undefined" || !key) return null;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as TimedCacheEntry<T> | null;
        if (!parsed || typeof parsed !== "object" || typeof parsed.updatedAt !== "number" || !("data" in parsed)) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function writeTimedCache<T>(key: string, data: T): void {
    if (typeof window === "undefined" || !key) return;
    try {
        localStorage.setItem(key, JSON.stringify({ data, updatedAt: Date.now() } satisfies TimedCacheEntry<T>));
    } catch { }
}

const LAST_ACCOUNT_KEY = "last_account";
const PAYPAL_CONFIG_KEY = "paypal-config";
const IDENTITY_COOKIE = "rc_identity";
const IDENTITY_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

function isRawchunksProdHost(): boolean {
    if (typeof window === "undefined") return false;
    const host = window.location.hostname.toLowerCase();
    return host === "rawchunks.space" || host.endsWith(".rawchunks.space");
}

export function writeIdentityCookie(identity: {
    address: string;
    evmAddress?: string | null;
    svmAddress?: string | null;
    nickname?: string | null;
    avatar?: string | null;
    isAdmin?: boolean;
    isWriter?: boolean;
}): void {
    if (typeof document === "undefined" || !identity.address) return;
    try {
        const value = encodeURIComponent(JSON.stringify({
            address: identity.address,
            evmAddress: identity.evmAddress ?? (identity.address.startsWith("0x") ? identity.address.toLowerCase() : null),
            svmAddress: identity.svmAddress ?? (!identity.address.startsWith("0x") ? identity.address : null),
            nickname: identity.nickname ?? null,
            avatar: identity.avatar ?? null,
            isAdmin: Boolean(identity.isAdmin),
            isWriter: Boolean(identity.isWriter),
        }));
        const domain = isRawchunksProdHost() ? "; Secure; Domain=.rawchunks.space" : "";
        document.cookie = `${IDENTITY_COOKIE}=${value}; Path=/; Max-Age=${IDENTITY_COOKIE_MAX_AGE}; SameSite=Lax${domain}`;
    } catch { }
}

export function clearIdentityCookie(): void {
    if (typeof document === "undefined") return;
    try {
        const domain = isRawchunksProdHost() ? "; Secure; Domain=.rawchunks.space" : "";
        document.cookie = `${IDENTITY_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${domain}`;
    } catch { }
}

export type FundingSource = 'usdc' | 'promo';

export interface CachedCreditsSnapshot {
    balance: CreditBalance;
    updatedAt: number;
}

export function readCachedCredits(address?: string | null): CachedCreditsSnapshot | null {
    if (typeof window === "undefined" || !address) return null;
    try {
        const raw = localStorage.getItem(`credits:${address.toLowerCase()}`);
        if (!raw) return null;
        return JSON.parse(raw) as CachedCreditsSnapshot;
    } catch {
        return null;
    }
}

export function writeCachedCredits(address: string, balance: CreditBalance): void {
    if (typeof window === "undefined" || !address) return;
    try {
        localStorage.setItem(`credits:${address.toLowerCase()}`, JSON.stringify({
            balance,
            updatedAt: Date.now(),
        } satisfies CachedCreditsSnapshot));
        if (balance.paypalClientId || balance.packs?.length || balance.promo) {
            writeCachedPayPalClientId(balance.paypalClientId, balance.environment, balance.packs, balance.promo);
        }
    } catch { }
}

export function readPreferredFundingSource(owner?: string | null): FundingSource | null {
    if (typeof window === "undefined" || !owner) return null;
    try {
        const val = localStorage.getItem(`funding-source:${owner.toLowerCase()}`);
        return val === 'usdc' || val === 'promo' ? val : null;
    } catch {
        return null;
    }
}

export function writePreferredFundingSource(owner: string | null | undefined, source: FundingSource): void {
    if (typeof window === "undefined" || !owner) return;
    try {
        localStorage.setItem(`funding-source:${owner.toLowerCase()}`, source);
    } catch { }
}

export function readCachedWalletAuthToken(owner?: string | null): string | null {
    if (typeof window === "undefined" || !owner) return null;
    try {
        const direct = localStorage.getItem(`wallet-token:${owner.toLowerCase()}`);
        if (direct && direct.trim()) return direct.trim();
        const cached = readCachedAccount();
        const matchesSmartAccount = Boolean(
            cached?.adminAddress && (
                (cached.address && cached.address.toLowerCase() === owner.toLowerCase()) ||
                (cached.svmAddress && cached.svmAddress.toLowerCase() === owner.toLowerCase())
            )
        );
        if (!matchesSmartAccount) return null;
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith("walletToken-")) {
                const val = localStorage.getItem(k);
                if (val && val.trim()) return val.trim();
            }
        }
        return null;
    } catch {
        return null;
    }
}

export function writeCachedWalletAuthToken(owner: string | null | undefined, token: string | null | undefined): void {
    if (typeof window === "undefined" || !owner || !token || !token.trim()) return;
    try {
        localStorage.setItem(`wallet-token:${owner.toLowerCase()}`, token.trim());
    } catch { }
}

export interface CachedPublicCreditsConfig {
    paypalClientId: string;
    environment: 'sandbox' | 'live';
    packs?: CreditBalance['packs'];
    promo?: CreditBalance['promo'];
}

export function readCachedPayPalClientId(): CachedPublicCreditsConfig | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = localStorage.getItem(PAYPAL_CONFIG_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
            return {
                paypalClientId: typeof parsed.paypalClientId === "string" ? parsed.paypalClientId : "",
                environment: parsed.environment === "live" ? "live" : "sandbox",
                ...(Array.isArray(parsed.packs) && parsed.packs.length > 0 ? { packs: parsed.packs } : {}),
                ...(parsed.promo && typeof parsed.promo === "object" ? { promo: parsed.promo } : {}),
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
    if (typeof window === "undefined") return;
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
        localStorage.setItem(PAYPAL_CONFIG_KEY, JSON.stringify({
            paypalClientId: paypalClientId || existing?.paypalClientId || '',
            environment: environment || existing?.environment || 'sandbox',
            ...(packs?.length ? { packs } : existing?.packs ? { packs: existing.packs } : {}),
            ...(publicPromo ? { promo: publicPromo } : {}),
        }));
    } catch { }
}

const userCachePurgeListeners = new Set<() => void>();

export function onUserCachePurge(listener: () => void): () => void {
    userCachePurgeListeners.add(listener);
    return () => {
        userCachePurgeListeners.delete(listener);
    };
}

export function purgeUserCaches(): void {
    for (const listener of userCachePurgeListeners) {
        try {
            listener();
        } catch { }
    }
    if (typeof window === "undefined") return;
    try {
        localStorage.removeItem(LAST_ACCOUNT_KEY);
        const keysToRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k) continue;
            if (
                (k.startsWith("songs:") && k !== "songs:public") ||
                (k.startsWith("songs_ts:") && k !== "songs_ts:public") ||
                k.startsWith("project:") ||
                k.startsWith("video-bundle:") ||
                k.startsWith("voices:") ||
                k.startsWith("voices_ts:") ||
                k.startsWith("albums:creator:") ||
                k.startsWith("playlists:creator:") ||
                k.startsWith("earnings:") ||
                k.startsWith("lic:") ||
                k.startsWith("credits:") ||
                k.startsWith("funding-source:") ||
                k.startsWith("wallet-token:") ||
                k.startsWith("session:") ||
                k.startsWith("compose-session:") ||
                k.startsWith("credit-purchase:") ||
                k === "session" ||
                k === "playback"
            ) {
                keysToRemove.push(k);
            }
        }
        for (const k of keysToRemove) {
            localStorage.removeItem(k);
        }
        clearIdentityCookie();
    } catch { }
}

export interface CachedAccount {
    /** EVM smart account address (useActiveAccount().address). */
    address: string;
    /** Underlying admin signer address (useAdminWallet().getAccount().address). */
    adminAddress?: string;
    /** Solana Swig wallet PDA, if it had resolved in a previous session. */
    svmAddress?: string;
    /** Payment network selected when the cache was written. */
    network: string;
    updatedAt: number;
    nickname?: string | null;
    avatar?: string | null;
    bio?: string | null;
    isAdmin?: boolean;
    isWriter?: boolean;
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
    if (typeof window === "undefined" || !address) return null;
    try {
        const raw = localStorage.getItem(`profile:${canonicalAddress(address).toLowerCase()}`);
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
    if (typeof window === "undefined" || !address) return;
    try {
        const keyAddr = canonicalAddress(address).toLowerCase();
        const existing = readCachedProfile(address);
        localStorage.setItem(`profile:${keyAddr}`, JSON.stringify({
            nickname: profile.nickname !== undefined ? profile.nickname : (existing?.nickname ?? null),
            avatar: profile.avatar !== undefined ? profile.avatar : (existing?.avatar ?? null),
            bio: profile.bio !== undefined ? profile.bio : (existing?.bio ?? null),
            banner: profile.banner !== undefined ? profile.banner : (existing?.banner ?? null),
            socials: profile.socials !== undefined ? profile.socials : (existing?.socials ?? []),
            ...(profile.evmAddress !== undefined ? { evmAddress: profile.evmAddress } : existing?.evmAddress ? { evmAddress: existing.evmAddress } : {}),
            ...(profile.svmAddress !== undefined ? { svmAddress: profile.svmAddress } : existing?.svmAddress ? { svmAddress: existing.svmAddress } : {}),
            updatedAt: Date.now(),
        }));
    } catch { }
}

export function readCachedGuidesWithTimestamp(address?: string | null): TimedCacheEntry<string[]> | null {
    if (typeof window === "undefined" || !address) return null;
    try {
        const keyAddr = canonicalAddress(address).toLowerCase();
        const raw = localStorage.getItem(`guides:${keyAddr}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === "string")) return null;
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
    if (typeof window === "undefined" || !address) return;
    try {
        const keyAddr = canonicalAddress(address).toLowerCase();
        const unique = Array.from(new Set(guides.filter((id): id is string => typeof id === "string" && id.trim().length > 0)));
        localStorage.setItem(`guides:${keyAddr}`, JSON.stringify(unique));
        localStorage.setItem(`guides_ts:${keyAddr}`, String(Date.now()));
    } catch { }
}

export function cachedAddress(account: CachedAccount | null, _network: string, isEvm: boolean, status: string): string | null {
    if (!account || (status !== 'unknown' && status !== 'connecting')) return null;
    return isEvm ? (account.address || account.svmAddress || null) : (account.svmAddress || account.address || null);
}

export interface Project {
    song: Song;
    stems: Stem[];
    takes: Take[];
    commits: Commit[];
    session?: Pick<DAWState, 'tracks' | 'originals' | 'operations' | 'bpm'>;
}

export function readProject(songId: string, address: string): Project | null {
    try {
        const canon = canonicalAddress(address) || address;
        const raw =
            localStorage.getItem(`project:${canon}:${songId}`) ??
            (canon !== address ? localStorage.getItem(`project:${address}:${songId}`) : null);
        if (!raw) return null;
        const project = JSON.parse(raw) as Project;
        if (!(project.song?.id === songId && Array.isArray(project.stems) && Array.isArray(project.takes) && Array.isArray(project.commits))) return null;
        if (project.session?.operations) {
            project.session.operations = project.session.operations.filter(op => op.status !== 'error');
        }
        return project;
    } catch { return null; }
}

const MAX_CACHED_PROJECTS = 3;
const MAX_CACHED_WIPS = 5;

export function writeProject(project: Project, address: string): void {
    try {
        const canon = canonicalAddress(address) || address;
        const targetKey = `project:${canon}:${project.song.id}`;
        const sanitized: Project = project.session?.operations
            ? {
                ...project,
                session: {
                    ...project.session,
                    operations: project.session.operations.filter(op => op.status !== 'error'),
                },
            }
            : project;
        const others: Array<{ key: string; updatedAt: number }> = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || k === targetKey || !k.startsWith('project:')) continue;
            let updatedAt = 0;
            try {
                const parsed = JSON.parse(localStorage.getItem(k) || 'null') as { updatedAt?: number } | null;
                updatedAt = Number(parsed?.updatedAt ?? 0) || 0;
            } catch { }
            others.push({ key: k, updatedAt });
        }
        if (others.length >= MAX_CACHED_PROJECTS) {
            others.sort((a, b) => a.updatedAt - b.updatedAt);
            const excess = others.length - MAX_CACHED_PROJECTS + 1;
            for (let i = 0; i < excess; i++) {
                localStorage.removeItem(others[i].key);
            }
        }
        localStorage.setItem(targetKey, JSON.stringify({ ...sanitized, updatedAt: Date.now() }));
        if (canon !== address) {
            localStorage.removeItem(`project:${address}:${project.song.id}`);
        }
    }
    catch { /* Storage may be unavailable or full. */ }
}

export function writeWipCache(songId: string, snapshot: Record<string, unknown>): void {
    if (typeof window === 'undefined' || !songId) return;
    const targetKey = `wip:${songId}`;
    try {
        const others: Array<{ key: string; updatedAt: number }> = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || k === targetKey || !k.startsWith('wip:')) continue;
            let updatedAt = 0;
            try {
                const parsed = JSON.parse(localStorage.getItem(k) || 'null') as { updatedAt?: number } | null;
                updatedAt = Number(parsed?.updatedAt ?? 0) || 0;
            } catch { }
            others.push({ key: k, updatedAt });
        }
        if (others.length >= MAX_CACHED_WIPS) {
            others.sort((a, b) => a.updatedAt - b.updatedAt);
            const excess = others.length - MAX_CACHED_WIPS + 1;
            for (let i = 0; i < excess; i++) {
                localStorage.removeItem(others[i].key);
            }
        }
        localStorage.setItem(targetKey, JSON.stringify(snapshot));
    } catch { /* Storage may be unavailable or full. */ }
}

export function readSongsWithTimestamp(address = 'public'): TimedCacheEntry<Song[]> | null {
    try {
        const canon = address === 'public' ? 'public' : (canonicalAddress(address) || address);
        const raw =
            localStorage.getItem(`songs:${canon}`) ??
            (canon !== address ? localStorage.getItem(`songs:${address}`) : null);
        if (!raw) return null;
        const songs = JSON.parse(raw);
        if (!Array.isArray(songs) || !songs.every(song => typeof song.id === 'string')) return null;
        const tsRaw = localStorage.getItem(`songs_ts:${canon}`);
        const updatedAt = tsRaw ? Number(tsRaw) || 0 : 0;
        return { data: songs, updatedAt };
    } catch { return null; }
}

export function readSongs(address = 'public'): Song[] | null {
    return readSongsWithTimestamp(address)?.data ?? null;
}

export function writeSongs(songs: Song[], address = 'public'): void {
    try {
        const canon = address === 'public' ? 'public' : (canonicalAddress(address) || address);
        localStorage.setItem(`songs:${canon}`, JSON.stringify(songs));
        localStorage.setItem(`songs_ts:${canon}`, String(Date.now()));
        if (canon !== address) {
            localStorage.removeItem(`songs:${address}`);
        }
    }
    catch { /* Storage may be unavailable or full. */ }
}

function voiceOwner(address: string): string {
    return canonicalAddress(address);
}

export function isVoice(value: unknown, address?: string): value is Voice {
    if (!value || typeof value !== 'object') return false;
    const voice = value as Record<string, unknown>;
    if (typeof voice.id !== 'string' || !voice.id || typeof voice.name !== 'string' ||
        typeof voice.creator !== 'string' || !voice.creator ||
        (address !== undefined && voiceOwner(voice.creator) !== voiceOwner(address)) ||
        typeof voice.created_at !== 'string' ||
        !['saved', 'extracting', 'queued', 'training', 'ready', 'error'].includes(String(voice.status)) ||
        (voice.sample_url != null && typeof voice.sample_url !== 'string') ||
        (voice.error != null && typeof voice.error !== 'string') ||
        !voice.availability || typeof voice.availability !== 'object') return false;
    const availability = voice.availability as Record<string, unknown>;
    return (['sft'] as const).every(mode => {
        const entry = availability[mode];
        if (!entry || typeof entry !== 'object') return false;
        const output = entry as Record<string, unknown>;
        if (output.model !== `acestep-v15-xl-${mode}` ||
            !['unavailable', 'queued', 'training', 'ready', 'error'].includes(String(output.status)) ||
            (output.stage != null && typeof output.stage !== 'string') ||
            (output.error != null && typeof output.error !== 'string') ||
            ['step', 'total_steps'].some(key => output[key] != null && (typeof output[key] !== 'number' || !Number.isFinite(output[key])))) return false;
        if (output.adapter == null) return true;
        if (typeof output.adapter !== 'object') return false;
        const adapter = output.adapter as Record<string, unknown>;
        return typeof adapter.id === 'string' && adapter.model === output.model &&
            ['queued', 'training', 'ready', 'error'].includes(String(adapter.status));
    });
}

export function readVoicesWithTimestamp(address: string): TimedCacheEntry<Voice[]> | null {
    if (typeof window === 'undefined' || !address) return null;
    try {
        const owner = voiceOwner(address);
        const raw = localStorage.getItem(`voices:${owner}`);
        if (!raw) return null;
        const voices: unknown = JSON.parse(raw);
        if (!Array.isArray(voices) || !voices.every(voice => isVoice(voice, address))) return null;
        const tsRaw = localStorage.getItem(`voices_ts:${owner}`);
        const updatedAt = tsRaw ? Number(tsRaw) || 0 : 0;
        return { data: voices, updatedAt };
    } catch { return null; }
}

export function readVoices(address: string): Voice[] | null {
    return readVoicesWithTimestamp(address)?.data ?? null;
}

export function writeVoices(voices: Voice[], address: string): void {
    if (typeof window === 'undefined' || !address || !voices.every(voice => isVoice(voice, address))) return;
    try {
        const owner = voiceOwner(address);
        localStorage.setItem(`voices:${owner}`, JSON.stringify(voices));
        localStorage.setItem(`voices_ts:${owner}`, String(Date.now()));
    }
    catch { /* Storage may be unavailable or full. */ }
}

export function readCachedAccount(): CachedAccount | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = localStorage.getItem(LAST_ACCOUNT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as CachedAccount;
        if ((!parsed?.address && !parsed?.svmAddress)) return null;
        return parsed;
    } catch {
        return null;
    }
}

export function writeCachedAccount(
    address: string,
    network: string,
    svmAddress?: string | null,
    nickname?: string | null,
    avatar?: string | null,
    bio?: string | null,
    adminAddress?: string | null,
    roles?: { isAdmin?: boolean; isWriter?: boolean },
): void {
    try {
        const existing = readCachedAccount();
        const sameAccount = Boolean(
            existing && (
                (address && existing.address && existing.address.toLowerCase() === address.toLowerCase()) ||
                (svmAddress && existing.svmAddress && existing.svmAddress === svmAddress)
            )
        );
        const profile = readCachedProfile(address || svmAddress || null);
        const resolvedSvmAddress = svmAddress || (sameAccount ? existing?.svmAddress : undefined);
        const resolvedAdminAddress = adminAddress || (sameAccount ? existing?.adminAddress : undefined);
        const resolvedNickname = nickname !== undefined ? nickname : (profile?.nickname ?? (sameAccount ? existing?.nickname : null));
        const resolvedAvatar = avatar !== undefined ? avatar : (profile?.avatar ?? (sameAccount ? existing?.avatar : null));
        const resolvedBio = bio !== undefined ? bio : (profile?.bio ?? (sameAccount ? existing?.bio : null));
        const resolvedIsAdmin = roles?.isAdmin !== undefined ? Boolean(roles.isAdmin) : (sameAccount ? Boolean(existing?.isAdmin) : false);
        const resolvedIsWriter = roles?.isWriter !== undefined ? Boolean(roles.isWriter) : (sameAccount ? Boolean(existing?.isWriter) : false);
        const primaryAddress = address || (sameAccount ? existing?.address || '' : '');
        localStorage.setItem(
            LAST_ACCOUNT_KEY,
            JSON.stringify({
                address: primaryAddress,
                network,
                updatedAt: Date.now(),
                ...(resolvedAdminAddress ? { adminAddress: resolvedAdminAddress } : {}),
                ...(resolvedSvmAddress ? { svmAddress: resolvedSvmAddress } : {}),
                ...(resolvedNickname ? { nickname: resolvedNickname } : {}),
                ...(resolvedAvatar ? { avatar: resolvedAvatar } : {}),
                ...(resolvedBio ? { bio: resolvedBio } : {}),
                ...(resolvedIsAdmin ? { isAdmin: true } : {}),
                ...(resolvedIsWriter ? { isWriter: true } : {}),
            } satisfies CachedAccount),
        );
        if (primaryAddress || resolvedSvmAddress) {
            writeIdentityCookie({
                address: primaryAddress || resolvedSvmAddress || '',
                evmAddress: primaryAddress || null,
                svmAddress: resolvedSvmAddress ?? null,
                nickname: resolvedNickname,
                avatar: resolvedAvatar,
                isAdmin: resolvedIsAdmin,
                isWriter: resolvedIsWriter,
            });
        }
    } catch {
        // Quota / private-mode failures are non-fatal: next reload just reconnects blind.
    }
}

export function clearCachedAccount(): void {
    try {
        localStorage.removeItem(LAST_ACCOUNT_KEY);
        clearIdentityCookie();
    } catch {
        // Ignore — nothing else to do.
    }
}

// =============================================================================
// SVM — Swig account existence cache
// =============================================================================

/**
 * The Swig account is permanent once created on-chain (the authority lives in
 * the account data forever). A cache hit therefore means "verified to exist in
 * a previous session" — callers may skip the blocking existence-check RPC on
 * reload and revalidate in the background instead. Keyed per (admin, network)
 * so switching wallets or clusters never collides.
 */

const SWIG_CREATED_PREFIX = "swig_created";

function swigCreatedKey(adminAddress: string, network: string): string {
    return `${SWIG_CREATED_PREFIX}:${adminAddress.toLowerCase()}:${network}`;
}

export function readSwigCreated(adminAddress: string, network: string): boolean {
    if (typeof window === "undefined") return false;
    try {
        return localStorage.getItem(swigCreatedKey(adminAddress, network)) === "1";
    } catch {
        return false;
    }
}

export function writeSwigCreated(adminAddress: string, network: string): void {
    try {
        localStorage.setItem(swigCreatedKey(adminAddress, network), "1");
    } catch {
        // Quota / private-mode failures are non-fatal: next reload rechecks on-chain.
    }
}

export function clearSwigCreated(adminAddress: string, network: string): void {
    try {
        localStorage.removeItem(swigCreatedKey(adminAddress, network));
    } catch {
        // Ignore — nothing else to do.
    }
}
