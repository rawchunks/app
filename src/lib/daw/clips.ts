import type {
  ClipboardSegment,
  CompRange,
  DAWClip,
  DAWTrack,
  FadeCurve,
  SilenceGap,
  TakeLane,
  WarpMarker,
} from './types';

export interface CrossfadeRegion {
  leftClipId: string;
  rightClipId: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

const EPS = 0.005;
const MIN_CLIP_DUR = 0.02;

let clipUidCounter = 0;
let warpUidCounter = 0;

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
    ...(rest.warpMarkers ? { warpMarkers: rest.warpMarkers.map((m) => ({ ...m })) } : {}),
    ...(rest.pitchBlobs ? { pitchBlobs: rest.pitchBlobs.map((b) => ({ ...b })) } : {}),
  };
}

/**
 * Clamps fadeIn and fadeOut durations so neither is negative and their sum never exceeds clip duration.
 */
export function clampClipFades(
  duration: number,
  fadeIn = 0,
  fadeOut = 0,
): { fadeIn: number; fadeOut: number } {
  const dur = Math.max(0, Number.isFinite(duration) ? duration : 0);
  let fi = Math.max(0, Number.isFinite(fadeIn) ? fadeIn : 0);
  let fo = Math.max(0, Number.isFinite(fadeOut) ? fadeOut : 0);
  const sum = fi + fo;
  if (dur > 0 && sum > dur) {
    const scale = dur / sum;
    fi *= scale;
    fo *= scale;
  } else if (dur <= 0) {
    fi = 0;
    fo = 0;
  }
  return {
    fadeIn: Number(fi.toFixed(4)),
    fadeOut: Number(fo.toFixed(4)),
  };
}

/**
 * Evaluates normalized fade envelope gain in [0, 1] at position t in [0, 1].
 * Matches Rust `clip.rs` 2-parameter S-curve (`shape ∈ [-1, 1]`, `bend ∈ [0, 1]`):
 * `tCurved = t^(2^(-shape * 2))`, blended with smoothstep `3t² - 2t³` by `bend`.
 */
export function evaluateFadeGain(
  normPos: number,
  curve: FadeCurve = 'equalPower',
  isFadeOut = false,
  shape = 0,
  bend = 0,
): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(normPos) ? normPos : 0));
  const t = isFadeOut ? 1 - clamped : clamped;
  const safeShape = Number.isFinite(shape) ? Math.max(-1, Math.min(1, shape)) : 0;
  const safeBend = Number.isFinite(bend) ? Math.max(0, Math.min(1, bend)) : 0;

  if (Math.abs(safeShape) > 1e-6 || safeBend > 1e-6) {
    const exp = Math.pow(2, -safeShape * 2);
    const tCurved = t <= 0 ? 0 : t >= 1 ? 1 : Math.pow(t, exp);
    const smooth = tCurved * tCurved * (3 - 2 * tCurved);
    const shaped = tCurved * (1 - safeBend) + smooth * safeBend;
    if (curve === 'equalPower') {
      return Math.sin(shaped * Math.PI * 0.5);
    }
    return shaped;
  }

  switch (curve) {
    case 'linear':
      return t;
    case 'exp':
      return t * t;
    case 'log':
      return Math.sqrt(t);
    case 'equalPower':
    default:
      return Math.sin(t * Math.PI * 0.5);
  }
}

/**
 * Detects overlapping adjacent clips on the same lane and computes automatic
 * equal-power crossfade overlap intervals `[startSec, endSec]`.
 */
