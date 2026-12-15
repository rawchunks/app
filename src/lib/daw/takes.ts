import type { DAWTrack, Take } from './types';

export interface MasterSegment {
  id?: string;
  url?: string;
  startTime: number;
  offset: number;
  duration: number;
}

const TASK_LABELS: Record<string, string> = {
  edit: 'EDIT',
  lego: 'LAYER',
  extend: 'EXTEND',
  complete: 'ACCOMPANY',
  remix: 'REMIX',
  extract: 'EXTRACT',
  sample: 'SAMPLES',
  merge: 'MERGED',
  text2music: 'MASTER',
};

const TASK_BADGE_LABELS: Record<string, string> = {
  edit: 'EDT',
  lego: 'LYR',
  extend: 'EXT',
  complete: 'ACC',
  remix: 'RMX',
  extract: 'EXR',
  sample: 'SMP',
};

export function taskLabel(task?: string | null): string {
  if (!task) return 'EDIT';
  return TASK_LABELS[task.toLowerCase()] ?? task.toUpperCase();
}

export function taskBadgeLabel(task?: string | null): string {
  if (!task) return 'EDT';
  return TASK_BADGE_LABELS[task.toLowerCase()] ?? task.slice(0, 3).toUpperCase();
}

export function isLayerTake(take?: Take | null): boolean {
  return Boolean(take && (take.task === 'lego' || take.provenance?.target === 'layer'));
}

export function isMasterTargetTake(take?: Take | null): boolean {
  if (!take || isLayerTake(take)) return false;
  if (take.provenance?.target === 'stem') return false;
  if (take.provenance?.target === 'master' || take.task === 'text2music' || take.task === 'merge') return true;
  if (!take.stem_id) return true;
  return take.stem_id.startsWith('stem-master') || take.stem_id.startsWith('stm-master');
}

export function layerTrackName(take?: Take | null): string {
  const raw = take?.provenance?.layerName
    || take?.provenance?.parameters?.trackName
    || take?.provenance?.parameters?.submitted?.trackName
    || take?.provenance?.parameters?.resolved?.track_name
    || 'layer';
  const trimmed = String(raw).trim().toLowerCase();
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    const isWs = c === 32 || c === 9 || c === 10 || c === 13;
    if (isWs) {
      if (!prevSpace) {
        out += '_';
        prevSpace = true;
      }
    } else {
      out += trimmed[i];
      prevSpace = false;
    }
  }
  return out || 'layer';
}

const SEPARATOR_MODELS = new Set([
  'demucs-htdemucs',
  'hybrid-roformer-htdemucs',
  'bs-roformer-ep317',
  '6stem',
  'drum_kit',
  'dereverb',
  'debleed',
  'duet',
  'msst-mimo-6stem',
  'msst-drum-kit',
  'msst-dereverb',
  'msst-debleed',
  'msst-6stem-clean',
  'msst-drumkit-5piece-clean',
  'msst-dereverb-clean',
  'msst-debleed-clean',
]);

export function isFullSongTake(take?: Take | null): boolean {
  return Boolean(
    take &&
    (take.task === 'remix' || take.task === 'complete') &&
    isMasterTargetTake(take) &&
    !take.provenance?.region &&
    take.editing_start == null
  );
}

export function pending(take: Take): boolean {
  if (take.is_active) return false;
  if (take.provenance?.mergedInto) return false;
  if (take.task === 'merge' || take.task === 'text2music') return false;
  if (SEPARATOR_MODELS.has(take.model ?? '')) return false;
  const isStemSeparation =
    take.task === 'extract' &&
    take.provenance?.target === 'stem' &&
    !take.provenance?.region &&
    take.editing_start == null;
  if (isStemSeparation) return false;
  return true;
}

export function extractTakeIdFromLaneId(laneId: string): string | null {
  if (laneId.startsWith('take-lane-')) return laneId.slice('take-lane-'.length) || null;
  if (laneId.startsWith('vtake-') && !laneId.startsWith('vtake-org-')) {
    return laneId.slice('vtake-'.length) || null;
  }
  return null;
}

