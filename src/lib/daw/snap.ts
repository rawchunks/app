import type { TempoNode } from './types';

export const PPQN = 960;

function clampBpm(bpm: number): number {
  return Number.isFinite(bpm) && bpm > 0 ? Math.max(20, Math.min(360, bpm)) : 120;
}

export function normalizeTempoMap(
  tempoMap: readonly TempoNode[] | undefined,
  fallbackBpm: number,
): Array<{ beat: number; bpm: number; curve: number }> {
  const baseBpm = clampBpm(fallbackBpm);
  if (!tempoMap || tempoMap.length === 0) {
    return [{ beat: 0, bpm: baseBpm, curve: 0 }];
  }
  const sorted = tempoMap
    .map((n) => ({
      beat: Math.max(0, Number.isFinite(n.beat) ? n.beat : 0),
      bpm: clampBpm(n.bpm),
      curve: typeof n.curve === 'number' && Number.isFinite(n.curve) ? n.curve : 0,
    }))
    .sort((a, b) => a.beat - b.beat);
  const deduped: Array<{ beat: number; bpm: number; curve: number }> = [];
  for (const node of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.beat - node.beat) < 1e-6) {
      deduped[deduped.length - 1] = node;
    } else {
      deduped.push(node);
    }
  }
  if (deduped.length === 0 || deduped[0].beat > 1e-6) {
    deduped.unshift({ beat: 0, bpm: baseBpm, curve: 0 });
  }
  return deduped;
}

function segmentDurationSec(db: number, b0: number, b1: number, curve: number): number {
  if (db <= 0) return 0;
  if (curve === 0 || Math.abs(b1 - b0) < 1e-6) {
    return (60 * db) / b0;
  }
  return (60 * db * Math.log(b1 / b0)) / (b1 - b0);
}

/**
 * Exact closed-form piecewise integral of a tempo map (`TempoNode[]`) converting musical quarter-note
 * beats to timeline seconds (matching `@rawchunks/dsp` `tempo.rs` to < 1e-12 for step & linear ramp).
 */
export function beatToSeconds(
  beat: number,
  tempoMap: readonly TempoNode[] | undefined,
  fallbackBpm: number,
): number {
  const target = Math.max(0, Number.isFinite(beat) ? beat : 0);
  const nodes = normalizeTempoMap(tempoMap, fallbackBpm);
  if (nodes.length === 1) {
    return (target * 60) / nodes[0].bpm;
  }
  let sec = 0;
  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i];
    const next = nodes[i + 1];
    if (!next) {
      sec += ((target - cur.beat) * 60) / cur.bpm;
      break;
    }
    if (target <= next.beat) {
      const span = Math.max(1e-9, next.beat - cur.beat);
      const frac = Math.max(0, Math.min(1, (target - cur.beat) / span));
      const bAtTarget = cur.curve !== 0 ? cur.bpm + (next.bpm - cur.bpm) * frac : cur.bpm;
      sec += segmentDurationSec(target - cur.beat, cur.bpm, bAtTarget, cur.curve);
      break;
    }
    sec += segmentDurationSec(next.beat - cur.beat, cur.bpm, next.bpm, cur.curve);
  }
  return sec;
}

/**
 * Exact closed-form inverse of `beatToSeconds`: converts timeline seconds to musical quarter-note beats.
 */
export function secondsToBeat(
  seconds: number,
  tempoMap: readonly TempoNode[] | undefined,
  fallbackBpm: number,
): number {
  const target = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const nodes = normalizeTempoMap(tempoMap, fallbackBpm);
  if (nodes.length === 1) {
    return (target * nodes[0].bpm) / 60;
  }
  let accSec = 0;
  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i];
    const next = nodes[i + 1];
    if (!next) {
      return cur.beat + ((target - accSec) * cur.bpm) / 60;
    }
    const segDb = next.beat - cur.beat;
    const segSec = segmentDurationSec(segDb, cur.bpm, next.bpm, cur.curve);
    if (target <= accSec + segSec + 1e-12) {
      const rem = Math.max(0, target - accSec);
      if (cur.curve === 0 || Math.abs(next.bpm - cur.bpm) < 1e-6 || segDb <= 0) {
        return cur.beat + (rem * cur.bpm) / 60;
      }
      const bDiff = next.bpm - cur.bpm;
      const bAtRem = cur.bpm * Math.exp((bDiff * rem) / (60 * segDb));
      return cur.beat + (segDb * (bAtRem - cur.bpm)) / bDiff;
    }
    accSec += segSec;
  }
  return 0;
}

export function bpmAtBeat(
  beat: number,
  tempoMap: readonly TempoNode[] | undefined,
  fallbackBpm: number,
): number {
  const target = Math.max(0, Number.isFinite(beat) ? beat : 0);
  const nodes = normalizeTempoMap(tempoMap, fallbackBpm);
  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i];
    const next = nodes[i + 1];
    if (!next || target < next.beat) {
      if (next && cur.curve !== 0 && next.beat > cur.beat) {
        const frac = Math.max(0, Math.min(1, (target - cur.beat) / (next.beat - cur.beat)));
        return cur.bpm + (next.bpm - cur.bpm) * frac;
      }
      return cur.bpm;
    }
  }
  return nodes[nodes.length - 1].bpm;
}

