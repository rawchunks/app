import {
  DEFAULT_BUS,
  DEFAULT_DEVICE_PARAMS,
  DEFAULT_SPATIAL,
  VOLUME_BOUNDS,
  type AutoMode,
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
  getWclapParamSpecs,
  normalizeDeviceParam,
  resolveDeviceParamId,
  resolveWclapParamDescriptor,
  scaleAutomationPoint,
  scaleDeviceAutomationUiValue,
  type WclapParamDescriptor,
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
  clipper: { key: 'wet', activeDefault: 0.75 },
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
 * Evaluates a normalized `[0..1]` automation lane at `timeSec` matching `engine.wasm`
 * (`quad`, `step`, and `smoothstep` curve modes).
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
    if (timeSec >= p0.time && timeSec < p1.time) {
      if (p0.curveMode === 'step') {
        return clamp(p0.value);
      }
      const span = p1.time - p0.time;
      if (span <= 1e-6) return clamp(p1.value);
      const u = Math.max(0, Math.min(1, (timeSec - p0.time) / span));
      if (p0.curveMode === 'smoothstep') {
        const s = u * u * (3 - 2 * u);
        return clamp(p0.value + (p1.value - p0.value) * s);
      }
      const c = Number.isFinite(p0.curve) ? Math.max(-1, Math.min(1, p0.curve ?? 0)) : 0;
      const frac = Math.abs(c) > 1e-6 ? u + c * u * (1 - u) : u;
      return clamp(p0.value + (p1.value - p0.value) * frac);
    }
    if (timeSec === p1.time) {
      return clamp(p1.value);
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

const WCLAP_WET_PARAM_NAMES = new Set([
  'wet',
  'mix',
  'drywet',
  'dry_wet',
  'dry/wet',
  'dry-wet',
  'dry wet',
  'wet/dry',
  'wet-dry',
  'wet mix',
]);

export function findWclapWetParamKey(
  params: Record<string, number | string | boolean> | undefined,
  manifestOrSpecsOrPluginId?:
    | { params?: readonly WclapParamDescriptor[] }
    | readonly WclapParamDescriptor[]
    | string
    | null,
): string | null {
  const specs: readonly WclapParamDescriptor[] | undefined = Array.isArray(manifestOrSpecsOrPluginId)
    ? manifestOrSpecsOrPluginId
    : typeof manifestOrSpecsOrPluginId === 'string'
      ? getWclapParamSpecs(manifestOrSpecsOrPluginId)
      : manifestOrSpecsOrPluginId &&
          typeof manifestOrSpecsOrPluginId === 'object' &&
          'params' in manifestOrSpecsOrPluginId &&
          Array.isArray(manifestOrSpecsOrPluginId.params)
        ? manifestOrSpecsOrPluginId.params
        : undefined;

  if (specs && specs.length > 0) {
    for (const spec of specs) {
      if (spec.readonly) continue;
      const nameLower = spec.name.trim().toLowerCase();
      if (WCLAP_WET_PARAM_NAMES.has(nameLower)) {
        const key = spec.key ?? String(spec.id);
        if (!params || key in params || String(spec.id) in params) {
          return params && !(key in params) && String(spec.id) in params ? String(spec.id) : key;
        }
        return key;
      }
    }
    return null;
  }

  if (!params) return null;
  for (const key of Object.keys(params)) {
    const lower = key.trim().toLowerCase();
    if (WCLAP_WET_PARAM_NAMES.has(lower)) {
      return key;
    }
  }
  return null;
}

export function resolveWclapWetParamKey(
  params: Record<string, number | string | boolean> | undefined,
  manifestOrSpecsOrPluginId?:
    | { params?: readonly WclapParamDescriptor[] }
    | readonly WclapParamDescriptor[]
    | string
    | null,
): string | null {
  const rawKey = findWclapWetParamKey(params, manifestOrSpecsOrPluginId);
  if (!rawKey) return null;
  if (typeof manifestOrSpecsOrPluginId === 'string') {
    const desc = resolveWclapParamDescriptor(manifestOrSpecsOrPluginId, rawKey);
    if (desc) return String(desc.id);
  } else if (Array.isArray(manifestOrSpecsOrPluginId)) {
    const match = manifestOrSpecsOrPluginId.find(
      (s) => (s.key ?? String(s.id)) === rawKey || String(s.id) === rawKey,
    );
    if (match) return String(match.id);
  } else if (
    manifestOrSpecsOrPluginId &&
    typeof manifestOrSpecsOrPluginId === 'object' &&
    'params' in manifestOrSpecsOrPluginId &&
    Array.isArray(manifestOrSpecsOrPluginId.params)
  ) {
    const match = manifestOrSpecsOrPluginId.params.find(
      (s) => (s.key ?? String(s.id)) === rawKey || String(s.id) === rawKey,
    );
    if (match) return String(match.id);
  }
  return rawKey;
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
  const range = getDeviceParamRange(device.kind, paramKey, device.pluginId);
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
    nextParams[pKey] = scaleDeviceAutomationUiValue(device.kind, pKey, norm, 0, device.pluginId);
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
    valueNorm: normalizeDeviceParam(device.kind, paramKey, rawValue, device.pluginId),
    baseNorm: normalizeDeviceParam(device.kind, paramKey, baseRaw, device.pluginId),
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

/* ============================================================================
   WORD-LEVEL TRAPEZOIDAL AUTOMATION (Stock Devices + Mounted .wclap Plugins)
   ============================================================================ */

export interface WordTrapezoidOptions {
  startSec: number;
  endSec: number;
  baseNorm: number;
  peakNorm: number;
  rampSec?: number;
  idPrefix?: string;
}

/**
 * Builds an exact 4-point trapezoidal automation envelope strictly scoped to `[startSec, endSec]`:
 * `[startSec - ramp, base] → [startSec, peak] → [endSec, peak] → [endSec + ramp, base]`.
 */
export function buildWordTrapezoidPoints(opts: WordTrapezoidOptions): AutomationPoint[] {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const rawStart = Math.max(0, Number.isFinite(opts.startSec) ? opts.startSec : 0);
  const rawEnd = Math.max(rawStart + 0.02, Number.isFinite(opts.endSec) ? opts.endSec : rawStart + 0.2);
  const span = rawEnd - rawStart;
  const requestedRamp =
    opts.rampSec !== undefined && Number.isFinite(opts.rampSec) && opts.rampSec > 0
      ? opts.rampSec
      : 0.025;
  const ramp = Math.max(0.005, Math.min(requestedRamp, Math.max(0.025, span * 0.5)));

  const preT = rawStart >= ramp ? Number((rawStart - ramp).toFixed(4)) : 0;
  const inT =
    rawStart > preT + 0.0005
      ? Number(rawStart.toFixed(4))
      : Number(Math.min(rawEnd - 0.005, preT + Math.min(0.005, span * 0.2)).toFixed(4));
  const outT = Number(Math.max(inT + 0.005, rawEnd).toFixed(4));
  const postT = Number((outT + ramp).toFixed(4));

  const base = Number(clamp01(opts.baseNorm).toFixed(5));
  const peak = Number(clamp01(opts.peakNorm).toFixed(5));
  const prefix = opts.idPrefix ?? `wtrap-${Math.round(inT * 1000)}-${Math.round(outT * 1000)}`;

  return [
    { id: `${prefix}-pre`, time: preT, value: base, curve: 0 },
    { id: `${prefix}-in`, time: inT, value: peak, curve: 0 },
    { id: `${prefix}-out`, time: outT, value: peak, curve: 0 },
    { id: `${prefix}-post`, time: postT, value: base, curve: 0 },
  ];
}

export interface WordTargetParamOption {
  paramKey: string;
  name: string;
  min: number;
  max: number;
  baseRaw: number;
  peakRaw: number;
  isWetParam: boolean;
}

function formatStockParamName(key: string): string {
  const words: string[] = [];
  let cur = '';
  for (let i = 0; i < key.length; i++) {
    const ch = key[i];
    if (ch === '_' || ch === '-' || ch === ' ') {
      if (cur) {
        words.push(cur);
        cur = '';
      }
      continue;
    }
    const prev = i > 0 ? key[i - 1] : '';
    if (ch >= 'A' && ch <= 'Z' && prev >= 'a' && prev <= 'z' && cur) {
      words.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur) words.push(cur);
  return words.map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : '')).join(' ');
}

function computeDefaultWordPeak(
  min: number,
  max: number,
  currentRaw: number,
  isWetParam: boolean,
  explicitDefault?: number,
): { baseRaw: number; peakRaw: number } {
  const span = max > min ? max - min : 1;
  const clampedCur = Math.max(min, Math.min(max, Number.isFinite(currentRaw) ? currentRaw : min));
  if (isWetParam) {
    const baseRaw = min;
    const activeTarget =
      explicitDefault !== undefined && Number.isFinite(explicitDefault)
        ? explicitDefault
        : clampedCur > min + span * 0.1
          ? clampedCur
          : min + span * 0.72;
    const peakRaw = Math.max(min + span * 0.25, Math.min(max, activeTarget));
    return { baseRaw, peakRaw };
  }
  const baseRaw = clampedCur;
  const step = span * 0.35;
  const peakRaw =
    baseRaw + step <= max
      ? Math.min(max, baseRaw + step)
      : Math.max(min, baseRaw - step);
  return { baseRaw, peakRaw };
}

/**
 * Lists all automatable parameters for any stock device or mounted `.wclap` plugin,
 * placing wet/mix parameters first and resolving exact `[min, max]` ranges & numeric IDs.
 */
export function listAutomatableDeviceParams(device: Device): WordTargetParamOption[] {
  const out: WordTargetParamOption[] = [];
  if (device.kind === 'wclap') {
    const wetKey = resolveWclapWetParamKey(device.params, device.pluginId);
    const specs = getWclapParamSpecs(device.pluginId);
    if (specs && specs.length > 0) {
      for (const spec of specs) {
        if (spec.readonly || spec.hidden) continue;
        if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max) || spec.max <= spec.min) {
          continue;
        }
        const paramKey = String(spec.id);
        const rawFromDev =
          device.params?.[paramKey] ??
          (spec.key ? device.params?.[spec.key] : undefined) ??
          spec.default ??
          spec.defaultValue ??
          spec.min;
        const curRaw = typeof rawFromDev === 'number' && Number.isFinite(rawFromDev) ? rawFromDev : spec.min;
        const isWetParam =
          wetKey === paramKey || WCLAP_WET_PARAM_NAMES.has(spec.name.trim().toLowerCase());
        const { baseRaw, peakRaw } = computeDefaultWordPeak(spec.min, spec.max, curRaw, isWetParam);
        out.push({
          paramKey,
          name: spec.name,
          min: spec.min,
          max: spec.max,
          baseRaw,
          peakRaw,
          isWetParam,
        });
      }
    } else {
      for (const [k, v] of Object.entries(device.params ?? {})) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        if (!isDeviceParamAutomatable('wclap', k)) continue;
        const desc = resolveWclapParamDescriptor(device.pluginId, k);
        const min = desc && Number.isFinite(desc.min) ? desc.min : 0;
        const max = desc && Number.isFinite(desc.max) && desc.max > min ? desc.max : 1;
        const isWetParam = wetKey === k || WCLAP_WET_PARAM_NAMES.has((desc?.name ?? k).trim().toLowerCase());
        const { baseRaw, peakRaw } = computeDefaultWordPeak(min, max, v, isWetParam);
        out.push({
          paramKey: desc ? String(desc.id) : k,
          name: desc?.name ?? formatStockParamName(k),
          min,
          max,
          baseRaw,
          peakRaw,
          isWetParam,
        });
      }
    }
    out.sort((a, b) => Number(b.isWetParam) - Number(a.isWetParam));
    return out;
  }

  const wetSpec = DEVICE_WET_PARAM[device.kind];
  const seen = new Set<string>();
  const pushStockKey = (key: string) => {
    if (seen.has(key) || !isDeviceParamAutomatable(device.kind, key)) return;
    const range = getDeviceParamRange(device.kind, key);
    if (!range || range.max <= range.min) return;
    seen.add(key);
    const curRaw = getBaseDeviceParamValue(device, key);
    const isWetParam = Boolean(wetSpec && wetSpec.key === key);
    const { baseRaw, peakRaw } = computeDefaultWordPeak(
      range.min,
      range.max,
      curRaw,
      isWetParam,
      isWetParam ? Math.max(curRaw, wetSpec!.activeDefault) : undefined,
    );
    out.push({
      paramKey: key,
      name: formatStockParamName(key),
      min: range.min,
      max: range.max,
      baseRaw,
      peakRaw,
      isWetParam,
    });
  };

  if (wetSpec) pushStockKey(wetSpec.key);
  if (device.kind === 'eq') {
    pushStockKey('b4Gain');
    pushStockKey('b6Gain');
    pushStockKey('outputDb');
  }
  for (const [k, v] of Object.entries(device.params ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      pushStockKey(k);
    }
  }
  const defs = DEFAULT_DEVICE_PARAMS[device.kind] as Record<string, unknown> | undefined;
  if (defs) {
    for (const [k, v] of Object.entries(defs)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        pushStockKey(k);
      }
    }
  }
  return out;
}

