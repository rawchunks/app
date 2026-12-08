import { api } from './client';
import { sanitizeUiError } from './errors';
import { UnpaidError, watch } from './stream';
import type {
  Attestation,
  Challenge,
  Scan,
  Verification,
  VerificationStage,
  Voice,
  VoiceDelivery,
} from '../schema';

const TERMINAL_STAGES: ReadonlySet<VerificationStage> = new Set([
  'challenge',
  'attesting',
  'verified',
  'blocked',
  'expired',
]);

export function sanitizeError(
  error: unknown,
  fallback = 'Could not complete request. Please try again.',
): string {
  return sanitizeUiError(error, fallback);
}

function buildError(
  message: string,
  status: number,
  data?: Record<string, unknown> | null,
): Error & { status: number; data?: Record<string, unknown> | null } {
  return Object.assign(new Error(message), { status, data });
}

function sanitizeVerification(verification: Verification): Verification {
  if (!verification.error) return verification;
  return {
    ...verification,
    error: sanitizeError(verification.error, 'Voice verification could not be completed.'),
  };
}

export interface StageInput {
  file?: File | Blob;
  files?: ReadonlyArray<{ file: File | Blob; filename?: string }>;
  name?: string;
  mode: 'self' | 'other';
  biometricConsent?: boolean;
  filename?: string;
  userAddress?: string;
  signal?: AbortSignal;
}

export interface StageResult {
  verification: Verification;
  challenge?: Challenge | null;
  attestation?: Attestation | null;
  scan?: Scan | null;
  error?: string;
}

