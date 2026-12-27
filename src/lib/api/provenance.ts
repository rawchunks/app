import { api } from './client';
import { sanitizeUiError } from './errors';

export const PROVENANCE_SIDECAR_EXT = '.c2pa';
export const PROVENANCE_SIDECAR_ACCEPT = '.c2pa,application/c2pa';
export const PROVENANCE_ROOT_CERT_PATH = '/.well-known/c2pa.pem';

export function isProvenanceSidecarFile(filename: string): boolean {
  return filename.trim().toLowerCase().endsWith(PROVENANCE_SIDECAR_EXT);
}

export function defaultSidecarFilename(baseFilename: string): string {
  return `${baseFilename}${PROVENANCE_SIDECAR_EXT}`;
}

export type ProvenanceOrigin = 'human' | 'composite' | 'ai';
export type ManifestMode = 'embedded' | 'sidecar' | 'none';

export interface ProvenanceRegion {
  startSec?: number;
  endSec?: number;
  start?: number;
  end?: number;
  description?: string;
  label?: string;
  role?: string;
  origin?: ProvenanceOrigin;
  digitalSourceType?: string;
}

export interface VerifyReport {
  verified: boolean;
  hasManifest: boolean;
  mode: ManifestMode;
  songId: string | null;
  takeId: string | null;
  voiceId: string | null;
  origin: string | null;
  attestationId: string | null;
  watermarkCode: number | null;
  watermarkDetected: boolean;
  watermarkProbability: number | null;
  activeLabel: string | null;
  claimGenerator: string | null;
  digitalSourceType: string | null;
  specVersion: string | null;
  merkleRoot: string | null;
  ingredientCount: number;
  softBindingAlg: string | null;
  regionsOfInterest: ProvenanceRegion[];
  validationCodes: string[];
  sha256: string | null;
  mimeType: string | null;
}

export interface SongProvenanceIngredient {
  id: string;
  title: string;
  role: 'vocals' | 'instrumentation' | 'composition' | 'postProduction' | string;
  kind: string;
  origin: ProvenanceOrigin;
  digitalSourceType: string;
  blobHash?: string | null;
  format?: string;
  watermarkCode?: number | null;
  model?: string | null;
}

export interface SongProvenanceRecord {
  '@context'?: string | Record<string, unknown>;
  schema: string;
  ernVersion: string;
  c2paSpecVersion: string;
  verified: boolean;
  generatedAt: string;
  songId: string;
  title: string;
  creator: string;
  branch: { id: string; name: string } | null;
  snapshot: { id: string; merkleRoot: string; provenance: string; createdAt: string } | null;
  classification: ProvenanceOrigin;
  c2paDigitalSourceType: string;
  aiDisclosure: {
    containsAi: boolean;
    vocals: string;
    instrumentation: string;
    composition: string;
    postProduction: string;
    modelLineageClass?: string | null;
    humanCoverageRatio?: number | null;
    aiCoverageRatio?: number | null;
  };
  regionsOfInterest?: ProvenanceRegion[];
  c2paActions?: Array<Record<string, unknown>>;
  ingredients: SongProvenanceIngredient[];
  softBinding: { algorithm: string; boundStemCount: number } | null;
  rootCertUrl?: string;
  c2paManifestId?: string;
}

export interface SignedExportResult {
  blob: Blob;
  mode: 'embedded' | 'sidecar';
  signed: boolean;
  sha256: string | null;
  manifestBytes: number;
  digitalSourceType: string | null;
  sidecarFilename: string | null;
  extension?: string | null;
}

