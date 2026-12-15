import type { Options, QualityTier } from '@/hooks/use-options';
import type { Task } from '@/lib/schema';

export const DEMUCS_STEMS: ReadonlySet<string> = new Set([
  'all',
  'vocals',
  'drums',
  'bass',
  'other',
  'instrumental',
]);

export interface SeparableExtractInput {
  hasSubRegion?: boolean;
  stemType?: string | null;
}

export function isSeparableExtract({ hasSubRegion, stemType }: SeparableExtractInput): boolean {
  if (hasSubRegion) return false;
  const normalized = typeof stemType === 'string' ? stemType.trim().toLowerCase() : '';
  if (!normalized) return true;
  return DEMUCS_STEMS.has(normalized);
}

function normalizeQualityTier(value: unknown): QualityTier | null {
  if (typeof value !== 'string') return null;
  const lo = value.trim().toLowerCase();
  if (lo === 'fast' || lo === 'balanced' || lo === 'master') return lo;
  return null;
}

export function resolveEffectiveTier(
  qualityTier?: string | null,
  selectedQuality?: string | null,
  options?: Options['editing'],
): QualityTier {
  const explicit = normalizeQualityTier(qualityTier);
  if (explicit) return explicit;

  const model = typeof selectedQuality === 'string' ? selectedQuality.trim().toLowerCase() : '';
  if (model && options?.tiers) {
    if (options.tiers.fast?.model?.toLowerCase() === model) return 'fast';
    if (options.tiers.balanced?.model?.toLowerCase() === model) return 'balanced';
    if (options.tiers.master?.model?.toLowerCase() === model) return 'master';
  }
  if (model === 'turbo') return 'fast';
  if (model === 'sft') return 'master';
  return 'balanced';
}