export function computeAutoCrossfades(clips: readonly DAWClip[]): CrossfadeRegion[] {
  const active = clips
    .filter((c) => !c.muted && Number.isFinite(c.startTime) && Number.isFinite(c.duration) && c.duration > EPS)
    .slice()
    .sort((a, b) => a.startTime - b.startTime || a.duration - b.duration);

  const regions: CrossfadeRegion[] = [];
  for (let i = 0; i < active.length - 1; i++) {
    const left = active[i];
    const right = active[i + 1];
    const leftEnd = left.startTime + left.duration;
    const overlapStart = right.startTime;
    const overlapEnd = Math.min(leftEnd, right.startTime + right.duration);
    const durationSec = overlapEnd - overlapStart;
    if (durationSec > EPS) {
      regions.push({
        leftClipId: left.id,
        rightClipId: right.id,
        startSec: Number(overlapStart.toFixed(4)),
        endSec: Number(overlapEnd.toFixed(4)),
        durationSec: Number(durationSec.toFixed(4)),
      });
    }
  }
  return regions;
}

function buildSortedWarpPoints(clip: Pick<DAWClip, 'startTime' | 'duration' | 'offset' | 'warpMarkers'>): Array<{
  sourceSec: number;
  timelineSec: number;
}> {
  const startTimeline = Math.max(0, clip.startTime || 0);
  const dur = Math.max(0, clip.duration || 0);
  const endTimeline = startTimeline + dur;
  const startSource = Math.max(0, clip.offset || 0);
  const endSource = startSource + dur;

  const raw = (clip.warpMarkers ?? [])
    .filter((m) => Number.isFinite(m.sourceSec) && Number.isFinite(m.timelineSec))
    .map((m) => ({
      sourceSec: Math.max(0, m.sourceSec),
      timelineSec: Math.max(0, m.timelineSec),
    }))
    .sort((a, b) => a.timelineSec - b.timelineSec);

  if (raw.length === 0) {
    return [
      { sourceSec: startSource, timelineSec: startTimeline },
      { sourceSec: endSource, timelineSec: endTimeline },
    ];
  }

  const pts = [...raw];
  if (pts[0].timelineSec > startTimeline + 1e-6) {
    pts.unshift({ sourceSec: startSource, timelineSec: startTimeline });
  }
  if (pts[pts.length - 1].timelineSec < endTimeline - 1e-6) {
    pts.push({ sourceSec: Math.max(pts[pts.length - 1].sourceSec, endSource), timelineSec: endTimeline });
  }
  return pts;
}

/**
 * Piecewise-linear mapping from arrangement timeline time (sec) to source audio time (sec)
 * respecting sorted clip warpMarkers (falls back to identity offset + (t - startTime)).
 */
export function timelineToSourceSec(
  clip: Pick<DAWClip, 'startTime' | 'duration' | 'offset' | 'warpMarkers'>,
  timelineSec: number,
): number {
  const pts = buildSortedWarpPoints(clip);
  if (timelineSec <= pts[0].timelineSec) {
    return Math.max(0, pts[0].sourceSec - (pts[0].timelineSec - timelineSec));
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (timelineSec <= b.timelineSec) {
      const span = b.timelineSec - a.timelineSec;
      const frac = span > 1e-9 ? (timelineSec - a.timelineSec) / span : 0;
      return a.sourceSec + frac * (b.sourceSec - a.sourceSec);
    }
  }
  const last = pts[pts.length - 1];
  return last.sourceSec + (timelineSec - last.timelineSec);
}

/**
 * Inverse piecewise-linear mapping from source audio time (sec) to timeline time (sec).
 */
export function sourceToTimelineSec(
  clip: Pick<DAWClip, 'startTime' | 'duration' | 'offset' | 'warpMarkers'>,
  sourceSec: number,
): number {
  const pts = buildSortedWarpPoints(clip);
  if (sourceSec <= pts[0].sourceSec) {
    return Math.max(0, pts[0].timelineSec - (pts[0].sourceSec - sourceSec));
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (sourceSec <= b.sourceSec) {
      const span = b.sourceSec - a.sourceSec;
      const frac = span > 1e-9 ? (sourceSec - a.sourceSec) / span : 0;
      return a.timelineSec + frac * (b.timelineSec - a.timelineSec);
    }
  }
  const last = pts[pts.length - 1];
  return last.timelineSec + (sourceSec - last.sourceSec);
}