export async function verifyProvenanceFile(
  file: File,
  sidecar?: File | null,
  signal?: AbortSignal,
): Promise<VerifyReport> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (sidecar) {
    form.append('sidecar', sidecar, sidecar.name);
  }
  const res = await api.fetch('/api/provenance/verify', {
    method: 'POST',
    body: form,
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<VerifyReport> & { error?: string };
  if (!res.ok) {
    throw new Error(sanitizeUiError(data.error, 'Verification request failed'));
  }
  return {
    verified: Boolean(data.verified),
    hasManifest: Boolean(data.hasManifest),
    mode:
      data.mode === 'embedded' || data.mode === 'sidecar' ? data.mode : 'none',
    songId: typeof data.songId === 'string' ? data.songId : null,
    takeId: typeof data.takeId === 'string' ? data.takeId : null,
    voiceId: typeof data.voiceId === 'string' ? data.voiceId : null,
    origin: typeof data.origin === 'string' ? data.origin : null,
    attestationId: typeof data.attestationId === 'string' ? data.attestationId : null,
    watermarkCode: typeof data.watermarkCode === 'number' && Number.isFinite(data.watermarkCode) ? data.watermarkCode : null,
    watermarkDetected:
      Boolean(data.watermarkDetected) ||
      (typeof data.watermarkCode === 'number' && Number.isFinite(data.watermarkCode)),
    watermarkProbability:
      typeof data.watermarkProbability === 'number' && Number.isFinite(data.watermarkProbability)
        ? data.watermarkProbability
        : null,
    activeLabel: typeof data.activeLabel === 'string' ? data.activeLabel : null,
    claimGenerator: typeof data.claimGenerator === 'string' ? data.claimGenerator : null,
    digitalSourceType: typeof data.digitalSourceType === 'string' ? data.digitalSourceType : null,
    specVersion: typeof data.specVersion === 'string' ? data.specVersion : null,
    merkleRoot: typeof data.merkleRoot === 'string' ? data.merkleRoot : null,
    ingredientCount: typeof data.ingredientCount === 'number' && Number.isFinite(data.ingredientCount) ? data.ingredientCount : 0,
    softBindingAlg: typeof data.softBindingAlg === 'string' ? data.softBindingAlg : null,
    regionsOfInterest: Array.isArray(data.regionsOfInterest) ? data.regionsOfInterest : [],
    validationCodes: Array.isArray(data.validationCodes) ? data.validationCodes.map(String) : [],
    sha256: typeof data.sha256 === 'string' ? data.sha256 : null,
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : null,
  };
}

export async function fetchSongProvenance(
  songId: string,
  format: 'json' | 'jsonld',
  signal?: AbortSignal,
): Promise<SongProvenanceRecord | null>;
export async function fetchSongProvenance(
  songId: string,
  format: 'xml',
  signal?: AbortSignal,
): Promise<string | null>;
export async function fetchSongProvenance(
  songId: string,
  format: 'json' | 'xml' | 'jsonld' = 'json',
  signal?: AbortSignal,
): Promise<SongProvenanceRecord | string | null> {
  const params = new URLSearchParams({ format });
  const res = await api.fetch(
    `/api/provenance/${encodeURIComponent(songId)}?${params.toString()}`,
    {
      method: 'GET',
      ...(signal ? { signal } : {}),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(sanitizeUiError(err.error, 'Provenance record unavailable'));
  }
  if (format === 'xml') {
    return res.text();
  }
  return (await res.json()) as SongProvenanceRecord;
}

export async function signExportAudio(opts: {
  songId: string;
  file?: Blob;
  filename?: string;
  blobHash?: string;
  sourceUrl?: string;
  title?: string;
  format?: string;
  mode?: 'auto' | 'embedded' | 'sidecar';
  signal?: AbortSignal;
}): Promise<SignedExportResult> {
  let res: Response;
  if (opts.file) {
    const form = new FormData();
    form.append('songId', opts.songId);
    if (opts.title?.trim()) form.append('title', opts.title.trim());
    if (opts.format?.trim()) form.append('format', opts.format.trim());
    form.append('mode', opts.mode ?? 'auto');
    form.append('file', opts.file, opts.filename || 'release.wav');
    res = await api.fetch('/api/editing/export/sign', {
      method: 'POST',
      headers: { 'x-song-id': opts.songId },
      body: form,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } else {
    res = await api.fetch('/api/editing/export/sign', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-song-id': opts.songId,
      },
      body: JSON.stringify({
        songId: opts.songId,
        ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
        ...(opts.format?.trim() ? { format: opts.format.trim() } : {}),
        ...(opts.blobHash?.trim() ? { blobHash: opts.blobHash.trim() } : {}),
        ...(opts.sourceUrl?.trim() ? { sourceUrl: opts.sourceUrl.trim() } : {}),
        mode: opts.mode ?? 'auto',
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      sanitizeUiError(err.error, 'Release signing is currently unavailable — export aborted'),
    );
  }

  const modeHeader = (res.headers.get('x-provenance-mode') || '').trim().toLowerCase();
  const mode: 'embedded' | 'sidecar' = modeHeader === 'sidecar' ? 'sidecar' : 'embedded';
  const signedHeader = (res.headers.get('x-provenance-signed') || '').trim().toLowerCase();
  const signed = signedHeader !== 'false';
  if (!signed) {
    throw new Error('Release signing did not produce a valid signature');
  }

  const manifestBytesRaw = Number(res.headers.get('x-provenance-manifest-bytes'));
  const blob = await res.blob();

  const rawExt = (res.headers.get('x-provenance-extension') || '').trim().replace(/^\./, '').toLowerCase();

  return {
    blob,
    mode,
    signed,
    sha256: res.headers.get('x-provenance-sha256'),
    manifestBytes: Number.isFinite(manifestBytesRaw) ? manifestBytesRaw : 0,
    digitalSourceType: res.headers.get('x-provenance-digital-source-type'),
    sidecarFilename: res.headers.get('x-provenance-sidecar-filename'),
    extension: rawExt || null,
  };
}