/**
 * Resolves the canonical target parameter for a word-level FX throw on any stock device
 * or mounted `.wclap` plugin (using `resolveWclapParamDescriptor` / `resolveWclapWetParamKey`).
 */
export function resolveWordTargetParam(
  device: Device,
  explicitParamKey?: string,
): WordTargetParamOption | null {
  const options = listAutomatableDeviceParams(device);
  if (explicitParamKey && explicitParamKey.trim().length > 0) {
    const trimmed = explicitParamKey.trim();
    if (device.kind === 'wclap') {
      const desc = resolveWclapParamDescriptor(device.pluginId, trimmed);
      if (desc && !desc.readonly) {
        const paramKey = String(desc.id);
        const found = options.find((o) => o.paramKey === paramKey);
        if (found) return found;
        const min = Number.isFinite(desc.min) ? desc.min : 0;
        const max = Number.isFinite(desc.max) && desc.max > min ? desc.max : 1;
        const rawCur = device.params?.[paramKey] ?? desc.default ?? desc.defaultValue ?? min;
        const curNum = typeof rawCur === 'number' && Number.isFinite(rawCur) ? rawCur : min;
        const isWetParam = WCLAP_WET_PARAM_NAMES.has(desc.name.trim().toLowerCase());
        const { baseRaw, peakRaw } = computeDefaultWordPeak(min, max, curNum, isWetParam);
        return { paramKey, name: desc.name, min, max, baseRaw, peakRaw, isWetParam };
      }
    }
    const direct = options.find(
      (o) => o.paramKey === trimmed || o.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (direct) return direct;
  }
  return options[0] ?? null;
}

export interface WordTargetedAutomationOptions {
  trackId: string;
  device: Device;
  paramKey?: string;
  startSec: number;
  endSec: number;
  peakRaw?: number;
  baseRaw?: number;
  rampSec?: number;
  existingLane?: AutomationLane | null;
  totalDuration?: number;
  autoMode?: AutoMode;
}

export interface WordTargetedAutomationResult {
  lane: AutomationLane;
  paramKey: string;
  paramName: string;
  isWetParam: boolean;
  min: number;
  max: number;
  baseRaw: number;
  peakRaw: number;
  points: AutomationPoint[];
}

/**
 * Constructs a 4-point trapezoidal automation lane strictly scoped to `[startSec, endSec]`
 * for any stock device parameter or mounted `.wclap` plugin wet/mix/parameter, preserving
 * non-overlapping word envelopes on the same lane.
 */
export function applyWordTargetedAutomation(
  opts: WordTargetedAutomationOptions,
): WordTargetedAutomationResult {
  const target = resolveWordTargetParam(opts.device, opts.paramKey);
  if (!target) {
    throw new Error(`No automatable parameter found on ${opts.device.name}`);
  }

  const clampRange = (v: number) => Math.max(target.min, Math.min(target.max, v));
  const baseRaw =
    opts.baseRaw !== undefined && Number.isFinite(opts.baseRaw)
      ? clampRange(opts.baseRaw)
      : target.baseRaw;
  const peakRaw =
    opts.peakRaw !== undefined && Number.isFinite(opts.peakRaw)
      ? clampRange(opts.peakRaw)
      : target.peakRaw;

  const baseNorm = normalizeDeviceParam(opts.device.kind, target.paramKey, baseRaw, opts.device.pluginId);
  const peakNorm = normalizeDeviceParam(opts.device.kind, target.paramKey, peakRaw, opts.device.pluginId);

  const trapPoints = buildWordTrapezoidPoints({
    startSec: opts.startSec,
    endSec: opts.endSec,
    baseNorm,
    peakNorm,
    rampSec: opts.rampSec,
    idPrefix: `wfx-${opts.device.id}-${target.paramKey}-${Math.round(Math.max(0, opts.startSec) * 1000)}`,
  });

  const winStart = trapPoints[0].time;
  const winEnd = trapPoints[trapPoints.length - 1].time;
  const existing = opts.existingLane ?? null;
  const preserved = (existing?.points ?? []).filter(
    (p) => p.time < winStart - 0.002 || p.time > winEnd + 0.002,
  );

  const merged = [...preserved, ...trapPoints].sort((a, b) => a.time - b.time);
  const deduped: AutomationPoint[] = [];
  for (const pt of merged) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.time - pt.time) < 1e-4) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }

  const clampedBaseNorm = Number(Math.max(0, Math.min(1, baseNorm)).toFixed(5));
  if (deduped.length === 0 || deduped[0].time > 0.005) {
    deduped.unshift({ id: 'pt-start', time: 0, value: clampedBaseNorm, curve: 0 });
  }
  const totalDur = Math.max(
    Number.isFinite(opts.totalDuration) ? Number(opts.totalDuration) : 0,
    winEnd + 0.05,
  );
  if (deduped[deduped.length - 1].time < totalDur - 0.005) {
    deduped.push({
      id: 'pt-end',
      time: Number(totalDur.toFixed(4)),
      value: clampedBaseNorm,
      curve: 0,
    });
  }

  const param = `device:${opts.device.id}:${target.paramKey}`;
  const lane: AutomationLane = {
    id: existing?.id ?? `auto-${opts.trackId}-${param}`,
    trackId: opts.trackId,
    param,
    deviceId: opts.device.id,
    paramKey: target.paramKey,
    mode: existing?.mode ?? opts.autoMode ?? 'read',
    visible: true,
    trimOffset: existing?.trimOffset ?? 0,
    trimDb: existing?.trimDb ?? 0,
    points: deduped,
  };

  return {
    lane,
    paramKey: target.paramKey,
    paramName: target.name,
    isWetParam: target.isWetParam,
    min: target.min,
    max: target.max,
    baseRaw,
    peakRaw,
    points: trapPoints,
  };
}