export function upsertWarpMarker(
  markers: readonly WarpMarker[] | undefined,
  marker: Omit<WarpMarker, 'id'> & { id?: string },
): { markers: WarpMarker[]; created: WarpMarker } {
  warpUidCounter += 1;
  const id = marker.id || `wm-${Date.now().toString(36)}-${warpUidCounter}`;
  const clean: WarpMarker = {
    id,
    sourceSec: Math.max(0, Number(marker.sourceSec.toFixed(4))),
    timelineSec: Math.max(0, Number(marker.timelineSec.toFixed(4))),
  };
  const next = (markers ?? []).filter((m) => m.id !== id).map((m) => ({ ...m }));
  next.push(clean);
  next.sort((a, b) => a.timelineSec - b.timelineSec || a.sourceSec - b.sourceSec);
  return { markers: next, created: clean };
}

export function removeWarpMarker(
  markers: readonly WarpMarker[] | undefined,
  markerId: string,
): WarpMarker[] {
  return (markers ?? []).filter((m) => m.id !== markerId).map((m) => ({ ...m }));
}

/**
 * Splits a clip cleanly at splitTimeSec into adjacent left & right clips with exact
 * source offset adjustment, clamped fades, and partitioned warp markers.
 */
export function splitClipAtTime(
  clips: readonly DAWClip[],
  clipId: string | null,
  splitTimeSec: number,
): { clips: DAWClip[]; leftId: string; rightId: string } | null {
  if (!Number.isFinite(splitTimeSec) || clips.length === 0) return null;

  const targetIndex = clipId
    ? clips.findIndex((c) => c.id === clipId)
    : clips.findIndex(
        (c) =>
          splitTimeSec > c.startTime + MIN_CLIP_DUR &&
          splitTimeSec < c.startTime + c.duration - MIN_CLIP_DUR,
      );
  if (targetIndex < 0) return null;

  const target = clips[targetIndex];
  const cStart = Math.max(0, target.startTime || 0);
  const cDur = Math.max(0, target.duration || 0);
  const cEnd = cStart + cDur;

  if (splitTimeSec <= cStart + MIN_CLIP_DUR || splitTimeSec >= cEnd - MIN_CLIP_DUR) {
    return null;
  }

  const splitAt = Number(splitTimeSec.toFixed(4));
  const leftDur = Number((splitAt - cStart).toFixed(4));
  const rightDur = Number((cEnd - splitAt).toFixed(4));
  if (leftDur < MIN_CLIP_DUR || rightDur < MIN_CLIP_DUR) return null;

  const baseOffset = Math.max(0, target.offset || 0);
  const hasWarp = Boolean(target.warpMarkers && target.warpMarkers.length > 0);
  const rightOffset = hasWarp
    ? Number(timelineToSourceSec(target, splitAt).toFixed(4))
    : Number((baseOffset + leftDur).toFixed(4));

  const leftFades = clampClipFades(leftDur, target.fadeIn ?? 0, 0);
  const rightFades = clampClipFades(rightDur, 0, target.fadeOut ?? 0);

  const leftMarkers = hasWarp
    ? target.warpMarkers!.filter((m) => m.timelineSec <= splitAt + 1e-6).map((m) => ({ ...m }))
    : undefined;
  const rightMarkers = hasWarp
    ? target.warpMarkers!.filter((m) => m.timelineSec >= splitAt - 1e-6).map((m) => ({ ...m }))
    : undefined;

  const baseStripped = stripClipBuffer(target);
  const leftId = nextClipId(target.id, 'SL');
  const rightId = nextClipId(target.id, 'SR');

  const leftClip: DAWClip = {
    ...baseStripped,
    id: leftId,
    startTime: Number(cStart.toFixed(4)),
    offset: Number(baseOffset.toFixed(4)),
    duration: leftDur,
    fadeIn: leftFades.fadeIn,
    fadeOut: leftFades.fadeOut,
    ...(leftMarkers ? { warpMarkers: leftMarkers } : {}),
  };

  const rightClip: DAWClip = {
    ...baseStripped,
    id: rightId,
    startTime: splitAt,
    offset: rightOffset,
    duration: rightDur,
    fadeIn: rightFades.fadeIn,
    fadeOut: rightFades.fadeOut,
    ...(rightMarkers ? { warpMarkers: rightMarkers } : {}),
  };

  const nextClips = [
    ...clips.slice(0, targetIndex).map((c) => ({ ...c })),
    leftClip,
    rightClip,
    ...clips.slice(targetIndex + 1).map((c) => ({ ...c })),
  ].sort((a, b) => a.startTime - b.startTime);

  return { clips: nextClips, leftId, rightId };
}

