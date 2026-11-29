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