/* ============================================================================
   RETROSPECTIVE AUTOMATION GESTURE RING BUFFER (Bounded 60s Ring for .c1-retro-btn)
   ============================================================================ */

export const MAX_RETRO_GESTURES = 512;
export const RETRO_GESTURE_WINDOW_MS = 60_000;

export interface RetrospectiveGesture {
  trackId: string;
  param: string;
  valueNorm: number;
  timeSec: number;
  wallMs: number;
  deviceId?: string;
  paramKey?: string;
}

const retroGestureRing: RetrospectiveGesture[] = [];
const retroGestureListeners = new Set<(count: number) => void>();

function notifyRetroGestureListeners(): void {
  const count = retroGestureRing.length;
  for (const listener of retroGestureListeners) {
    try {
      listener(count);
    } catch (err) {
      console.warn('[window] retro gesture listener failed', err);
    }
  }
}

export function subscribeRetrospectiveGestures(listener: (count: number) => void): () => void {
  retroGestureListeners.add(listener);
  listener(retroGestureRing.length);
  return () => {
    retroGestureListeners.delete(listener);
  };
}

export function recordAutomationGesture(
  entry: Omit<RetrospectiveGesture, 'wallMs'> & { wallMs?: number },
): void {
  if (!entry.trackId || !entry.param || !Number.isFinite(entry.valueNorm) || !Number.isFinite(entry.timeSec)) {
    return;
  }
  const now = entry.wallMs ?? Date.now();
  const cutoff = now - RETRO_GESTURE_WINDOW_MS;
  while (retroGestureRing.length > 0 && retroGestureRing[0].wallMs < cutoff) {
    retroGestureRing.shift();
  }
  const norm = Math.max(0, Math.min(1, Number(entry.valueNorm.toFixed(5))));
  const timeSec = Math.max(0, Number(entry.timeSec.toFixed(4)));
  const last = retroGestureRing[retroGestureRing.length - 1];
  if (
    last &&
    last.trackId === entry.trackId &&
    last.param === entry.param &&
    Math.abs(last.timeSec - timeSec) < 0.015 &&
    now - last.wallMs < 35
  ) {
    last.valueNorm = norm;
    last.wallMs = now;
    return;
  }
  retroGestureRing.push({
    trackId: entry.trackId,
    param: entry.param,
    valueNorm: norm,
    timeSec,
    wallMs: now,
    ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
    ...(entry.paramKey ? { paramKey: entry.paramKey } : {}),
  });
  if (retroGestureRing.length > MAX_RETRO_GESTURES) {
    retroGestureRing.splice(0, retroGestureRing.length - MAX_RETRO_GESTURES);
  }
  notifyRetroGestureListeners();
}

