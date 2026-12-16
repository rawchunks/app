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