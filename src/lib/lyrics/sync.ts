import type { AlignedLine, AlignedWord } from './api';

export interface LineSyncOptions {
  leadIn?: number;
  tailOut?: number;
  latestLead?: number;
  fallbackToLatest?: boolean;
  skipTags?: boolean;
}

export function findActiveLine(
  lines: readonly AlignedLine[],
  timeSec: number,
  options: LineSyncOptions = {},
): number {
  if (lines.length === 0) return -1;
  const {
    leadIn = 0,
    tailOut = 0.15,
    latestLead = 0.15,
    fallbackToLatest = false,
    skipTags = false,
  } = options;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skipTags && line.isTag) continue;
    if (
      line.start !== null &&
      line.end !== null &&
      timeSec >= line.start - leadIn &&
      timeSec <= line.end + tailOut
    ) {
      return i;
    }
  }

  if (!fallbackToLatest) return -1;

  let latest = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skipTags && line.isTag) continue;
    if (line.start !== null && line.start <= timeSec + latestLead) {
      latest = i;
    }
  }
  return latest;
}

export type WordPhase = 'upcoming' | 'active' | 'past';

export function wordPhase(
  word: AlignedWord,
  timeSec: number,
  options: { leadIn?: number; tailOut?: number } = {},
): WordPhase {
  const { leadIn = 0, tailOut = 0.08 } = options;
  if (timeSec >= word.start - leadIn && timeSec <= word.end + tailOut) {
    return 'active';
  }
  if (timeSec > word.end + tailOut) {
    return 'past';
  }
  return 'upcoming';
}
