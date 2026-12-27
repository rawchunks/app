import { api } from './client';
import { UnpaidError, watch } from './stream';
import { sanitizeError } from './voices';
import type { LicenseSource, Scan } from '../schema';

const stemSyncListeners = new Set<(songId: string, stems: any[]) => void>();

export function onBackgroundStemsReady(listener: (songId: string, stems: any[]) => void): () => void {
  stemSyncListeners.add(listener);
  return () => {
    stemSyncListeners.delete(listener);
  };
}

export async function uploadWav(
  songId: string,
  wav: Blob | File,
  filename = 'source.wav',
  purpose?: 'check' | 'render',
): Promise<Response> {
  const form = new FormData();
  form.append('file', wav, filename);
  const params = new URLSearchParams({ songId });
  if (purpose) params.set('purpose', purpose);
  return api.fetch(`/api/editing/source?${params}`, {
    method: 'POST',
    body: form,
  });
}

function sanitizeScan(scan: Scan): Scan {
  if (!scan.error) return scan;
  return {
    ...scan,
    error: sanitizeError(scan.error, 'Sample verification failed.'),
  };
}

export interface SampleUpload {
  url?: string;
  scanId?: string;
  scan?: Scan;
  cached?: boolean;
  exempt?: boolean;
  aiAllowed?: boolean;
}