export type GridDivision =
  | 'auto'
  | 'bar'
  | '1/1'
  | '1/2'
  | '1/4'
  | '1/8'
  | '1/16'
  | '1/32'
  | '1/4T'
  | '1/8T'
  | '1/16T'
  | 'off';

export interface BarBeatTick {
  bar: number;
  beat: number;
  tick: number;
  totalBeats: number;
}

export function secondsPerBeat(bpm: number): number {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? Math.max(20, Math.min(360, bpm)) : 120;
  return 60 / safeBpm;
}

export function secondsPerBar(bpm: number, timeSignature: [number, number] = [4, 4]): number {
  const num = Math.max(1, Math.round(timeSignature[0] || 4));
  const den = Math.max(1, Math.round(timeSignature[1] || 4));
  return secondsPerBeat(bpm) * num * (4 / den);
}

export function divisionToSeconds(
  bpm: number,
  grid: string,
  timeSignature: [number, number] = [4, 4],
  triplet = false,
): number {
  const spb = secondsPerBeat(bpm);
  const g = (grid || '1/16').trim().toUpperCase();
  if (g === 'OFF') return 0;
  if (g === 'BAR' || g === '1/1') return secondsPerBar(bpm, timeSignature);
  const isTriplet = triplet || g.endsWith('T');
  const clean = g.endsWith('T') ? g.slice(0, -1) : g;
  let step = spb / 4;
  if (clean === '1/2') step = spb * 2;
  else if (clean === '1/4') step = spb;
  else if (clean === '1/8') step = spb / 2;
  else if (clean === '1/16') step = spb / 4;
  else if (clean === '1/32') step = spb / 8;
  else if (clean === 'AUTO') step = spb / 2;
  if (isTriplet) step = (step * 2) / 3;
  return step;
}

export function snapSeconds(
  seconds: number,
  bpm: number,
  grid: string,
  options?: {
    enabled?: boolean;
    timeSignature?: [number, number];
    triplet?: boolean;
    magneticThresholdSec?: number;
  },
): number {
  if (!Number.isFinite(seconds)) return 0;
  const clamped = Math.max(0, seconds);
  if (options?.enabled === false) return clamped;
  const step = divisionToSeconds(bpm, grid, options?.timeSignature ?? [4, 4], options?.triplet);
  if (!(step > 0)) return clamped;
  const snapped = Math.round(clamped / step) * step;
  if (options?.magneticThresholdSec !== undefined && options.magneticThresholdSec > 0) {
    return Math.abs(snapped - clamped) <= options.magneticThresholdSec ? snapped : clamped;
  }
  return snapped;
}

export function secondsToBarBeat(
  seconds: number,
  bpm: number,
  timeSignature: [number, number] = [4, 4],
): BarBeatTick {
  const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const num = Math.max(1, Math.round(timeSignature[0] || 4));
  const den = Math.max(1, Math.round(timeSignature[1] || 4));
  const beatDur = secondsPerBeat(bpm) * (4 / den);
  const totalBeats = safeSec / beatDur;
  const wholeBeats = Math.floor(totalBeats + 1e-9);
  const bar = Math.floor(wholeBeats / num) + 1;
  const beat = (wholeBeats % num) + 1;
  const tick = Math.min(PPQN - 1, Math.max(0, Math.round((totalBeats - wholeBeats) * PPQN)));
  return { bar, beat, tick, totalBeats };
}

export function barBeatToSeconds(
  bar: number,
  beat: number,
  tick: number,
  bpm: number,
  timeSignature: [number, number] = [4, 4],
): number {
  const num = Math.max(1, Math.round(timeSignature[0] || 4));
  const den = Math.max(1, Math.round(timeSignature[1] || 4));
  const beatDur = secondsPerBeat(bpm) * (4 / den);
  const b0 = Math.max(0, Math.floor(bar) - 1);
  const bt0 = Math.max(0, Math.floor(beat) - 1);
  const tFrac = Math.max(0, tick) / PPQN;
  return (b0 * num + bt0 + tFrac) * beatDur;
}

export function formatBarBeat(
  seconds: number,
  bpm: number,
  timeSignature: [number, number] = [4, 4],
  includeTicks = false,
): string {
  const { bar, beat, tick } = secondsToBarBeat(seconds, bpm, timeSignature);
  if (!includeTicks) return `${bar}:${beat}`;
  return `${bar}:${beat}:${String(tick).padStart(3, '0')}`;
}

export function formatTimecode(seconds: number, tenths = true): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  if (!tenths) {
    return `${mins}:${String(Math.floor(secs)).padStart(2, '0')}`;
  }
  const whole = Math.floor(secs);
  const tenth = Math.floor((secs - whole) * 10);
  return `${mins}:${String(whole).padStart(2, '0')}.${tenth}`;
}
