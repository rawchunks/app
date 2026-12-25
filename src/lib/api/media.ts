import { api } from './client';
import { UnpaidError } from './stream';

export interface GenerateCoverPayload {
  kind?: 'song' | 'album' | 'avatar';
  songId?: string;
  title?: string;
  prompt?: string;
  lyrics?: string;
  genres?: string[];
  production?: string[];
  mood?: string[];
  vocal?: string[];
  instruments?: string[];
  [key: string]: unknown;
}

export async function uploadCover(
  file: File,
  options?: { userAddress?: string; signal?: AbortSignal },
): Promise<string> {
  const data = new FormData();
  data.append('file', file);
  const res = await api.fetch('/api/generation/cover', {
    method: 'POST',
    body: data,
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result?.imageUrl) {
    throw new Error(result?.error || 'Could not upload cover image');
  }
  return result.imageUrl as string;
}

export async function generateCover(
  payload: GenerateCoverPayload,
  options?: { userAddress?: string; signal?: AbortSignal },
): Promise<string> {
  const res = await api.fetch('/api/generation/cover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 402) {
    const result = await res.json().catch(() => ({}));
    throw new UnpaidError(result?.error || 'Out of credits. Add credits to continue.');
  }
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result?.imageUrl) {
    throw new Error(result?.error || 'Could not generate cover image');
  }
  return result.imageUrl as string;
}
