import { api } from '../api/client';

export interface AlignedWord {
  text: string;
  start: number;
  end: number;
  loss?: number;
}

export interface AlignedLine {
  index: number;
  text: string;
  isTag?: boolean;
  start: number | null;
  end: number | null;
  words: AlignedWord[];
}

export interface LyricsAlignment {
  source: 'scribe' | 'aligned';
  updatedAt: string;
  lines: AlignedLine[];
  words: AlignedWord[];
}

export interface PublicLyrics {
  songId: string;
  alignment: LyricsAlignment | null;
  status: 'cached' | 'transcribing' | 'none';
}

export interface EditorLyrics {
  songId: string;
  lyrics: string;
  vocalLanguage: string;
  alignment: LyricsAlignment | null;
  status: 'cached' | 'transcribing' | 'aligning' | 'none';
}

export async function fetchPublicLyrics(
  songIdOrSlug: string,
  options?: { creatorSlug?: string | null; userAddress?: string | null; isPrivate?: boolean },
): Promise<PublicLyrics> {
  const params = new URLSearchParams();
  const cleanCreator = options?.creatorSlug?.trim();
  if (cleanCreator && cleanCreator.toLowerCase() !== 'song') {
    params.set('creator', cleanCreator);
  }
  const qs = params.toString() ? `?${params.toString()}` : '';
  const path = `/api/lyrics/${encodeURIComponent(songIdOrSlug)}${qs}`;

  // Public lyrics require no auth headers: keep logged-in and logged-off reads on the exact same
  // zero-preflight fast path, and only send userAddress for private drafts or 401/403/404 fallback.
  if (!options?.isPrivate) {
    const publicRes = await api.fetch(path);
    const publicData = await publicRes.json().catch(() => null);
    if (publicRes.ok && publicData) {
      return publicData as PublicLyrics;
    }
    if (!options?.userAddress || (publicRes.status !== 401 && publicRes.status !== 403 && publicRes.status !== 404)) {
      throw new Error(publicData?.error || 'Could not load lyrics');
    }
  }

  const response = await api.fetch(path, {
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error || 'Could not load lyrics');
  }
  return data as PublicLyrics;
}

export async function fetchEditorLyrics(
  songId: string,
  options?: { language?: string; userAddress?: string | null },
): Promise<EditorLyrics> {
  const params = new URLSearchParams({ scope: 'editor' });
  if (options?.language?.trim()) params.set('language', options.language.trim());
  const response = await api.fetch(`/api/lyrics/${encodeURIComponent(songId)}?${params.toString()}`, {
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error || 'Could not load editor lyrics');
  }
  return data as EditorLyrics;
}

export async function syncEditorLyrics(
  songId: string,
  options: {
    userAddress: string;
    mode: 'extract' | 'align';
    lyrics?: string;
    vocalLanguage?: string;
  },
): Promise<EditorLyrics> {
  const response = await api.fetch(`/api/lyrics/${encodeURIComponent(songId)}`, {
    method: 'POST',
    userAddress: options.userAddress,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      vocalLanguage: options.vocalLanguage || 'en',
      mode: options.mode,
      ...(options.lyrics !== undefined ? { lyrics: options.lyrics } : {}),
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error || 'Could not sync lyrics');
  }
  return data as EditorLyrics;
}