export function getRetrospectiveGestures(opts?: {
  trackId?: string;
  windowMs?: number;
  nowMs?: number;
}): RetrospectiveGesture[] {
  const now = opts?.nowMs ?? Date.now();
  const cutoff = now - (opts?.windowMs ?? RETRO_GESTURE_WINDOW_MS);
  return retroGestureRing.filter(
    (g) => g.wallMs >= cutoff && (!opts?.trackId || g.trackId === opts.trackId),
  );
}

export function getRetrospectiveGestureSummary(
  trackId?: string,
  windowMs = RETRO_GESTURE_WINDOW_MS,
): { count: number; paramCount: number; trackIds: string[] } {
  const items = getRetrospectiveGestures({ trackId, windowMs });
  const params = new Set<string>();
  const tracks = new Set<string>();
  for (const g of items) {
    params.add(`${g.trackId}:${g.param}`);
    tracks.add(g.trackId);
  }
  return { count: items.length, paramCount: params.size, trackIds: Array.from(tracks) };
}

export function clearRetrospectiveGestures(trackId?: string): void {
  if (!trackId) {
    if (retroGestureRing.length === 0) return;
    retroGestureRing.length = 0;
  } else {
    let writeIdx = 0;
    for (let i = 0; i < retroGestureRing.length; i++) {
      if (retroGestureRing[i].trackId !== trackId) {
        retroGestureRing[writeIdx++] = retroGestureRing[i];
      }
    }
    if (writeIdx === retroGestureRing.length) return;
    retroGestureRing.length = writeIdx;
  }
  notifyRetroGestureListeners();
}

