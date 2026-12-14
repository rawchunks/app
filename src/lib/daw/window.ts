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

export function findWclapWetParamKey(
  params: Record<string, number | string | boolean> | undefined,
): string | null {
  if (!params) return null;
  for (const key of Object.keys(params)) {
    const lower = key.trim().toLowerCase();
    if (lower === 'wet' || lower === 'mix' || lower === 'drywet' || lower === 'dry_wet') {
      return key;
    }
  }
  return null;
}

export function isDeviceParamAutomatable(kind: DeviceKind, paramKey: string): boolean {
  if (kind === 'wclap') {
    return paramKey.trim().length > 0 && Number.isFinite(Number(paramKey));
  }
  return resolveDeviceParamId(kind, paramKey) !== null;
}

export function getBaseDeviceParamValue(device: Device, paramKey: string): number {
  const raw = device.params?.[paramKey];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  const def = (DEFAULT_DEVICE_PARAMS[device.kind] as Record<string, unknown> | undefined)?.[paramKey];
  if (typeof def === 'number' && Number.isFinite(def)) return def;
  if (typeof def === 'boolean') return def ? 1 : 0;
  if (device.kind === 'eq' && paramKey.endsWith('Gain')) return 0;
  if (device.kind === 'eq' && paramKey.endsWith('Q')) return 1;
  if (device.kind === 'eq' && paramKey.endsWith('DynRange')) return 0;
  if (device.kind === 'eq' && paramKey.endsWith('DynThreshold')) return -18;
  const range = getDeviceParamRange(device.kind, paramKey);
  return range ? range.min : 0;
}

export function readScopedDevice(
  trackId: string,
  device: Device,
  automationLanes: readonly AutomationLane[],
  selection: { start: number; end: number } | null | undefined,
  duration: number,
): Device {
  const win = getActiveSectionSelection(selection, duration);
  if (!win) return device;
  const prefix = `device:${device.id}:`;
  const matching = automationLanes.filter(
    (l) => l.trackId === trackId && (l.deviceId === device.id || l.param.startsWith(prefix)),
  );
  if (matching.length === 0) return device;
  const mid = (win.start + win.end) * 0.5;
  const nextParams: Record<string, number | string | boolean> = { ...(device.params ?? {}) };
  let changed = false;
  for (const lane of matching) {
    const pKey = lane.paramKey || (lane.param.startsWith(prefix) ? lane.param.slice(prefix.length) : '');
    if (!pKey) continue;
    const norm = evaluateAutomationLaneNorm(lane, mid);
    if (norm === null) continue;
    nextParams[pKey] = scaleDeviceAutomationUiValue(device.kind, pKey, norm, 0);
    changed = true;
  }
  return changed ? { ...device, params: nextParams } : device;
}

export function readScopedTrackMixer(
  track: DAWTrack | undefined,
  automationLanes: readonly AutomationLane[],
  selection: { start: number; end: number } | null | undefined,
  duration: number,
): { volume: number; pan: number } {
  const baseVol = track?.mixer?.volume ?? track?.volume ?? VOLUME_BOUNDS.default;
  const basePan = track?.mixer?.pan ?? track?.pan ?? 0;
  if (!track) return { volume: baseVol, pan: basePan };
  const win = getActiveSectionSelection(selection, duration);
  if (!win) return { volume: baseVol, pan: basePan };
  const mid = (win.start + win.end) * 0.5;
  const volLane = automationLanes.find(
    (l) => l.trackId === track.id && (l.param === 'volume' || l.param === 'volumeDb'),
  );
  const panLane = automationLanes.find((l) => l.trackId === track.id && l.param === 'pan');
  const volNorm = evaluateAutomationLaneNorm(volLane, mid);
  const panNorm = evaluateAutomationLaneNorm(panLane, mid);
  return {
    volume: volNorm !== null ? scaleAutomationPoint('volume', volNorm) : baseVol,
    pan: panNorm !== null ? scaleAutomationPoint('pan', panNorm) : basePan,
  };
}