/**
 * Non-destructively slips audio content inside a clip window (adjusting source offset
 * while preserving timeline startTime and duration).
 */
export function slipClip(
  clip: DAWClip,
  deltaSec: number,
  maxSourceDuration?: number,
): DAWClip {
  if (!Number.isFinite(deltaSec)) return { ...clip };
  const currentOffset = Math.max(0, clip.offset || 0);
  const upperBound =
    maxSourceDuration !== undefined && Number.isFinite(maxSourceDuration) && maxSourceDuration > 0
      ? Math.max(0, maxSourceDuration - Math.max(0, clip.duration || 0))
      : Number.POSITIVE_INFINITY;
  const nextOffset = Math.max(0, Math.min(upperBound, currentOffset + deltaSec));
  const actualDelta = nextOffset - currentOffset;
  return {
    ...clip,
    offset: Number(nextOffset.toFixed(4)),
    ...(clip.warpMarkers
      ? {
          warpMarkers: clip.warpMarkers.map((m) => ({
            ...m,
            sourceSec: Math.max(0, Number((m.sourceSec + actualDelta).toFixed(4))),
          })),
        }
      : {}),
  };
}

/**
 * Promotes a comp range [start, end] on a target TakeLane while carving that range out
 * of all sibling take lanes on the same track so active comping ranges never conflict.
 */
export function promoteCompRangeAcrossLanes(
  lanes: readonly TakeLane[],
  targetLaneId: string,
  range: CompRange,
): TakeLane[] {
  const start = Math.max(0, Math.min(range.start, range.end));
  const end = Math.max(range.start, range.end);
  if (end - start < EPS) return lanes.map((l) => ({ ...l, compRanges: l.compRanges.map((r) => ({ ...r })) }));

  const subtractRange = (list: readonly CompRange[], cutStart: number, cutEnd: number): CompRange[] => {
    const out: CompRange[] = [];
    for (const item of list) {
      if (item.end <= cutStart + EPS || item.start >= cutEnd - EPS) {
        out.push({ ...item });
      } else {
        if (item.start < cutStart - EPS) out.push({ start: item.start, end: cutStart });
        if (item.end > cutEnd + EPS) out.push({ start: cutEnd, end: item.end });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };

  const mergeRanges = (list: readonly CompRange[]): CompRange[] => {
    const sorted = list
      .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start + EPS)
      .map((r) => ({ start: Number(r.start.toFixed(4)), end: Number(r.end.toFixed(4)) }))
      .sort((a, b) => a.start - b.start);
    const merged: CompRange[] = [];
    for (const r of sorted) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end + EPS) {
        last.end = Math.max(last.end, r.end);
      } else {
        merged.push({ ...r });
      }
    }
    return merged;
  };

  return lanes.map((lane) => {
    if (lane.id === targetLaneId) {
      return {
        ...lane,
        clipIds: [...lane.clipIds],
        compRanges: mergeRanges([...lane.compRanges, { start, end }]),
      };
    }
    return {
      ...lane,
      clipIds: [...lane.clipIds],
      compRanges: subtractRange(lane.compRanges, start, end),
    };
  });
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
        const leftFades = clampClipFades(leftDur, clip.fadeIn ?? 0, 0);
        const leftMarkers = clip.warpMarkers
          ? clip.warpMarkers.filter((m) => m.timelineSec <= start + 1e-6).map((m) => ({ ...m }))
          : undefined;
        next.push({
          ...stripClipBuffer(clip),
          id: nextClipId(clip.id, 'L'),
          startTime: Number(cStart.toFixed(4)),
          offset: Number(baseOffset.toFixed(4)),
          duration: leftDur,
          fadeIn: leftFades.fadeIn,
          fadeOut: leftFades.fadeOut,
          ...(leftMarkers ? { warpMarkers: leftMarkers } : {}),
        });
      }
    }

    // Right surviving fragment after hole
    if (cEnd > end + EPS) {
      const rightDur = Number((cEnd - end).toFixed(4));
      if (rightDur >= MIN_CLIP_DUR) {
        const hasWarp = Boolean(clip.warpMarkers && clip.warpMarkers.length > 0);
        const rightOffset = hasWarp
          ? Number(timelineToSourceSec(clip, end).toFixed(4))
          : Number((baseOffset + (end - cStart)).toFixed(4));
        const rightFades = clampClipFades(rightDur, 0, clip.fadeOut ?? 0);
        const rightMarkers = hasWarp
          ? clip.warpMarkers!.filter((m) => m.timelineSec >= end - 1e-6).map((m) => ({ ...m }))
          : undefined;
        next.push({
          ...stripClipBuffer(clip),
          id: nextClipId(clip.id, 'R'),
          startTime: Number(end.toFixed(4)),
          offset: rightOffset,
          duration: rightDur,
          fadeIn: rightFades.fadeIn,
          fadeOut: rightFades.fadeOut,
          ...(rightMarkers ? { warpMarkers: rightMarkers } : {}),
        });
      }
    }
  }

  return next.sort((a, b) => a.startTime - b.startTime);
}

