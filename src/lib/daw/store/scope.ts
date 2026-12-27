import { useDawStore } from './index';
import { getDeviceParamRange, type WclapParamDescriptor } from '../host';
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
  manifestOrSpecs?: { id?: string; params?: readonly WclapParamDescriptor[] } | readonly WclapParamDescriptor[] | string,
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  if (!win) return false;
  const existingDev = st.tracks
    .find((t) => t.id === trackId)
    ?.devices?.find((d) => d.id === deviceId);
  const manifestObj =
    manifestOrSpecs && typeof manifestOrSpecs === 'object' && !Array.isArray(manifestOrSpecs)
      ? (manifestOrSpecs as { id?: string; params?: readonly WclapParamDescriptor[] })
      : null;
  const pluginId =
    (typeof manifestOrSpecs === 'string'
      ? manifestOrSpecs
      : typeof manifestObj?.id === 'string'
        ? manifestObj.id
        : undefined) ?? existingDev?.pluginId;
  const wetKey = findWclapWetParamKey(initialParams, manifestOrSpecs ?? pluginId);
  if (!wetKey) return false;
  const range = getDeviceParamRange('wclap', wetKey, pluginId);
  const dryBase = range ? range.min : 0;
  const span = range && range.max > range.min ? range.max - range.min : 1;
  const rawActive = initialParams[wetKey];
  const activeWet =
    typeof rawActive === 'number' && Number.isFinite(rawActive) && rawActive > dryBase + span * 0.01
      ? rawActive
      : dryBase + span * 0.5;
  st.updateTrackDevice(trackId, deviceId, { params: { [wetKey]: dryBase } });
  const freshDev = useDawStore
    .getState()
    .tracks.find((t) => t.id === trackId)
    ?.devices?.find((d) => d.id === deviceId);
  if (!freshDev) return false;
  const lane = buildDeviceParamWindowLane(trackId, freshDev, wetKey, activeWet, null, win, dryBase);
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

export function applyScopedSpatial(
  trackId: string,
  partial: Partial<Spatial>,
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  const track = st.tracks.find((t) => t.id === trackId);
  if (!win || !track) {
    st.updateTrackSpatial(trackId, partial);
    return false;
  }

  const coordKeys = SPATIAL_WINDOW_PARAMS.filter(
    (k) => typeof partial[k] === 'number' && Number.isFinite(partial[k] as number),
  );
  if (coordKeys.length === 0) {
    st.updateTrackSpatial(trackId, partial);
    return false;
  }

  // Apply non-coordinate flags (e.g., enabled / mode / binaural / roomPreset) without overwriting base coords
  const flagsOnly: Partial<Spatial> = {};
  if (partial.enabled !== undefined) flagsOnly.enabled = partial.enabled;
  if (partial.mode !== undefined) flagsOnly.mode = partial.mode;
  if (partial.binaural !== undefined) flagsOnly.binaural = partial.binaural;
  if (partial.roomPreset !== undefined) flagsOnly.roomPreset = partial.roomPreset;
  if (partial.orbitHz !== undefined) flagsOnly.orbitHz = partial.orbitHz;
  if (partial.orbitKeyframes !== undefined) flagsOnly.orbitKeyframes = partial.orbitKeyframes;
  if (!track.spatial?.enabled && partial.enabled !== false) {
    flagsOnly.enabled = true;
    if (!track.spatial?.mode && !partial.mode) {
      flagsOnly.mode = DEFAULT_SPATIAL.mode;
      flagsOnly.binaural = true;
    }
  }
  if (Object.keys(flagsOnly).length > 0) {
    st.updateTrackSpatial(trackId, flagsOnly);
  }

  const latestTrack = useDawStore.getState().tracks.find((t) => t.id === trackId) ?? track;
  for (const key of coordKeys) {
    const rawVal = partial[key] as number;
    const existingLane = useDawStore
      .getState()
      .automationLanes.find((l) => l.trackId === trackId && l.param === `spatial:${key}`);
    const nextLane = buildSpatialWindowLane(latestTrack, key as SpatialWindowParam, rawVal, existingLane, win);
    useDawStore.getState().upsertAutomationLane(nextLane);
  }
  return true;
}

export function applyScopedSculpt(
  trackId: string,
  updater: Partial<WaveSculptState> | ((prev: WaveSculptState) => WaveSculptState),
): boolean {
  const st = useDawStore.getState();
  const win = getActiveSectionSelection(st.selection, st.duration);
  if (!win) {
    st.updateTrackSculpt(trackId, updater);
    return false;
  }
  if (trackId === 'master') {
    st.updateSectionSculpt(updater);
    return true;
  }
  const dur = st.duration > 0 ? st.duration : 60;
  const normRegion: [number, number] = [
    Math.max(0, Math.min(1, win.start / dur)),
    Math.max(0, Math.min(1, win.end / dur)),
  ];
  st.updateTrackSculpt(trackId, (prev) => {
    const patch = typeof updater === 'function' ? updater(prev) : updater;
    return {
      ...prev,
      ...patch,
      region: normRegion,
    };
  });
  return true;
}
