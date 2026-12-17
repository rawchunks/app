import { canonical } from '../address';
import type { Song } from '../schema';
import { readCachedProfile } from './catalog';
import { onPurge } from './quota';

const LAST_ACCOUNT_KEY = 'last_account';
const IDENTITY_COOKIE = 'rc_identity';
const IDENTITY_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const SWIG_CREATED_PREFIX = 'swig_created';

export type WorkstationKind = 'editing' | 'video';

export interface EditorSelection {
  songId: string;
  family: string;
  start: number;
  end: number;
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

function isProdHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host === 'rawchunks.space' || host.endsWith('.rawchunks.space');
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
  if (typeof document === 'undefined' || !identity.address) return;
  try {
    const value = encodeURIComponent(
      JSON.stringify({
        address: identity.address,
        evmAddress: identity.evmAddress ?? (identity.address.startsWith('0x') ? identity.address.toLowerCase() : null),
        svmAddress: identity.svmAddress ?? (!identity.address.startsWith('0x') ? identity.address : null),
        nickname: identity.nickname ?? null,
        avatar: identity.avatar ?? null,
        isAdmin: Boolean(identity.isAdmin),
        isWriter: Boolean(identity.isWriter),
      }),
    );
    const domain = isProdHost() ? '; Secure; Domain=.rawchunks.space' : '';
    document.cookie = `${IDENTITY_COOKIE}=${value}; Path=/; Max-Age=${IDENTITY_COOKIE_MAX_AGE}; SameSite=Lax${domain}`;
  } catch { }
}

export function clearIdentityCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    const domain = isProdHost() ? '; Secure; Domain=.rawchunks.space' : '';
    document.cookie = `${IDENTITY_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${domain}`;
  } catch { }
}

onPurge(clearIdentityCookie);

export function readCachedAccount(): CachedAccount | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(LAST_ACCOUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedAccount;
    if (!parsed?.address && !parsed?.svmAddress) return null;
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
      existing &&
        ((address && existing.address && existing.address.toLowerCase() === address.toLowerCase()) ||
          (svmAddress && existing.svmAddress && existing.svmAddress === svmAddress)),
    );
    const profile = readCachedProfile(address || svmAddress || null);
    const resolvedSvmAddress = svmAddress || (sameAccount ? existing?.svmAddress : undefined);
    const resolvedAdminAddress = adminAddress || (sameAccount ? existing?.adminAddress : undefined);
    const resolvedNickname =
      nickname !== undefined ? nickname : (profile?.nickname ?? (sameAccount ? existing?.nickname : null));
    const resolvedAvatar =
      avatar !== undefined ? avatar : (profile?.avatar ?? (sameAccount ? existing?.avatar : null));
    const resolvedBio = bio !== undefined ? bio : (profile?.bio ?? (sameAccount ? existing?.bio : null));
    const resolvedIsAdmin =
      roles?.isAdmin !== undefined ? Boolean(roles.isAdmin) : sameAccount ? Boolean(existing?.isAdmin) : false;
    const resolvedIsWriter =
      roles?.isWriter !== undefined ? Boolean(roles.isWriter) : sameAccount ? Boolean(existing?.isWriter) : false;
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
  } catch { }
}

export function cachedAddress(
  account: CachedAccount | null,
  _network: string,
  isEvm: boolean,
  status: string,
): string | null {
  if (!account || (status !== 'unknown' && status !== 'connecting')) return null;
  return isEvm ? (account.address || account.svmAddress || null) : (account.svmAddress || account.address || null);
}

export function resolveAccountStorageKey(address?: string | null): string {
  if (!address) return '';
  if (address === 'public') return 'public';
  const canon = canonical(address) || address;
  const cached = readCachedAccount();
  if (cached?.address) {
    const cachedEvm = canonical(cached.address);
    const cachedSvm = cached.svmAddress ? canonical(cached.svmAddress) : '';
    if (canon === cachedEvm || (cachedSvm && canon === cachedSvm)) {
      return cachedEvm;
    }
  }
  return canon;
}

export function readCachedWalletAuthToken(owner?: string | null): string | null {
  if (typeof window === 'undefined' || !owner) return null;
  try {
    const keyOwner = canonical(owner);
    const direct = localStorage.getItem(`wallet-token:${keyOwner}`);
    if (direct && direct.trim()) return direct.trim();
    const cached = readCachedAccount();
    const matchesSmartAccount = Boolean(
      cached?.adminAddress &&
        ((cached.address && canonical(cached.address) === keyOwner) ||
          (cached.svmAddress && canonical(cached.svmAddress) === keyOwner)),
    );
    if (!matchesSmartAccount) return null;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('walletToken-')) {
        const val = localStorage.getItem(k);
        if (val && val.trim()) return val.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function writeCachedWalletAuthToken(
  owner: string | null | undefined,
  token: string | null | undefined,
): void {
  if (typeof window === 'undefined' || !owner || !token || !token.trim()) return;
  try {
    localStorage.setItem(`wallet-token:${canonical(owner)}`, token.trim());
  } catch { }
}

function swigCreatedKey(adminAddress: string, network: string): string {
  return `${SWIG_CREATED_PREFIX}:${canonical(adminAddress)}:${network}`;
}

export function readSwigCreated(adminAddress: string, network: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(swigCreatedKey(adminAddress, network)) === '1';
  } catch {
    return false;
  }
}

export function writeSwigCreated(adminAddress: string, network: string): void {
  try {
    localStorage.setItem(swigCreatedKey(adminAddress, network), '1');
  } catch { }
}

export function clearSwigCreated(adminAddress: string, network: string): void {
  try {
    localStorage.removeItem(swigCreatedKey(adminAddress, network));
  } catch { }
}

export function readWorkstationSong(kind: WorkstationKind): Song | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(kind);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Song | null;
    return parsed && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeWorkstationSong(kind: WorkstationKind, song: Song): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(kind, JSON.stringify(song));
  } catch { }
}