export function readScopedTrackBus(
  track: DAWTrack | undefined,
  automationLanes: readonly AutomationLane[],
  selection: { start: number; end: number } | null | undefined,
  duration: number,
): Bus {
  const base: Bus = { ...DEFAULT_BUS, ...(track?.bus ?? {}) };
  if (!track) return base;
  const win = getActiveSectionSelection(selection, duration);
  if (!win) return base;
  const mid = (win.start + win.end) * 0.5;
  const next: Bus = { ...base };
  for (const key of ['width', 'trimDb', 'hpfHz', 'sendA', 'sendB'] as const) {
    const lane = automationLanes.find((l) => l.trackId === track.id && l.param === key);
    const norm = evaluateAutomationLaneNorm(lane, mid);
    if (norm !== null) {
      next[key] = scaleAutomationPoint(key, norm);
    }
  }
  return next;
}

export function readScopedTrackSpatial(
  track: DAWTrack | undefined,
  automationLanes: readonly AutomationLane[],
  selection: { start: number; end: number } | null | undefined,
  duration: number,
): Spatial {
  const base: Spatial = { ...DEFAULT_SPATIAL, ...(track?.spatial ?? {}) };
  if (!track) return base;
  const win = getActiveSectionSelection(selection, duration);
  if (!win) return base;
  const mid = (win.start + win.end) * 0.5;
  const next: Spatial = { ...base };
  for (const key of SPATIAL_WINDOW_PARAMS) {
    const lane = automationLanes.find((l) => l.trackId === track.id && l.param === `spatial:${key}`);
    const norm = evaluateAutomationLaneNorm(lane, mid);
    if (norm !== null) {
      next[key] = scaleDeviceAutomationUiValue('spatial', key, norm, 0);
    }
  }
  return next;
}

export function buildTrackWindowLane(
  track: DAWTrack,
  param: TrackWindowParam,
  rawValue: number,
  existingLane: AutomationLane | null | undefined,
  win: SectionWindow,
): AutomationLane {
  const baseRaw =
    param === 'volume'
      ? (track.mixer?.volume ?? track.volume ?? VOLUME_BOUNDS.default)
      : param === 'pan'
        ? (track.mixer?.pan ?? track.pan ?? 0)
        : param === 'width'
          ? (track.bus?.width ?? DEFAULT_BUS.width)
          : param === 'trimDb'
            ? (track.bus?.trimDb ?? DEFAULT_BUS.trimDb)
            : param === 'hpfHz'
              ? (track.bus?.hpfHz ?? DEFAULT_BUS.hpfHz)
              : param === 'sendA'
                ? (track.bus?.sendA ?? DEFAULT_BUS.sendA)
                : (track.bus?.sendB ?? DEFAULT_BUS.sendB);
  return upsertWindowAutomationLane({
    existingLane,
    trackId: track.id,
    param,
    start: win.start,
    end: win.end,
    valueNorm: automationValueToNorm(param, rawValue),
    baseNorm: automationValueToNorm(param, baseRaw),
  });
}

export function buildDeviceParamWindowLane(
  trackId: string,
  device: Device,
  paramKey: string,
  rawValue: number,
  existingLane: AutomationLane | null | undefined,
  win: SectionWindow,
  explicitBaseRaw?: number,
): AutomationLane {
  const baseRaw = explicitBaseRaw !== undefined ? explicitBaseRaw : getBaseDeviceParamValue(device, paramKey);
  const param = `device:${device.id}:${paramKey}`;
  return upsertWindowAutomationLane({
    existingLane,
    trackId,
    param,
    deviceId: device.id,
    paramKey,
    start: win.start,
    end: win.end,
    valueNorm: normalizeDeviceParam(device.kind, paramKey, rawValue),
    baseNorm: normalizeDeviceParam(device.kind, paramKey, baseRaw),
  });
}

export function buildSpatialWindowLane(
  track: DAWTrack,
  key: SpatialWindowParam,
  rawValue: number,
  existingLane: AutomationLane | null | undefined,
  win: SectionWindow,
): AutomationLane {
  const baseSpatial = { ...DEFAULT_SPATIAL, ...(track.spatial ?? {}) };
  const baseRaw = baseSpatial[key];
  const param = `spatial:${key}`;
  return upsertWindowAutomationLane({
    existingLane,
    trackId: track.id,
    param,
    start: win.start,
    end: win.end,
    valueNorm: normalizeDeviceParam('spatial', key, rawValue),
    baseNorm: normalizeDeviceParam('spatial', key, baseRaw),
  });
}