export async function uploadSample(
  songId: string,
  wav: Blob | File,
  filename = 'sample.wav',
  options?: { userAddress?: string; signal?: AbortSignal },
): Promise<SampleUpload> {
  const form = new FormData();
  form.append('file', wav, filename);
  const params = new URLSearchParams({ songId });
  const res = await api.fetch(`/api/editing/sample?${params}`, {
    method: 'POST',
    body: form,
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const data = (await res.json().catch((err) => {
    console.warn('[editing] Failed to parse sample upload response JSON:', err);
    return null;
  })) as Record<string, unknown> | null;
  const scan =
    data && typeof data.scan === 'object' && data.scan !== null
      ? sanitizeScan(data.scan as Scan)
      : undefined;

  if (!res.ok) {
    if ((res.status === 409 || res.status === 422) && scan) {
      return {
        scanId: typeof data?.scanId === 'string' ? data.scanId : scan.id,
        scan,
        ...(typeof data?.url === 'string' ? { url: data.url } : {}),
        ...(typeof data?.aiAllowed === 'boolean' ? { aiAllowed: data.aiAllowed } : {}),
      };
    }
    throw new Error(sanitizeError(data?.error, 'Could not upload sample.'));
  }

  return {
    ...(typeof data?.url === 'string' ? { url: data.url } : {}),
    ...(typeof data?.scanId === 'string'
      ? { scanId: data.scanId }
      : scan?.id
        ? { scanId: scan.id }
        : {}),
    ...(scan ? { scan } : {}),
    ...(typeof data?.cached === 'boolean' ? { cached: data.cached } : {}),
    ...(typeof data?.exempt === 'boolean' ? { exempt: data.exempt } : {}),
    ...(typeof data?.aiAllowed === 'boolean' ? { aiAllowed: data.aiAllowed } : {}),
  };
}

export interface SampleEvent {
  type?: 'status' | 'complete' | 'error';
  scan?: Scan;
  url?: string;
  aiAllowed?: boolean;
  error?: string;
}

export async function watchSampleScan(
  scanId: string,
  signal: AbortSignal,
  onEvent: (event: SampleEvent) => boolean | void | Promise<boolean | void>,
  options?: { userAddress?: string },
): Promise<void> {
  try {
    await watch(
      `/api/editing/sample/events/${encodeURIComponent(scanId)}`,
      signal,
      async (raw) => {
        if (signal.aborted) return true;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        const payload = raw as Record<string, unknown>;
        if (Object.keys(payload).length === 0) return false;

        const scan =
          payload.scan && typeof payload.scan === 'object'
            ? sanitizeScan(payload.scan as Scan)
            : undefined;
        const error =
          typeof payload.error === 'string'
            ? sanitizeError(payload.error, 'Sample verification failed.')
            : undefined;

        const event: SampleEvent = {
          ...(typeof payload.type === 'string'
            ? { type: payload.type as SampleEvent['type'] }
            : {}),
          ...(scan ? { scan } : {}),
          ...(typeof payload.url === 'string' ? { url: payload.url } : {}),
          ...(typeof payload.aiAllowed === 'boolean' ? { aiAllowed: payload.aiAllowed } : {}),
          ...(error ? { error } : {}),
        };

        const stop = await onEvent(event);
        if (typeof stop === 'boolean') return stop;
        if (event.type === 'complete' || event.type === 'error') return true;
        return Boolean(scan && (scan.status === 'ready' || scan.status === 'error'));
      },
      options?.userAddress ? { userAddress: options.userAddress } : undefined,
    );
  } catch (err) {
    if (signal.aborted) return;
    throw new Error(sanitizeError(err, 'Could not follow sample verification.'));
  }
}

export interface LicenseInput {
  file: File | Blob;
  source: LicenseSource;
  address: string;
  signature: string;
  message: string;
  filename?: string;
  userAddress?: string;
  signal?: AbortSignal;
}

export interface LicenseResult {
  url: string;
  scan?: Scan;
  aiAllowed?: boolean;
}

export async function submitSampleLicense(
  scanId: string,
  input: LicenseInput,
): Promise<LicenseResult> {
  const form = new FormData();
  const filename =
    input.filename ?? (input.file instanceof File ? input.file.name : 'license.pdf');
  form.append('file', input.file, filename);
  form.append('source', input.source);
  form.append('address', input.address);
  form.append('signature', input.signature);
  form.append('message', input.message);

  const res = await api.fetch(`/api/editing/sample/${encodeURIComponent(scanId)}/license`, {
    method: 'POST',
    body: form,
    userAddress: input.userAddress ?? input.address,
    ...(input.signal ? { signal: input.signal } : {}),
  });

  const data = (await res.json().catch((err) => {
    console.warn('[editing] Failed to parse sample license response JSON:', err);
    return null;
  })) as Record<string, unknown> | null;
  if (!res.ok || typeof data?.url !== 'string' || !data.url) {
    throw new Error(sanitizeError(data?.error, 'Could not submit license proof.'));
  }

  const scan =
    data.scan && typeof data.scan === 'object' ? sanitizeScan(data.scan as Scan) : undefined;

  return {
    url: data.url,
    ...(scan ? { scan } : {}),
    ...(typeof data.aiAllowed === 'boolean' ? { aiAllowed: data.aiAllowed } : {}),
  };
}

export type SeparatorMode =
  | '6stem'
  | 'drum_kit'
  | 'dereverb'
  | 'debleed';

export type MimoPassCount = 1 | 2 | 3;

export interface MusicLayoutSection {
  label: string;
  startBar: number;
  endBar: number;
  chords?: string[];
  activeTracks?: string[];
  startSec?: number;
  endSec?: number;
}

export interface MidiGuideEvent {
  pitch: number;
  startSec: number;
  endSec: number;
  velocity?: number;
  channel?: number;
  trackRole?: string;
}

export interface VoiceControlParams {
  voiceId?: string;
  voiceMode?: 'instant' | 'trained';
  voiceCoverStrength?: number;
  voiceBlend?: number;
  voicePitch?: number;
  voiceHarmony?: boolean;
  voiceSpace?: string;
  /** Vibrato modulation frequency in Hz (`0..12`). */
  vibratoRate?: number;
  /** Vibrato pitch excursion in cents (`0..150`). */
  vibratoDepth?: number;
  /** Vocal fry correction amount (`0..1`). */
  fryCorrection?: number;
}

export interface EditSubmissionPayload extends VoiceControlParams {
  songId: string;
  userAddress?: string;
  stemId?: string;
  sourceTakeId?: string;
  prompt?: string;
  lyrics?: string;
  start?: number;
  end?: number;
  sections?: MusicLayoutSection[];
  sourceRepaintLatents?: string;
  separatorMode?: SeparatorMode;
  separatorModel?: string;
  mimoPasses?: MimoPassCount;
  midiEvents?: MidiGuideEvent[];
  [key: string]: unknown;
}

export async function submitEdit(
  endpoint: string,
  payload: EditSubmissionPayload | Record<string, unknown>,
  userAddress?: string,
): Promise<Response> {
  return api.fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify(payload),
  });
}