export function clearWorkstationSong(kind?: WorkstationKind): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    if (kind) {
      sessionStorage.removeItem(kind);
    } else {
      sessionStorage.removeItem('editing');
      sessionStorage.removeItem('video');
      sessionStorage.removeItem('editor_selection');
    }
  } catch { }
}

export function readEditorSelection(): EditorSelection | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem('editor_selection');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EditorSelection> | null;
    if (
      !parsed ||
      typeof parsed.songId !== 'string' ||
      typeof parsed.start !== 'number' ||
      typeof parsed.end !== 'number' ||
      !Number.isFinite(parsed.start) ||
      !Number.isFinite(parsed.end)
    ) {
      return null;
    }
    return {
      songId: parsed.songId,
      family: typeof parsed.family === 'string' ? parsed.family : parsed.songId,
      start: parsed.start,
      end: parsed.end,
    };
  } catch {
    return null;
  }
}

export function writeEditorSelection(selection: EditorSelection): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem('editor_selection', JSON.stringify(selection));
  } catch { }
}

export function clearEditorSelection(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.removeItem('editor_selection');
  } catch { }
}

const WORKSPACE_VIEW_PREFIX = 'workspace:view:';
const DASHBOARD_VIEW_PREFIX = 'dashboard:view:';

export interface WorkspaceView {
  folder: string;
  sort: 'recent' | 'added' | 'edits';
  search: string;
  inspectedKey: string | null;
  versions: Record<string, string>;
}

export interface DashboardView {
  network: string;
  sort: string;
  search: string;
  selectedSongId: string | null;
}

function viewStorageKey(prefix: string, accountKey?: string | null): string {
  const resolved = resolveAccountStorageKey(accountKey);
  return resolved ? `${prefix}${resolved}` : '';
}

export function readWorkspaceView(accountKey?: string | null): Partial<WorkspaceView> | null {
  if (typeof sessionStorage === 'undefined') return null;
  const key = viewStorageKey(WORKSPACE_VIEW_PREFIX, accountKey);
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceView> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const versions: Record<string, string> = {};
    if (parsed.versions && typeof parsed.versions === 'object') {
      for (const [k, v] of Object.entries(parsed.versions)) {
        if (typeof k === 'string' && typeof v === 'string') versions[k] = v;
      }
    }
    return {
      ...(typeof parsed.folder === 'string' && parsed.folder ? { folder: parsed.folder } : {}),
      ...(parsed.sort === 'recent' || parsed.sort === 'added' || parsed.sort === 'edits'
        ? { sort: parsed.sort }
        : {}),
      ...(typeof parsed.search === 'string' ? { search: parsed.search } : {}),
      ...(typeof parsed.inspectedKey === 'string' || parsed.inspectedKey === null
        ? { inspectedKey: parsed.inspectedKey }
        : {}),
      ...(Object.keys(versions).length > 0 ? { versions } : {}),
    };
  } catch {
    return null;
  }
}

export function writeWorkspaceView(
  accountKey: string | null | undefined,
  patch: Partial<WorkspaceView>,
): void {
  if (typeof sessionStorage === 'undefined') return;
  const key = viewStorageKey(WORKSPACE_VIEW_PREFIX, accountKey);
  if (!key) return;
  try {
    const existing = readWorkspaceView(accountKey) ?? {};
    sessionStorage.setItem(key, JSON.stringify({ ...existing, ...patch }));
  } catch { }
}

export function readDashboardView(accountKey?: string | null): Partial<DashboardView> | null {
  if (typeof sessionStorage === 'undefined') return null;
  const key = viewStorageKey(DASHBOARD_VIEW_PREFIX, accountKey);
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DashboardView> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ...(typeof parsed.network === 'string' && parsed.network ? { network: parsed.network } : {}),
      ...(typeof parsed.sort === 'string' && parsed.sort ? { sort: parsed.sort } : {}),
      ...(typeof parsed.search === 'string' ? { search: parsed.search } : {}),
      ...(typeof parsed.selectedSongId === 'string' || parsed.selectedSongId === null
        ? { selectedSongId: parsed.selectedSongId }
        : {}),
    };
  } catch {
    return null;
  }
}

export function writeDashboardView(
  accountKey: string | null | undefined,
  patch: Partial<DashboardView>,
): void {
  if (typeof sessionStorage === 'undefined') return;
  const key = viewStorageKey(DASHBOARD_VIEW_PREFIX, accountKey);
  if (!key) return;
  try {
    const existing = readDashboardView(accountKey) ?? {};
    sessionStorage.setItem(key, JSON.stringify({ ...existing, ...patch }));
  } catch { }
}

export function clearViewState(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && (k.startsWith(WORKSPACE_VIEW_PREFIX) || k.startsWith(DASHBOARD_VIEW_PREFIX))) {
        keys.push(k);
      }
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch { }
}

onPurge(clearViewState);
