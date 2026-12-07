const MIME_TO_AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
};

const KNOWN_AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'webm', 'opus']);

export function inferAudioExtension(
  contentType?: string | null,
  sourceUrl?: string | null,
): string {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  if (mime && MIME_TO_AUDIO_EXT[mime]) {
    return MIME_TO_AUDIO_EXT[mime];
  }
  if (sourceUrl) {
    try {
      const parsed = new URL(
        sourceUrl,
        typeof window !== 'undefined' ? window.location.origin : 'https://rawchunks.space',
      );
      const segment = parsed.pathname.split('/').pop() || '';
      const dot = segment.lastIndexOf('.');
      if (dot > 0) {
        const ext = segment.slice(dot + 1).toLowerCase();
        if (KNOWN_AUDIO_EXTS.has(ext)) return ext;
      }
    } catch {
      // Ignore malformed URL
    }
  }
  return 'mp3';
}
