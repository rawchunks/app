import type { Options, QualityTier } from '@/hooks/use-options';
import type { Task } from '@/lib/schema';

export const DEMUCS_STEMS: ReadonlySet<string> = new Set([
  'all',
  'vocals',
  'drums',
  'bass',
  'guitar',
  'piano',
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

export interface EditCreditsInput {
  task: Task;
  options?: Options['editing'];
  parameters?: Record<string, unknown>;
  selectedQuality?: string | null;
  stemType?: string | null;
  hasSubRegion?: boolean;
  remixMode?: string | null;
  qualityTier?: string | null;
  takesCount?: number | null;
}

function positiveCredits(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function resolveBatchSize(
  takesCount: number | null | undefined,
  parameters?: Record<string, unknown>,
): number {
  const raw = Number(takesCount ?? parameters?.batchSize ?? parameters?.variations ?? 1);
  return Number.isFinite(raw) ? Math.max(1, Math.min(2, Math.round(raw))) : 1;
}

export function resolveEditCredits({
  task,
  options,
  parameters,
  selectedQuality,
  stemType,
  hasSubRegion,
  remixMode,
  qualityTier,
  takesCount,
}: EditCreditsInput): number | null {
  if (!options) return null;

  const rawQualityTier =
    typeof qualityTier === 'string'
      ? qualityTier
      : typeof parameters?.qualityTier === 'string'
        ? parameters.qualityTier
        : undefined;
  const batchSize = resolveBatchSize(takesCount, parameters);

  if (task === 'extract') {
    const isolateMode =
      typeof parameters?.isolateMode === 'string' ? parameters.isolateMode.trim().toLowerCase() : '';

    if (isolateMode === '6stem') {
      const separatorMode =
        typeof parameters?.separatorMode === 'string' && parameters.separatorMode.trim()
          ? parameters.separatorMode.trim().toLowerCase()
          : '6stem';
      const separatorModes = options.separatorModes as
        | ReadonlyArray<{ id: string; credits?: number }>
        | undefined;
      const modeEntry = separatorModes?.find((m) => m.id.toLowerCase() === separatorMode);
      return positiveCredits(modeEntry?.credits);
    }

    const resolvedStem =
      typeof stemType === 'string'
        ? stemType
        : typeof parameters?.stemType === 'string'
          ? parameters.stemType
          : typeof parameters?.trackName === 'string'
            ? parameters.trackName
            : undefined;

    if (isSeparableExtract({ hasSubRegion, stemType: resolvedStem })) {
      const extractTask = options.tasks?.find((t) => t.id === 'extract');
      return positiveCredits(extractTask?.credits);
    }

    const explicitTier = normalizeQualityTier(rawQualityTier);
    const normalizedModel =
      typeof selectedQuality === 'string' ? selectedQuality.trim().toLowerCase() : '';
    const extractTier: QualityTier =
      explicitTier !== null
        ? explicitTier === 'master'
          ? 'master'
          : 'balanced'
        : normalizedModel === 'sft'
          ? 'master'
          : 'balanced';
    const unit = positiveCredits(options.tiers?.[extractTier]?.credits);
    return unit !== null ? unit * batchSize : null;
  }

  const effectiveRemixMode = (
    typeof remixMode === 'string'
      ? remixMode
      : typeof parameters?.remixMode === 'string'
        ? parameters.remixMode
        : ''
  )
    .trim()
    .toLowerCase();

  if (task === 'remix' && effectiveRemixMode === 'voice') {
    return positiveCredits(options.voice?.swapCredits);
  }

  const effectiveTier = resolveEffectiveTier(rawQualityTier, selectedQuality, options);
  const unit = positiveCredits(options.tiers?.[effectiveTier]?.credits);
  return unit !== null ? unit * batchSize : null;
}

export function resolveComposerCredits(options?: Options['editing']): number | null {
  return positiveCredits(options?.composer?.credits);
}