export async function stageVoice(input: StageInput): Promise<StageResult> {
  const form = new FormData();
  const entries: Array<{ file: File | Blob; filename: string }> = [];
  if (input.files && input.files.length > 0) {
    input.files.forEach((item, index) => {
      const name =
        item.filename ??
        (item.file instanceof File ? item.file.name : `sample_${index + 1}.wav`);
      entries.push({ file: item.file, filename: name });
    });
  } else if (input.file) {
    const filename =
      input.filename ?? (input.file instanceof File ? input.file.name : 'sample.wav');
    entries.push({ file: input.file, filename });
  }
  for (const entry of entries) {
    form.append('file', entry.file, entry.filename);
  }
  form.append('mode', input.mode);
  if (input.name && input.name.trim()) {
    form.append('name', input.name.trim());
  }
  if (input.biometricConsent !== undefined) {
    form.append('biometricConsent', input.biometricConsent ? 'true' : 'false');
  }

  const res = await api.fetch('/api/voices/verify', {
    method: 'POST',
    body: form,
    ...(input.userAddress ? { userAddress: input.userAddress } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }

  const verification =
    data && typeof data.verification === 'object' && data.verification !== null
      ? sanitizeVerification(data.verification as Verification)
      : null;

  if (!res.ok) {
    if ((res.status === 409 || res.status === 422) && verification) {
      return {
        verification,
        challenge: (data?.challenge as Challenge | null | undefined) ?? null,
        attestation: (data?.attestation as Attestation | null | undefined) ?? null,
        scan: (data?.scan as Scan | null | undefined) ?? null,
        ...(typeof data?.error === 'string'
          ? { error: sanitizeError(data.error, 'Voice cannot be cloned.') }
          : {}),
      };
    }
    throw buildError(
      sanitizeError(data?.error, 'Could not submit audio sample for verification.'),
      res.status,
      data,
    );
  }

  if (!verification) {
    throw buildError('Could not start voice verification.', res.status, data);
  }

  return {
    verification,
    challenge: (data?.challenge as Challenge | null | undefined) ?? verification.challenge ?? null,
    attestation:
      (data?.attestation as Attestation | null | undefined) ?? verification.attestation ?? null,
    scan: (data?.scan as Scan | null | undefined) ?? null,
  };
}

export interface VerificationEvent {
  type?: 'status' | 'challenge' | 'attestation' | 'complete' | 'blocked' | 'error';
  verification?: Verification;
  challenge?: Challenge | null;
  attestation?: Attestation | null;
  voice?: Voice | null;
  scan?: Scan | null;
  error?: string;
}

export async function watchVerification(
  id: string,
  signal: AbortSignal,
  onEvent: (event: VerificationEvent) => boolean | void | Promise<boolean | void>,
  options?: { userAddress?: string },
): Promise<void> {
  try {
    await watch(
      `/api/voices/verify/${encodeURIComponent(id)}/events`,
      signal,
      async (raw) => {
        if (signal.aborted) return true;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        const payload = raw as Record<string, unknown>;
        if (Object.keys(payload).length === 0) return false;

        const verification =
          payload.verification && typeof payload.verification === 'object'
            ? sanitizeVerification(payload.verification as Verification)
            : undefined;
        const error =
          typeof payload.error === 'string'
            ? sanitizeError(payload.error, 'Voice verification failed.')
            : undefined;

        const event: VerificationEvent = {
          ...(typeof payload.type === 'string'
            ? { type: payload.type as VerificationEvent['type'] }
            : {}),
          ...(verification ? { verification } : {}),
          ...(payload.challenge !== undefined
            ? { challenge: payload.challenge as Challenge | null }
            : {}),
          ...(payload.attestation !== undefined
            ? { attestation: payload.attestation as Attestation | null }
            : {}),
          ...(payload.voice !== undefined ? { voice: payload.voice as Voice | null } : {}),
          ...(payload.scan !== undefined ? { scan: payload.scan as Scan | null } : {}),
          ...(error ? { error } : {}),
        };

        const stop = await onEvent(event);
        if (typeof stop === 'boolean') return stop;
        if (event.type === 'complete' || event.type === 'blocked' || event.type === 'error') {
          return true;
        }
        return Boolean(verification && TERMINAL_STAGES.has(verification.stage));
      },
      options?.userAddress ? { userAddress: options.userAddress } : undefined,
    );
  } catch (err) {
    if (signal.aborted) return;
    throw new Error(sanitizeError(err, 'Could not follow voice verification.'));
  }
}

export interface ChallengeResult {
  voice?: Voice;
  verification?: Verification;
  band?: 'pass' | 'borderline' | 'fail';
  remainingAttempts?: number;
  challenge?: Challenge | null;
  error?: string;
}

export async function submitLiveChallenge(
  id: string,
  wavBlob: Blob,
  options?: { filename?: string; userAddress?: string; signal?: AbortSignal },
): Promise<ChallengeResult> {
  const form = new FormData();
  form.append('file', wavBlob, options?.filename ?? 'challenge.wav');

  const res = await api.fetch(`/api/voices/verify/${encodeURIComponent(id)}/live`, {
    method: 'POST',
    body: form,
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }

  const verification =
    data && typeof data.verification === 'object' && data.verification !== null
      ? sanitizeVerification(data.verification as Verification)
      : undefined;

  if (!res.ok) {
    if (
      (res.status === 409 || res.status === 422) &&
      data &&
      (typeof data.band === 'string' || verification)
    ) {
      return {
        ...(verification ? { verification } : {}),
        ...(typeof data.band === 'string'
          ? { band: data.band as ChallengeResult['band'] }
          : {}),
        ...(typeof data.remainingAttempts === 'number'
          ? { remainingAttempts: data.remainingAttempts }
          : {}),
        ...(data.challenge !== undefined
          ? { challenge: data.challenge as Challenge | null }
          : {}),
        ...(typeof data.error === 'string'
          ? { error: sanitizeError(data.error, 'Voice verification did not match.') }
          : {}),
      };
    }
    throw buildError(
      sanitizeError(data?.error, 'Could not verify live recording.'),
      res.status,
      data,
    );
  }

  return {
    ...(data?.voice && typeof data.voice === 'object' ? { voice: data.voice as Voice } : {}),
    ...(verification ? { verification } : {}),
    ...(typeof data?.band === 'string' ? { band: data.band as ChallengeResult['band'] } : {}),
    ...(typeof data?.remainingAttempts === 'number'
      ? { remainingAttempts: data.remainingAttempts }
      : {}),
    ...(data?.challenge !== undefined
      ? { challenge: data.challenge as Challenge | null }
      : {}),
    ...(typeof data?.error === 'string'
      ? { error: sanitizeError(data.error, 'Voice verification did not match.') }
      : {}),
  };
}

export interface AttestInput {
  address: string;
  signature: string;
  message: string;
  userAddress?: string;
  signal?: AbortSignal;
}

export interface AttestResult {
  voice: Voice;
  attestationId: string;
}

export async function attestVoice(id: string, input: AttestInput): Promise<AttestResult> {
  const res = await api.fetch(`/api/voices/verify/${encodeURIComponent(id)}/attest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    userAddress: input.userAddress ?? input.address,
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      address: input.address,
      signature: input.signature,
      message: input.message,
    }),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }
  if (!res.ok || !data?.voice || typeof data.voice !== 'object') {
    throw buildError(
      sanitizeError(data?.error, 'Could not record signed confirmation.'),
      res.status,
      data,
    );
  }

  return {
    voice: data.voice as Voice,
    attestationId: typeof data.attestationId === 'string' ? data.attestationId : '',
  };
}

export async function deleteVoice(
  id: string,
  options?: { userAddress?: string; signal?: AbortSignal },
): Promise<{ ok: true; id: string; revocationId?: string }> {
  const res = await api.fetch(`/api/voices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...(options?.userAddress ? { userAddress: options.userAddress } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const data =
    res.status === 204
      ? null
      : ((await res.json().catch(() => null)) as Record<string, unknown> | null);

  if (!res.ok) {
    throw buildError(
      sanitizeError(data?.error, 'Could not delete voice.'),
      res.status,
      data,
    );
  }

  return {
    ok: true,
    id,
    ...(typeof data?.revocationId === 'string' ? { revocationId: data.revocationId } : {}),
  };
}

export interface SaveInput {
  songId: string;
  creator: string;
  name?: string;
  signal?: AbortSignal;
}

export interface SaveResult {
  voice: Voice;
  existing?: boolean;
}

export async function saveSongVoice(input: SaveInput): Promise<SaveResult> {
  const res = await api.fetch('/api/voices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    userAddress: input.creator,
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      songId: input.songId,
      creator: input.creator,
      ...(input.name && input.name.trim() ? { name: input.name.trim() } : {}),
    }),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }
  if (!res.ok || !data?.voice || typeof data.voice !== 'object') {
    throw buildError(
      sanitizeError(data?.error, 'Could not save voice from song.'),
      res.status,
      data,
    );
  }

  return {
    voice: data.voice as Voice,
    ...(typeof data.existing === 'boolean' ? { existing: data.existing } : {}),
  };
}

export interface TrainInput {
  songIds?: string[];
  clipUrls?: string[];
  denoise?: boolean;
  targetEpochs?: number;
  userAddress?: string;
  signal?: AbortSignal;
}

export interface TrainResult {
  success: true;
  voice: Voice;
  jobId: string;
  executionName?: string;
}

export async function trainVoice(id: string, input: TrainInput = {}): Promise<TrainResult> {
  const res = await api.fetch(`/api/voices/${encodeURIComponent(id)}/train`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(input.userAddress ? { userAddress: input.userAddress } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      ...(input.songIds && input.songIds.length > 0 ? { songIds: input.songIds } : {}),
      ...(input.clipUrls && input.clipUrls.length > 0 ? { clipUrls: input.clipUrls } : {}),
      ...(input.denoise !== undefined ? { denoise: input.denoise } : {}),
      ...(input.targetEpochs !== undefined ? { targetEpochs: input.targetEpochs } : {}),
    }),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }
  if (!res.ok || !data?.voice || typeof data.voice !== 'object') {
    throw buildError(
      sanitizeError(data?.error, 'Could not start voice refinement.'),
      res.status,
      data,
    );
  }

  return {
    success: true,
    voice: data.voice as Voice,
    jobId: typeof data.jobId === 'string' ? data.jobId : '',
    ...(typeof data.executionName === 'string' ? { executionName: data.executionName } : {}),
  };
}

export interface CaptureInput {
  songId: string;
  trackId?: string;
  sourceTakeId?: string;
  srcAudioUrl?: string;
  startSec: number;
  endSec: number;
  name: string;
  mode: VoiceDelivery;
  originMode?: 'self' | 'other';
  biometricConsent?: boolean;
  userAddress?: string;
  signal?: AbortSignal;
}

export type CaptureResult =
  | {
      requiresVerification: false;
      voice: Voice;
      jobId?: string;
      executionName?: string;
    }
  | {
      requiresVerification: true;
      clipUrl?: string;
      verification?: Verification;
      challenge?: Challenge | null;
      attestation?: Attestation | null;
      scan?: Scan | null;
      error?: string;
    };

export async function captureEditorVoice(input: CaptureInput): Promise<CaptureResult> {
  const res = await api.fetch('/api/editing/voice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(input.userAddress ? { userAddress: input.userAddress } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    body: JSON.stringify({
      songId: input.songId,
      ...(input.trackId ? { trackId: input.trackId } : {}),
      ...(input.sourceTakeId ? { sourceTakeId: input.sourceTakeId } : {}),
      ...(input.srcAudioUrl ? { srcAudioUrl: input.srcAudioUrl } : {}),
      startSec: input.startSec,
      endSec: input.endSec,
      name: input.name.trim(),
      mode: input.mode,
      ...(input.originMode ? { originMode: input.originMode } : {}),
      ...(input.biometricConsent !== undefined ? { biometricConsent: input.biometricConsent } : {}),
    }),
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 402) {
    throw new UnpaidError(sanitizeError(data?.error, 'Payment required'));
  }

  const verification =
    data && typeof data.verification === 'object' && data.verification !== null
      ? sanitizeVerification(data.verification as Verification)
      : undefined;

  if (!res.ok) {
    if ((res.status === 409 || res.status === 422) && verification) {
      return {
        requiresVerification: true,
        ...(typeof data?.clipUrl === 'string' ? { clipUrl: data.clipUrl } : {}),
        verification,
        challenge: (data?.challenge as Challenge | null | undefined) ?? verification.challenge ?? null,
        attestation:
          (data?.attestation as Attestation | null | undefined) ?? verification.attestation ?? null,
        scan: (data?.scan as Scan | null | undefined) ?? null,
        ...(typeof data?.error === 'string'
          ? { error: sanitizeError(data.error, 'Voice cannot be cloned.') }
          : {}),
      };
    }
    throw buildError(
      sanitizeError(data?.error, 'Could not capture voice from selection.'),
      res.status,
      data,
    );
  }

  if (data?.requiresVerification === false && data.voice && typeof data.voice === 'object') {
    return {
      requiresVerification: false,
      voice: data.voice as Voice,
      ...(typeof data.jobId === 'string' ? { jobId: data.jobId } : {}),
      ...(typeof data.executionName === 'string' ? { executionName: data.executionName } : {}),
    };
  }

  return {
    requiresVerification: true,
    ...(typeof data?.clipUrl === 'string' ? { clipUrl: data.clipUrl } : {}),
    ...(verification ? { verification } : {}),
    challenge: (data?.challenge as Challenge | null | undefined) ?? verification?.challenge ?? null,
    attestation:
      (data?.attestation as Attestation | null | undefined) ?? verification?.attestation ?? null,
    scan: (data?.scan as Scan | null | undefined) ?? null,
    ...(typeof data?.error === 'string'
      ? { error: sanitizeError(data.error, 'Voice ownership verification required.') }
      : {}),
  };
}