export async function isolateStems(
  songId: string,
  userAddress: string,
  stemType = 'all',
  options?: {
    separatorMode?: SeparatorMode;
    separatorModel?: string;
    mimoPasses?: MimoPassCount;
    srcAudioUrl?: string;
    audioFormat?: string;
  },
): Promise<Response> {
  return api.fetch('/api/editing/isolate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify({
      songId,
      userAddress,
      stemType,
      ...(options?.separatorMode ? { separatorMode: options.separatorMode } : {}),
      ...(options?.separatorModel ? { separatorModel: options.separatorModel } : {}),
      ...(options?.mimoPasses !== undefined ? { mimoPasses: options.mimoPasses } : {}),
      ...(options?.srcAudioUrl ? { srcAudioUrl: options.srcAudioUrl } : {}),
      ...(options?.audioFormat ? { audioFormat: options.audioFormat } : {}),
    }),
  });
}

export async function fetchWip(
  songId: string,
  userAddress?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
    ...(userAddress ? { userAddress } : {}),
    ...(signal ? { signal } : {}),
  });
}

export async function saveWip(
  songId: string,
  payload: Record<string, unknown>,
  userAddress?: string,
): Promise<Response> {
  return api.fetch(`/api/editing/wip/${encodeURIComponent(songId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    body: JSON.stringify(payload),
  });
}

export async function composePattern(
  payload: Record<string, unknown>,
  userAddress?: string,
  signal?: AbortSignal,
): Promise<Response> {
  return api.fetch('/api/strudel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(userAddress ? { userAddress } : {}),
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
}

export interface SynthRenderNote {
  pitch: number;
  startSec: number;
  durationSec: number;
  velocity: number;
  bendSemitones?: number;
  pressure?: number;
  slide?: number;
}

export interface SynthRenderPayload {
  songId?: string;
  refAudioB64?: string;
  refAudioUrl?: string;
  notes: SynthRenderNote[];
  durationSec?: number;
  sampleRate?: number;
  eulerSteps?: number;
  seed?: number;
  storeInCas?: boolean;
}

export interface SynthRenderCas {
  hash: string;
  key: string;
  url: string;
  size: number;
  contentType: string;
  deduplicated: boolean;
}

export interface SynthRenderResult {
  audioB64: string;
  sampleRate: number;
  durationSec: number;
  elapsedMs: number;
  contentType: string;
  cas?: SynthRenderCas;
}

export async function renderSynth(
  payload: SynthRenderPayload,
  options?: { userAddress?: string; signal?: AbortSignal },
): Promise<SynthRenderResult> {
  const res = await api.fetch('/api/editing/synth/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    body: JSON.stringify(payload),
  });

  if (res.status === 402) {
    const errData = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    throw new UnpaidError(
      typeof errData?.error === 'string' && errData.error ? errData.error : 'Payment required',
    );
  }

  const data = (await res.json().catch((err) => {
    console.warn('[editing] Failed to parse synth render response JSON:', err);
    return null;
  })) as Record<string, unknown> | null;

  if (!res.ok || typeof data?.audioB64 !== 'string' || !data.audioB64) {
    throw new Error(sanitizeError(data?.error, 'Could not clone instrument audio.'));
  }

  const rawCas = data.cas;
  const cas =
    rawCas &&
    typeof rawCas === 'object' &&
    typeof (rawCas as Record<string, unknown>).url === 'string'
      ? (rawCas as SynthRenderCas)
      : undefined;

  return {
    audioB64: data.audioB64,
    sampleRate:
      typeof data.sampleRate === 'number' && Number.isFinite(data.sampleRate)
        ? data.sampleRate
        : 48000,
    durationSec:
      typeof data.durationSec === 'number' && Number.isFinite(data.durationSec)
        ? data.durationSec
        : 0,
    elapsedMs:
      typeof data.elapsedMs === 'number' && Number.isFinite(data.elapsedMs) ? data.elapsedMs : 0,
    contentType: typeof data.contentType === 'string' ? data.contentType : 'audio/wav',
    ...(cas ? { cas } : {}),
  };
}