export function pruneStaleTakeLanes<T extends DAWTrack>(
  tracks: T[],
  takes: readonly Take[],
  duration: number,
  options?: { authoritative?: boolean; forcePruneIds?: ReadonlySet<string> },
): T[] {
  const hasTakes = takes.length > 0 || Boolean(options?.authoritative);
  const forcePrune = options?.forcePruneIds;
  if (!hasTakes && (!forcePrune || forcePrune.size === 0)) return tracks;
  const pendingById = new Map<string, Take>();
  for (const tk of takes) {
    if (pending(tk)) pendingById.set(tk.id, tk);
  }
  const safeDur = duration > 0 ? duration : 60;
  return tracks.map((track) => {
    const rawLanes = track.takeLanes;
    if (!Array.isArray(rawLanes) || rawLanes.length === 0) return track;
    const prunedLaneIds = new Set<string>();
    const keptLanes = rawLanes.filter((lane) => {
      const refTakeId = extractTakeIdFromLaneId(lane.id);
      if (!refTakeId) return true;
      if (forcePrune?.has(refTakeId)) {
        prunedLaneIds.add(lane.id);
        return false;
      }
      if (!hasTakes) return true;
      const tk = pendingById.get(refTakeId);
      if (!tk) {
        prunedLaneIds.add(lane.id);
        return false;
      }
      // Master section takes mount as overlay tracks via toggleTake — never as master.takeLanes
      if (track.id === 'master' && lane.id.startsWith('take-lane-') && !isFullSongTake(tk)) {
        prunedLaneIds.add(lane.id);
        return false;
      }
      return true;
    });
    if (prunedLaneIds.size === 0) return track;

    const onlyOriginalLeft =
      keptLanes.length <= 1 &&
      keptLanes.every((lane) => lane.id.startsWith('orig-') || lane.id.startsWith('vtake-org-'));
    const nextLanes = onlyOriginalLeft ? [] : keptLanes;
    const nextExpanded = onlyOriginalLeft ? false : track.takeLanesExpanded;

    const dropAllCompClips = onlyOriginalLeft;
    const survivingClips = track.clips.filter((c) => {
      if (!c.takeLaneId) return true;
      if (dropAllCompClips) return false;
      return !prunedLaneIds.has(c.takeLaneId);
    });
    let nextClips = survivingClips;
    if (nextClips.length === 0 && (track.originalUrl || track.clips[0]?.url)) {
      const url = track.originalUrl || track.clips[0]!.url;
      nextClips = [
        {
          id: track.id === 'master' ? 'clip-master' : `clip-${track.id}`,
          name: track.id === 'master' ? 'Master Output' : track.name,
          url,
          startTime: 0,
          offset: 0,
          duration: safeDur,
        },
      ];
    }
    return {
      ...track,
      takeLanes: nextLanes,
      takeLanesExpanded: nextExpanded,
      clips: nextClips,
    };
  });
}

export function masterArrangement(
  duration: number,
  extendClips: { startTime: number; duration: number }[],
  baseClips?: { id?: string; url?: string; startTime: number; offset: number; duration: number }[],
): { segments: MasterSegment[]; duration: number } {
  if (!(duration > 0)) return { segments: [], duration: 0 };
  const sorted = [...extendClips]
    .filter(clip => Number.isFinite(clip.startTime) && Number.isFinite(clip.duration) && clip.duration > 0)
    .sort((a, b) => a.startTime - b.startTime);
  let segments: MasterSegment[] =
    baseClips !== undefined
      ? baseClips
          .filter(c => Number.isFinite(c.startTime) && Number.isFinite(c.duration) && c.duration > 0)
          .map(c => ({
            id: c.id,
            url: c.url,
            startTime: Math.max(0, c.startTime),
            offset: Math.max(0, c.offset || 0),
            duration: c.duration,
          }))
          .sort((a, b) => a.startTime - b.startTime)
      : [{ startTime: 0, offset: 0, duration }];
  let total = Math.max(duration, ...segments.map(s => s.startTime + s.duration));
  for (const ext of sorted) {
    const gapStart = Math.max(0, ext.startTime);
    const gapDur = ext.duration;
    const next: MasterSegment[] = [];
    let split = false;
    for (const seg of segments) {
      const segEnd = seg.startTime + seg.duration;
      if (segEnd <= gapStart) {
        next.push(seg);
      } else if (seg.startTime >= gapStart) {
        split = true;
        next.push({ ...seg, startTime: seg.startTime + gapDur });
      } else {
        split = true;
        const beforeDur = gapStart - seg.startTime;
        const afterDur = seg.duration - beforeDur;
        if (beforeDur > 1e-4) {
          next.push({ ...seg, startTime: seg.startTime, offset: seg.offset, duration: beforeDur });
        }
        if (afterDur > 1e-4) {
          next.push({ ...seg, startTime: gapStart + gapDur, offset: seg.offset + beforeDur, duration: afterDur });
        }
      }
    }
    segments = next;
    total = split
      ? Math.max(total + gapDur, gapStart + gapDur, ...segments.map(s => s.startTime + s.duration))
      : Math.max(total, gapStart + gapDur);
  }
  return { segments, duration: total };
}

