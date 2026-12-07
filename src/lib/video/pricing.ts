import type { Plan, Shot } from './types';

export const VIDEO_COSTS = {
  conceptsAll: 5,
  conceptsSingle: 2,
  storyboard: 2,
  sketchUnit: 0.5,
  renderPerMin: 50,
  assemble: 5,
  upscale: 5,
  assembleUpscale: 10,
} as const;

export function formatCr(cr: number): string {
  if (!Number.isFinite(cr) || cr <= 0) return '0 CR';
  const rounded = Math.round(cr * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '');
  return `${text} CR`;
}

export function estimateDurationCr(durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  const durationMs = Math.max(1, Math.ceil(durationSec * 1000));
  const atomics = Math.floor((500_000 * durationMs + 59_999) / 60_000);
  return atomics / 10_000;
}

export function estimateShotsCr(shots: Shot[]): number {
  const totalSec = shots.reduce((sum, sh) => sum + Math.max(0.4, sh.endSec - sh.startSec), 0);
  return estimateDurationCr(totalSec);
}

export function estimateSketchChoice(plan: Plan | null): {
  unsketchedCount: number;
  halfCount: number;
  allCr: number;
  halfCr: number;
} {
  if (!plan) return { unsketchedCount: 0, halfCount: 0, allCr: 0, halfCr: 0 };
  const unsketchedCount = plan.sections.reduce(
    (sum, sec) => sum + sec.shots.filter((sh) => !sh.startFrame?.url).length,
    0,
  );
  const halfCount = Math.ceil(unsketchedCount / 2);
  return {
    unsketchedCount,
    halfCount,
    allCr: unsketchedCount * VIDEO_COSTS.sketchUnit,
    halfCr: halfCount * VIDEO_COSTS.sketchUnit,
  };
}