export function buildRetrospectiveAutomationLanes(opts: {
  trackId?: string;
  existingLanes: readonly AutomationLane[];
  tracks?: readonly DAWTrack[];
  totalDuration: number;
  windowMs?: number;
  nowMs?: number;
}): { lanes: AutomationLane[]; capturedPoints: number; targetTrackIds: string[] } {
  const recent = getRetrospectiveGestures({
    trackId: opts.trackId,
    windowMs: opts.windowMs,
    nowMs: opts.nowMs,
  });
  if (recent.length === 0) {
    return { lanes: [], capturedPoints: 0, targetTrackIds: [] };
  }

  const grouped = new Map<string, RetrospectiveGesture[]>();
  for (const g of recent) {
    const key = `${g.trackId}\0${g.param}`;
    const list = grouped.get(key);
    if (list) list.push(g);
    else grouped.set(key, [g]);
  }

  const lanes: AutomationLane[] = [];
  const trackIds = new Set<string>();
  let capturedPoints = 0;
  const safeDur = Math.max(0.5, Number.isFinite(opts.totalDuration) ? opts.totalDuration : 60);

  for (const [, gestures] of grouped.entries()) {
    const sample = gestures[0];
    trackIds.add(sample.trackId);
    const existing = opts.existingLanes.find(
      (l) => l.trackId === sample.trackId && l.param === sample.param,
    );
    const track = opts.tracks?.find((t) => t.id === sample.trackId);

    // If all gestures were tweaked while paused at one playhead time, spread slightly by wall time
    const allSameTime = gestures.every((g) => Math.abs(g.timeSec - sample.timeSec) < 0.005);
    const originWall = gestures[0].wallMs;
    const newPts: AutomationPoint[] = gestures.map((g, idx) => {
      const relWallSec = allSameTime && gestures.length > 1 ? (g.wallMs - originWall) / 1000 : 0;
      const t = Math.max(0, Math.min(safeDur, Number((g.timeSec + relWallSec).toFixed(4))));
      return {
        id: `retro-pt-${g.wallMs.toString(36)}-${idx}`,
        time: t,
        value: g.valueNorm,
        curve: 0,
      };
    });

    const minT = Math.min(...newPts.map((p) => p.time));
    const maxT = Math.max(...newPts.map((p) => p.time));
    const preserved = (existing?.points ?? []).filter(
      (p) => p.time < minT - 0.01 || p.time > maxT + 0.01,
    );
    const merged = [...preserved, ...newPts].sort((a, b) => a.time - b.time);
    const deduped: AutomationPoint[] = [];
    for (const pt of merged) {
      const prev = deduped[deduped.length - 1];
      if (prev && Math.abs(prev.time - pt.time) < 0.01) {
        deduped[deduped.length - 1] = pt;
      } else {
        deduped.push(pt);
      }
    }

    if (deduped.length > 0 && deduped[0].time > 0.01) {
      deduped.unshift({ id: 'pt-start', time: 0, value: deduped[0].value, curve: 0 });
    }
    if (deduped.length > 0 && deduped[deduped.length - 1].time < safeDur - 0.01) {
      deduped.push({
        id: 'pt-end',
        time: Number(safeDur.toFixed(3)),
        value: deduped[deduped.length - 1].value,
        curve: 0,
      });
    }

    capturedPoints += newPts.length;
    lanes.push({
      id: existing?.id ?? `auto-${sample.trackId}-${sample.param}`,
      trackId: sample.trackId,
      param: sample.param,
      ...(sample.deviceId ? { deviceId: sample.deviceId } : existing?.deviceId ? { deviceId: existing.deviceId } : {}),
      ...(sample.paramKey ? { paramKey: sample.paramKey } : existing?.paramKey ? { paramKey: existing.paramKey } : {}),
      mode: existing?.mode ?? track?.autoMode ?? 'read',
      visible: true,
      trimOffset: existing?.trimOffset ?? 0,
      trimDb: existing?.trimDb ?? 0,
      points: deduped,
    });
  }

  return { lanes, capturedPoints, targetTrackIds: Array.from(trackIds) };
}