export function retained<T extends DAWTrack>(tracks: T[], takes: Take[]): T[] {
  const ids = new Set(takes.filter(t => pending(t) && !isLayerTake(t) && !isFullSongTake(t)).map(take => take.id));
  return tracks.filter(track => track.id !== track.activeTakeId || ids.has(track.id));
}

export function isBase(take: Take, tracks: DAWTrack[], takes: Take[]): boolean {
  const isMaster = isMasterTargetTake(take);
  const lane = !isMaster && take.stem_id
    ? tracks.find(track => track.id === take.stem_id || track.stemId === take.stem_id)
    : tracks.find(track => track.id === 'master');
  if (!take.is_active || !lane) return false;
  const active = takes.filter(version => version.is_active && (isMaster ? isMasterTargetTake(version) : (version.stem_id ?? null) === (take.stem_id ?? null)));
  return active.length === 1 || lane.clips[0]?.url === take.url;
}

export function mounted(take: Take, tracks: DAWTrack[], takes: Take[]): boolean {
  if (tracks.some(track => track.activeVersionTakeId === take.id)) return true;
  const track = tracks.find(track => track.id === take.id && track.activeTakeId === take.id);
  if (track) return true;
  const isMaster = isMasterTargetTake(take);
  const lane = !isMaster && take.stem_id
    ? tracks.find(track => track.id === take.stem_id || track.stemId === take.stem_id)
    : tracks.find(track => track.id === 'master');
  return Boolean(lane && !lane.muted && isBase(take, tracks, takes));
}

export function preview(take: Take) {
  const region = take.provenance?.region ?? (take.editing_start != null && take.editing_end != null ? { start: take.editing_start, end: take.editing_end } : null);
  const start = take.provenance?.audioOffset ?? region?.start ?? 0;
  const duration = region ? region.end - region.start : undefined;
  return { start, end: duration === undefined ? undefined : start + duration, timelineStart: region?.start ?? 0 };
}

export function interval(take: Take, duration: number) {
  const range = preview(take);
  return { start: range.timelineStart, end: range.timelineStart + (range.end === undefined ? take.provenance?.outputDuration ?? duration : range.end - range.start) };
}

export function source(take: Take, tracks: DAWTrack[]) {
  const id = isMasterTargetTake(take) || (take.provenance?.target === 'layer' && !take.stem_id) ? 'master' : take.stem_id;
  return tracks.find(track => track.id === id || track.stemId === id)?.id ?? null;
}

export function clips(take: Take, duration: number) {
  const range = preview(take);
  return (take.provenance?.regions ?? [interval(take, duration)]).map(region => ({
    id: `${take.id}:${region.start}:${region.end}`, name: 'Take', url: take.url,
    startTime: region.start, offset: range.start + region.start - range.timelineStart,
    duration: region.end - region.start,
  }));
}

export function sourceInterval(take: Take, tracks: DAWTrack[], region: { start: number; end: number }) {
  const track = tracks.find(track => track.id === take.id && track.activeTakeId === take.id);
  const part = track?.clips.find(clip => clip.startTime !== undefined && clip.duration !== undefined && region.start >= clip.startTime && region.end <= clip.startTime + clip.duration) ?? track?.clips[0];
  const shift = part ? part.startTime - (part.origin ?? part.startTime) : 0;
  const range = preview(take);
  const delta = range.start - range.timelineStart;
  return { start: Math.max(0, region.start - shift + delta), end: Math.max(0, region.end - shift + delta) };
}
