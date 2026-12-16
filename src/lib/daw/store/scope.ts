import { useDawStore } from './index';
import {
  DEFAULT_SPATIAL,
  type Device,
  type DeviceKind,
  type Spatial,
  type WaveSculptState,
} from '../types';
import {
  DEVICE_WET_PARAM,
  SPATIAL_WINDOW_PARAMS,
  buildDeviceParamWindowLane,
  buildSpatialWindowLane,
  buildTrackWindowLane,
  findWclapWetParamKey,
  getActiveSectionSelection,
  isDeviceParamAutomatable,
  type SpatialWindowParam,
  type TrackWindowParam,
} from '../window';

export function applyScopedTrackParam(
  trackId: string,
  param: TrackWindowParam,
  rawValue: number,
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  if (!win) {
    if (param === 'volume' || param === 'pan') {
      st.updateTrackMixer(trackId, { [param]: rawValue });
    } else {
      st.updateTrackBus(trackId, { [param]: rawValue });
    }
    return false;
  }
  const track = st.tracks.find((t) => t.id === trackId);
  if (!track) return false;
  const existingLane = st.automationLanes.find(
    (l) =>
      l.trackId === trackId &&
      (l.param === param || (param === 'volume' && l.param === 'volumeDb')),
  );
  const nextLane = buildTrackWindowLane(track, param, rawValue, existingLane, win);
  st.upsertAutomationLane(nextLane);
  return true;
}

export function addScopedDevice(
  trackId: string,
  kind: DeviceKind,
  preset?: string,
): Device {
  const st = useDawStore.getState();
  const created = st.addTrackDevice(trackId, kind, preset);
  const win = getActiveSectionSelection(st.selection, st.duration);
  if (!win) return created;

  const wetSpec = DEVICE_WET_PARAM[kind];
  if (wetSpec) {
    const rawInitial = created.params?.[wetSpec.key];
    const activeWet =
      typeof rawInitial === 'number' && Number.isFinite(rawInitial) && rawInitial > 0.01
        ? rawInitial
        : wetSpec.activeDefault;
    st.updateTrackDevice(trackId, created.id, {
      params: { [wetSpec.key]: 0 },
    });
    const freshDev =
      useDawStore
        .getState()
        .tracks.find((t) => t.id === trackId)
        ?.devices?.find((d) => d.id === created.id) ?? {
        ...created,
        params: { ...created.params, [wetSpec.key]: 0 },
      };
    const lane = buildDeviceParamWindowLane(
      trackId,
      freshDev,
      wetSpec.key,
      activeWet,
      null,
      win,
      0,
    );
    useDawStore.getState().upsertAutomationLane(lane);
  }
  return created;
}

export function scopeInstalledWclapPlugin(
  trackId: string,
  deviceId: string,
  initialParams: Record<string, number>,
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  if (!win) return false;
  const wetKey = findWclapWetParamKey(initialParams);
  if (!wetKey) return false;
  const activeWet =
    typeof initialParams[wetKey] === 'number' && Number.isFinite(initialParams[wetKey]) && initialParams[wetKey] > 0.01
      ? initialParams[wetKey]
      : 0.5;
  st.updateTrackDevice(trackId, deviceId, { params: { [wetKey]: 0 } });
  const freshDev = useDawStore
    .getState()
    .tracks.find((t) => t.id === trackId)
    ?.devices?.find((d) => d.id === deviceId);
  if (!freshDev) return false;
  const lane = buildDeviceParamWindowLane(trackId, freshDev, wetKey, activeWet, null, win, 0);
  useDawStore.getState().upsertAutomationLane(lane);
  return true;
}

export function updateScopedDeviceParams(
  trackId: string,
  deviceId: string,
  patch: Record<string, number | string | boolean>,
  extraPartial?: Partial<Device>,
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  const track = st.tracks.find((t) => t.id === trackId);
  const device = track?.devices?.find((d) => d.id === deviceId);
  if (!win || !device) {
    st.updateTrackDevice(trackId, deviceId, {
      ...extraPartial,
      params: patch,
    });
    return false;
  }

  const discretePatch: Record<string, number | string | boolean> = {};
  const numericEntries: Array<[string, number]> = [];
  for (const [key, val] of Object.entries(patch)) {
    if (typeof val === 'number' && Number.isFinite(val) && isDeviceParamAutomatable(device.kind, key)) {
      numericEntries.push([key, val]);
    } else {
      discretePatch[key] = val;
    }
  }

  const hasDiscrete = Object.keys(discretePatch).length > 0;
  const hasExtra = Boolean(
    extraPartial &&
      Object.keys(extraPartial).some((k) => k !== 'params'),
  );
  if (hasDiscrete || hasExtra) {
    const cleanExtra: Partial<Device> = { ...(extraPartial ?? {}) };
    delete cleanExtra.params;
    st.updateTrackDevice(trackId, deviceId, {
      ...cleanExtra,
      ...(hasDiscrete ? { params: discretePatch } : {}),
    });
  }

  const latestState = useDawStore.getState();
  const latestDev =
    latestState.tracks
      .find((t) => t.id === trackId)
      ?.devices?.find((d) => d.id === deviceId) ?? device;

  for (const [paramKey, rawVal] of numericEntries) {
    const paramName = `device:${deviceId}:${paramKey}`;
    const existingLane = useDawStore
      .getState()
      .automationLanes.find((l) => l.trackId === trackId && l.param === paramName);
    const nextLane = buildDeviceParamWindowLane(
      trackId,
      latestDev,
      paramKey,
      rawVal,
      existingLane,
      win,
    );
    useDawStore.getState().upsertAutomationLane(nextLane);
  }
  return numericEntries.length > 0;
}