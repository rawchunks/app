import { api } from '@/lib/api/client';
import { readNdjson } from '@/lib/api/stream';

export interface VibeSnapshot {
  title: string;
  prompt: string;
  lyrics: string;
  instrumental: boolean;
  genres: string[];
  production: string[];
  mood: string[];
  vocal: string[];
  instruments?: string[];
}

export interface VibeEvent {
  type?: string;
  step?: string;
  message?: string;
  delta?: string;
  field?: string;
  value?: unknown;
  [key: string]: unknown;
}

export interface VibeRequest {
  prompt?: string;
  image?: string;
  audio?: string;
  modelVariant: 'sft' | 'turbo';
  userAddress: string;
  signal: AbortSignal;
}

export async function runVibeStream(
  req: VibeRequest,
  onEvent: (event: VibeEvent) => void,
): Promise<void> {
  const res = await api.fetch('/api/vibe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    userAddress: req.userAddress,
    signal: req.signal,
    body: JSON.stringify({
      prompt: req.prompt || undefined,
      image: req.image || undefined,
      audio: req.audio || undefined,
      modelVariant: req.modelVariant,
    }),
  });

  await readNdjson<VibeEvent>(res, onEvent, req.signal);
}

export function resizeVibeImage(file: File, maxEdge = 768): Promise<{ dataUrl: string; name: string }> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('Please select a valid image file'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) {
        reject(new Error('Could not read image file'));
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxEdge || height > maxEdge) {
            if (width >= height) {
              height = Math.max(1, Math.round((height * maxEdge) / width));
              width = maxEdge;
            } else {
              width = Math.max(1, Math.round((width * maxEdge) / height));
              height = maxEdge;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve({ dataUrl, name: file.name });
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.82), name: file.name });
        } catch {
          resolve({ dataUrl, name: file.name });
        }
      };
      img.onerror = () => resolve({ dataUrl, name: file.name });
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}
