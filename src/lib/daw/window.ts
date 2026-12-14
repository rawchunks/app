import {
  DEFAULT_BUS,
  DEFAULT_DEVICE_PARAMS,
  DEFAULT_SPATIAL,
  VOLUME_BOUNDS,
  type AutomationLane,
  type AutomationPoint,
  type Bus,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type Spatial,
} from './types';
import {
  automationValueToNorm,
  getDeviceParamRange,
  normalizeDeviceParam,
  resolveDeviceParamId,
  scaleAutomationPoint,
  scaleDeviceAutomationUiValue,
} from './host';

export interface SectionWindow {
  start: number;
  end: number;
}

export const DEVICE_WET_PARAM: Partial<Record<DeviceKind, { key: string; activeDefault: number }>> = {
  reverb: { key: 'wet', activeDefault: 0.35 },
  delay: { key: 'wet', activeDefault: 0.35 },
  filter: { key: 'wet', activeDefault: 1.0 },
  saturator: { key: 'wet', activeDefault: 0.75 },
  exciter: { key: 'wet', activeDefault: 0.5 },
  modulator: { key: 'wet', activeDefault: 0.5 },
  comp: { key: 'mix', activeDefault: 1.0 },
  pitch: { key: 'wet', activeDefault: 1.0 },
  sculpt: { key: 'mix', activeDefault: 1.0 },
};

export type TrackWindowParam = 'volume' | 'pan' | 'width' | 'trimDb' | 'hpfHz' | 'sendA' | 'sendB';
export type SpatialWindowParam = 'azimuth' | 'elevation' | 'distance' | 'roomSize' | 'spread';

export const SPATIAL_WINDOW_PARAMS: readonly SpatialWindowParam[] = [
  'azimuth',
  'elevation',
  'distance',
  'roomSize',
  'spread',
];

/**
 * Returns a valid sub-song section interval `[start, end]`, or `null` when no selection is
 * active or the selection spans the full song duration.
 */
export function getActiveSectionSelection(
  selection: { start: number; end: number } | null | undefined,
  duration: number,
): SectionWindow | null {
  if (!selection) return null;
  if (!Number.isFinite(selection.start) || !Number.isFinite(selection.end)) return null;
  const start = Math.max(0, selection.start);
  const end = selection.end;
  if (end <= start + 0.05) return null;
  if (Number.isFinite(duration) && duration > 0 && start <= 0.05 && end >= duration - 0.05) {
    return null;
  }
  return { start: Number(start.toFixed(4)), end: Number(end.toFixed(4)) };
}

/**
 * Evaluates a normalized `[0..1]` automation lane at `timeSec` using linear interpolation
 * matching `engine.wasm`.
 */
export function evaluateAutomationLaneNorm(
  lane: AutomationLane | null | undefined,
  timeSec: number,
): number | null {
  if (!lane || !Array.isArray(lane.points) || lane.points.length === 0) return null;
  const pts = [...lane.points].sort((a, b) => a.time - b.time);
  const trim = lane.trimOffset || 0;
  const clamp = (v: number) => Math.max(0, Math.min(1, v + trim));
  if (timeSec <= pts[0].time) return clamp(pts[0].value);
  const last = pts[pts.length - 1];
  if (timeSec >= last.time) return clamp(last.value);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    if (timeSec >= p0.time && timeSec <= p1.time) {
      const span = p1.time - p0.time;
      if (span <= 1e-6) return clamp(p1.value);
      const t = (timeSec - p0.time) / span;
      return clamp(p0.value + (p1.value - p0.value) * t);
    }
  }
  return clamp(last.value);
}

/**
 * Surgically inserts or updates a click-free trapezoidal automation window `[start, end]`
 * inside an existing lane while preserving non-overlapping windows on the same parameter.
 */
export function upsertWindowAutomationLane(opts: {
  existingLane?: AutomationLane | null;
  trackId: string;
  param: string;
  deviceId?: string;
  paramKey?: string;
  start: number;
  end: number;
  valueNorm: number;
  baseNorm: number;
  rampSec?: number;
}): AutomationLane {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
  const lo = Math.max(0, Number(opts.start.toFixed(4)));
  const hi = Math.max(lo + 0.02, Number(opts.end.toFixed(4)));
  const ramp = Math.min(opts.rampSec ?? 0.01, (hi - lo) * 0.25);
  const preT = Math.max(0, Number((lo - ramp).toFixed(4)));
  const outT = Math.max(lo, Number((hi - ramp).toFixed(4)));
  const postT = Number(hi.toFixed(4));
  const val = Number(clamp01(opts.valueNorm).toFixed(5));
  const base = Number(clamp01(opts.baseNorm).toFixed(5));

  const existing = opts.existingLane ?? null;
  const existingPts = existing?.points?.length ? [...existing.points].sort((a, b) => a.time - b.time) : [];
  const leftBase =
    existingPts.length > 0 && preT > 0.001
      ? Number((evaluateAutomationLaneNorm(existing, Math.max(0, preT - 0.001)) ?? base).toFixed(5))
      : base;
  const rightBase =
    existingPts.length > 0
      ? Number((evaluateAutomationLaneNorm(existing, postT + 0.001) ?? base).toFixed(5))
      : base;

  const eps = 1e-4;
  const kept: AutomationPoint[] = existingPts.filter(
    (pt) => pt.time < preT - eps || pt.time > postT + eps,
  );

  if (preT > 0.001 && !kept.some((pt) => pt.time <= 0.001)) {
    kept.push({ id: 'win-base-0', time: 0, value: base, curve: 0 });
  }

  const tag = `${Math.round(lo * 1000)}-${Math.round(hi * 1000)}`;
  const inserted: AutomationPoint[] = [];
  if (preT < lo - eps) {
    inserted.push({ id: `win-${tag}-pre`, time: preT, value: leftBase, curve: 0 });
  }
  inserted.push({ id: `win-${tag}-in`, time: lo, value: val, curve: 0 });
  if (outT > lo + eps) {
    inserted.push({ id: `win-${tag}-out`, time: outT, value: val, curve: 0 });
  }
  inserted.push({ id: `win-${tag}-post`, time: postT, value: rightBase, curve: 0 });

  const merged = [...kept, ...inserted].sort((a, b) => a.time - b.time);
  const deduped: AutomationPoint[] = [];
  for (const pt of merged) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.time - pt.time) < 1e-4) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }

  return {
    id: existing?.id ?? `auto-${opts.trackId}-${opts.param}`,
    trackId: opts.trackId,
    param: opts.param,
    ...(opts.deviceId ? { deviceId: opts.deviceId } : existing?.deviceId ? { deviceId: existing.deviceId } : {}),
    ...(opts.paramKey ? { paramKey: opts.paramKey } : existing?.paramKey ? { paramKey: existing.paramKey } : {}),
    mode: existing?.mode ?? 'read',
    visible: existing?.visible ?? false,
    trimOffset: existing?.trimOffset ?? 0,
    ...(existing?.trimDb !== undefined ? { trimDb: existing.trimDb } : {}),
    points: deduped,
  };
}