/**
 * Cascading folder/group razor edit: carves `[rawStart, rawEnd]` across all specified
 * tracks cleanly, clamping fades and rebasing warp markers on every surviving fragment.
 */
export function carveTrackFolderClips(
  tracks: readonly DAWTrack[],
  trackIds: string | ReadonlySet<string> | readonly string[],
  rawStart: number,
  rawEnd: number,
): DAWTrack[] {
  const idSet = new Set<string>(
    typeof trackIds === 'string' ? [trackIds] : Array.from(trackIds),
  );
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tracks) {
      const parentBus = t.bus?.outBus;
      if (parentBus && parentBus !== 'master' && idSet.has(parentBus) && !idSet.has(t.id)) {
        idSet.add(t.id);
        grew = true;
      }
    }
  }
  return tracks.map((t) =>
    idSet.has(t.id) ? { ...t, clips: carveClips(t.clips, rawStart, rawEnd) } : t,
  );
}

/**
 * Windows & splits each take lane's pristine `sourceClips` strictly onto its active `compRanges`
 * with equal-power boundary crossfades so overlapping full-length takes NEVER double-play.
 */
export function buildCompClipsFromLanes(
  lanes: readonly TakeLane[],
  existingClips: readonly DAWClip[],
  crossfadeSec = 0.015,
): { clips: DAWClip[]; lanes: TakeLane[] } {
  const nonLaneClips = existingClips.filter((c) => !c.takeLaneId).map((c) => ({ ...c }));
  const allActiveRanges: Array<{ laneId: string; start: number; end: number }> = [];
  for (const lane of lanes) {
    for (const r of lane.compRanges) {
      const start = Math.max(0, Math.min(r.start, r.end));
      const end = Math.max(r.start, r.end);
      if (end - start >= MIN_CLIP_DUR) {
        allActiveRanges.push({ laneId: lane.id, start, end });
      }
    }
  }
  const nextLanes: TakeLane[] = [];
  const compClips: DAWClip[] = [];

  for (const lane of lanes) {
    const templates: Array<Omit<DAWClip, 'buffer'>> =
      lane.sourceClips && lane.sourceClips.length > 0
        ? lane.sourceClips
        : existingClips
            .filter((c) => c.takeLaneId === lane.id || lane.clipIds.includes(c.id))
            .map((c) => ({ ...stripClipBuffer(c), takeLaneId: lane.id, muted: false }));

    const nextLaneClipIds: string[] = [];

    if (lane.compRanges.length === 0) {
      // Keep sourceClips preserved on the lane; no audible clip emitted onto the active playback lane
      nextLanes.push({
        ...lane,
        clipIds: [],
        sourceClips: templates,
      });
      continue;
    }

    for (let rIdx = 0; rIdx < lane.compRanges.length; rIdx++) {
      const range = lane.compRanges[rIdx];
      const rStart = Math.max(0, Math.min(range.start, range.end));
      const rEnd = Math.max(range.start, range.end);
      if (rEnd - rStart < MIN_CLIP_DUR) continue;

      const ADJACENCY_TOL = 0.02;
      const hasLeftNeighbor = allActiveRanges.some(
        (other) =>
          !(other.laneId === lane.id && Math.abs(other.start - rStart) <= EPS && Math.abs(other.end - rEnd) <= EPS) &&
          Math.abs(other.end - rStart) <= ADJACENCY_TOL,
      );
      const hasRightNeighbor = allActiveRanges.some(
        (other) =>
          !(other.laneId === lane.id && Math.abs(other.start - rStart) <= EPS && Math.abs(other.end - rEnd) <= EPS) &&
          Math.abs(other.start - rEnd) <= ADJACENCY_TOL,
      );
      const halfXf = Math.max(0, Math.min(0.05, crossfadeSec * 0.5));
      const winStart = hasLeftNeighbor ? Math.max(0, rStart - halfXf) : rStart;
      const winEnd = hasRightNeighbor ? rEnd + halfXf : rEnd;

      for (const tpl of templates) {
        const cStart = Math.max(0, tpl.startTime || 0);
        const cDur = Math.max(0, tpl.duration || 0);
        const cEnd = cStart + cDur;
        const ovStart = Math.max(winStart, cStart);
        const ovEnd = Math.min(winEnd, cEnd);
        const ovDur = Number((ovEnd - ovStart).toFixed(4));
        if (ovDur < MIN_CLIP_DUR) continue;

        const baseOffset = Math.max(0, tpl.offset || 0);
        const hasWarp = Boolean(tpl.warpMarkers && tpl.warpMarkers.length > 0);
        const nextOffset = hasWarp
          ? Number(timelineToSourceSec(tpl, ovStart).toFixed(4))
          : Number((baseOffset + (ovStart - cStart)).toFixed(4));
        const fi = hasLeftNeighbor ? Math.min(crossfadeSec, ovDur * 0.45) : (tpl.fadeIn ?? 0);
        const fo = hasRightNeighbor ? Math.min(crossfadeSec, ovDur * 0.45) : (tpl.fadeOut ?? 0);
        const fades = clampClipFades(ovDur, fi, fo);
        const clipId = `${lane.id}__cmp_${rIdx}_${nextLaneClipIds.length}`;
        nextLaneClipIds.push(clipId);
        compClips.push({
          ...tpl,
          id: clipId,
          takeLaneId: lane.id,
          muted: false,
          startTime: Number(ovStart.toFixed(4)),
          offset: nextOffset,
          duration: ovDur,
          fadeIn: fades.fadeIn,
          fadeOut: fades.fadeOut,
          fadeCurve: hasLeftNeighbor || hasRightNeighbor ? 'equalPower' : (tpl.fadeCurve ?? 'equalPower'),
        });
      }
    }

    nextLanes.push({
      ...lane,
      clipIds: nextLaneClipIds,
      sourceClips: templates,
    });
  }

  return {
    clips: [...nonLaneClips, ...compClips].sort((a, b) => a.startTime - b.startTime),
    lanes: nextLanes,
  };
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
