const FORBIDDEN_SUBSTRINGS: readonly string[] = [
  // Filesystem & code paths
  '/tmp/',
  '/var/',
  '/usr/',
  '/home/',
  '/users/',
  '/app/',
  'c:\\',
  'worker/',
  'overlay/',
  'checkpoints/',
  'checkpoint',
  'retrain',
  '.safetensors',
  '.ckpt',
  '.pt',
  '.pth',
  '.onnx',
  '.gguf',
  '.wasm',
  '.py',
  '.ts:',
  '.js:',
  '.rs:',
  // Cloud, infra, DB & network internals
  'gate 4',
  'gs://',
  's3://',
  'r2://',
  'googleapis',
  'cloudrun',
  'kubernetes',
  'cloudflare',
  'valkey',
  'redis',
  'postgres',
  'pgvector',
  '127.0.0.1',
  'localhost:',
  'econnrefused',
  'enotfound',
  'etimedout',
  'enoent',
  'failed to fetch',
  'network request failed',
  'json-rpc',
  'keda',
  'entrypoint',
  // Runtime traces & ML engines
  'traceback',
  'stack trace',
  '\n    at ',
  '\n  at ',
  'typeerror:',
  'referenceerror:',
  'syntaxerror:',
  'rangeerror:',
  'keyerror:',
  'valueerror:',
  'runtimeerror:',
  'pytorch',
  'torch',
  'triton',
  'onnxruntime',
  'out of memory',
  // Vendor, model & internal stack identifiers
  'fireworks',
  'deepseek',
  'stripe',
  'compose',
  'acestep',
  'ace-step',
  'elevenlabs',
  'compose.market',
  'modal',
  'runpod',
  'fal.ai',
  'replicate',
  'huggingface',
  'demucs',
  'htdemucs',
  'bs-roformer',
  'bs_roformer',
  'mel-band-roformer',
  'roformer',
  'duality',
  'kara2',
  'stems_cpp',
  'acrcloud',
  'redimnet',
  'silero',
  'aasist',
  'cartesia',
  'ink-whisper',
  'c2pa',
  'audioseal',
  'hsvc',
  'applio',
  'swiftf0',
  'swift-f0',
  'inworld',
  'musetric',
  'embeddings',
  'thirdweb',
  'zerohash',
  'splice',
  'loopcloud',
  'tracklib',
  'lora',
  'lokr',
  'swig',
  'userop',
  'nemotron',
  'gemini',
  'wclap',
  'clap.',
  'clap_',
  'strudel',
  'signalsmith',
  'loro',
  'webgpu',
  'webcodecs',
  'webtransport',
  'mediabunny',
  'flacenc',
  'audio2mp3',
  'blake3',
  'opfs',
  'scragvae',
  'deepfilternet',
];

const FORBIDDEN_WORD_TOKENS: readonly string[] = [
  'r2',
  'neon',
  'rvc',
  'scribe',
  'moq',
  'msst',
  'mimo',
  'gcs',
  'k8s',
  'onnx',
  'cuda',
  'oom',
];

const FORBIDDEN_UPPER_TOKENS: readonly string[] = ['CLAP'];

const STATUS_MESSAGES: Readonly<Record<number, string>> = {
  401: 'Please sign in to continue',
  402: 'Out of credits — add credits to continue',
  403: 'You do not have permission for this action',
  404: 'Requested audio or project was not found',
  408: 'Request timed out — please try again',
  413: 'Audio file is too large to process',
  429: 'Too many requests — please wait a moment and try again',
  502: 'Service temporarily unavailable — please try again',
  503: 'Service temporarily unavailable — please try again',
  504: 'Processing timed out — please try again',
};

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isHexChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function hasWordToken(text: string, token: string): boolean {
  let start = 0;
  while (start <= text.length - token.length) {
    const idx = text.indexOf(token, start);
    if (idx < 0) return false;
    const beforeOk = idx === 0 || !isWordChar(text.charCodeAt(idx - 1));
    const afterIdx = idx + token.length;
    const afterOk = afterIdx >= text.length || !isWordChar(text.charCodeAt(afterIdx));
    if (beforeOk && afterOk) return true;
    start = idx + 1;
  }
  return false;
}

function hasLongHexBlob(lower: string): boolean {
  let start = 0;
  while (start <= lower.length - 18) {
    const idx = lower.indexOf('0x', start);
    if (idx < 0) return false;
    let hexLen = 0;
    while (idx + 2 + hexLen < lower.length && isHexChar(lower.charCodeAt(idx + 2 + hexLen))) {
      hexLen++;
    }
    if (hexLen >= 16) return true;
    start = idx + 2;
  }
  return false;
}

function extractStatusCode(input: unknown): number | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  const raw = typeof rec.status === 'number' ? rec.status : typeof rec.statusCode === 'number' ? rec.statusCode : undefined;
  return raw !== undefined && Number.isFinite(raw) ? raw : undefined;
}

function extractRawErrorText(input: unknown): string {
  if (typeof input === 'string') return input.trim();
  if (input instanceof Error) return (input.message || '').trim();
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
  }
  return '';
}

function containsInternalDetails(text: string): boolean {
  const lower = text.toLowerCase();
  for (const token of FORBIDDEN_SUBSTRINGS) {
    if (lower.includes(token)) return true;
  }
  for (const token of FORBIDDEN_WORD_TOKENS) {
    if (hasWordToken(lower, token)) return true;
  }
  for (const token of FORBIDDEN_UPPER_TOKENS) {
    if (hasWordToken(text, token)) return true;
  }
  return hasLongHexBlob(lower);
}

/**
 * Single-source sanitized error boundary for all user-facing UI toasts, banners, and deck alerts.
 * Uses pure structured token & status checks (zero regexes) to prevent filesystem paths,
 * checkpoints, stack traces, cloud infrastructure, or third-party vendor/model names from leaking.
 */
export function sanitizeUiError(
  input: unknown,
  fallback = 'Request failed — please try again',
): string {
  const status = extractStatusCode(input);
  const safeFallback = (status !== undefined ? STATUS_MESSAGES[status] : undefined) || fallback;

  const raw = extractRawErrorText(input);
  if (!raw || raw.length > 220) return safeFallback;

  if (containsInternalDetails(raw)) {
    return safeFallback;
  }

  if (raw.includes('\n') || raw.includes('\r')) {
    const firstLine = raw.split('\n')[0].split('\r')[0].trim();
    if (!firstLine || firstLine.length > 180 || containsInternalDetails(firstLine)) {
      return safeFallback;
    }
    return firstLine;
  }

  return raw;
}
