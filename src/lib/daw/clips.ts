import type { DAWClip } from './store';

export interface ClipboardSegment {
  sourceTrackId: string;
  duration: number;
  clips: Array<Omit<DAWClip, 'buffer'>>;
}

export interface SilenceGap {
  start: number;
  end: number;
}

const EPS = 0.005;
const MIN_CLIP_DUR = 0.02;

let clipUidCounter = 0;

function nextClipId(baseId: string, tag: string): string {
  clipUidCounter += 1;
  const stem = baseId.split('__')[0] || 'clip';
  return `${stem}__${tag}_${Date.now().toString(36)}_${clipUidCounter}`;
}

export function stripClipBuffer(clip: DAWClip): Omit<DAWClip, 'buffer'> {
  const { buffer: _buffer, peaks: _peaks, ...rest } = clip;
  return {
    ...rest,
    ...(rest.sculpt ? { sculpt: structuredClone(rest.sculpt) } : {}),
  };
}

/**
 * Non-destructively removes the timeline region [start, end] from a track's clips,
 * splitting any spanning clip into left and right pieces with adjusted source offsets
 * so a genuine silence hole remains in [start, end].
 */
export function carveClips(clips: DAWClip[], rawStart: number, rawEnd: number): DAWClip[] {
  const start = Math.max(0, Math.min(rawStart, rawEnd));
  const end = Math.max(rawStart, rawEnd);
  if (end - start < EPS || clips.length === 0) {
    return clips.map((c) => ({ ...c }));
  }

  const next: DAWClip[] = [];

  for (const clip of clips) {
    const cStart = Math.max(0, clip.startTime || 0);
    const cDur = Math.max(0, clip.duration || 0);
    const cEnd = cStart + cDur;
    const baseOffset = Math.max(0, clip.offset || 0);

    // Completely outside [start, end]
    if (cEnd <= start + EPS || cStart >= end - EPS) {
      next.push({ ...clip });
      continue;
    }

    // Completely inside [start, end] -> removed (leaves silence hole)
    if (cStart >= start - EPS && cEnd <= end + EPS) {
      continue;
    }

    // Left surviving fragment before hole
    if (cStart < start - EPS) {
      const leftDur = Number((start - cStart).toFixed(4));
      if (leftDur >= MIN_CLIP_DUR) {
        next.push({
          ...stripClipBuffer(clip),
          id: nextClipId(clip.id, 'L'),
          startTime: Number(cStart.toFixed(4)),
          offset: Number(baseOffset.toFixed(4)),
          duration: leftDur,
        });
      }
    }

    // Right surviving fragment after hole
    if (cEnd > end + EPS) {
      const trimDelta = end - cStart;
      const rightDur = Number((cEnd - end).toFixed(4));
      if (rightDur >= MIN_CLIP_DUR) {
        next.push({
          ...stripClipBuffer(clip),
          id: nextClipId(clip.id, 'R'),
          startTime: Number(end.toFixed(4)),
          offset: Number((baseOffset + trimDelta).toFixed(4)),
          duration: rightDur,
        });
      }
    }
  }

  return next.sort((a, b) => a.startTime - b.startTime);
}

/**
 * Extracts all audio slices intersecting [start, end] rebased to t = 0
 * for non-destructive clipboard copy/cut operations.
 */
export function copyClipsInRange(
  sourceTrackId: string,
  clips: DAWClip[],
  rawStart: number,
  rawEnd: number,
): ClipboardSegment | null {
  const start = Math.max(0, Math.min(rawStart, rawEnd));
  const end = Math.max(rawStart, rawEnd);
  const span = Number((end - start).toFixed(4));
  if (span < MIN_CLIP_DUR) return null;

  const extracted: Array<Omit<DAWClip, 'buffer'>> = [];

  for (const clip of clips) {
    const cStart = Math.max(0, clip.startTime || 0);
    const cEnd = cStart + Math.max(0, clip.duration || 0);
    const overlapStart = Math.max(start, cStart);
    const overlapEnd = Math.min(end, cEnd);
    const overlapDur = Number((overlapEnd - overlapStart).toFixed(4));
    if (overlapDur < MIN_CLIP_DUR) continue;

    const baseOffset = Math.max(0, clip.offset || 0);
    const offsetDelta = overlapStart - cStart;
    extracted.push({
      ...stripClipBuffer(clip),
      id: nextClipId(clip.id, 'C'),
      startTime: Number((overlapStart - start).toFixed(4)),
      offset: Number((baseOffset + offsetDelta).toFixed(4)),
      duration: overlapDur,
    });
  }

  if (extracted.length === 0) return null;
  extracted.sort((a, b) => a.startTime - b.startTime);
  return {
    sourceTrackId,
    duration: span,
    clips: extracted,
  };
}

/**
 * Builds overlay clips positioned at targetTime for non-destructive layering on top.
 */
export function buildPastedLayerClips(
  clipboard: ClipboardSegment,
  targetTime: number,
): DAWClip[] {
  const safeTarget = Math.max(0, Number(targetTime.toFixed(4)));
  return clipboard.clips.map((clip) => {
    const start = Number((safeTarget + clip.startTime).toFixed(4));
    return {
      ...stripClipBuffer(clip as DAWClip),
      id: nextClipId(clip.id, 'P'),
      startTime: start,
      origin: start,
      offset: Number(clip.offset.toFixed(4)),
      duration: Number(clip.duration.toFixed(4)),
    };
  });
}

/**
 * Pastes a clipboard segment at targetTime. Defaults to non-destructive overlay (layering on top
 * without removing underlying clips); pass overwrite = true only for explicit destructive splice.
 */
export function pasteClipsAt(
  existingClips: DAWClip[],
  clipboard: ClipboardSegment,
  targetTime: number,
  overwrite = false,
): DAWClip[] {
  const safeTarget = Math.max(0, Number(targetTime.toFixed(4)));
  const pasteEnd = Number((safeTarget + clipboard.duration).toFixed(4));
  const base = overwrite
    ? carveClips(existingClips, safeTarget, pasteEnd)
    : existingClips.map((c) => ({ ...c }));

  const pasted = buildPastedLayerClips(clipboard, safeTarget);

  return [...base, ...pasted].sort((a, b) => a.startTime - b.startTime);
}

/**
 * Computes empty silence-hole intervals across [0, totalDuration] where no clip exists.
 */
export function computeSilenceGaps(
  clips: Array<{ startTime: number; duration: number }>,
  totalDuration: number,
): SilenceGap[] {
  if (!(totalDuration > 0)) return [];
  if (clips.length === 0) {
    return [{ start: 0, end: totalDuration }];
  }

  const intervals = clips
    .filter((c) => Number.isFinite(c.startTime) && Number.isFinite(c.duration) && c.duration > 0)
    .map((c) => ({
      start: Math.max(0, c.startTime),
      end: Math.min(totalDuration, c.startTime + c.duration),
    }))
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start);

  if (intervals.length === 0) {
    return [{ start: 0, end: totalDuration }];
  }

  const merged: SilenceGap[] = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end + EPS) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ ...iv });
    }
  }

  const gaps: SilenceGap[] = [];
  let cursor = 0;
  for (const iv of merged) {
    if (iv.start - cursor > 0.04) {
      gaps.push({ start: cursor, end: iv.start });
    }
    cursor = Math.max(cursor, iv.end);
  }
  if (totalDuration - cursor > 0.04) {
    gaps.push({ start: cursor, end: totalDuration });
  }
  return gaps;
}
