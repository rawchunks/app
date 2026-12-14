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