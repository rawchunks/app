import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import { applyScopedSpatial } from '@/lib/daw/store/scope';
import { secondsPerBar } from '@/lib/daw/snap';
import { getActiveSectionSelection, readScopedTrackSpatial } from '@/lib/daw/window';
import { dspHost } from '@/lib/daw/host';
import { wclapHost, type OrbitTrajectoryKeyframe } from '@/lib/daw/wclap';
import {
  DEFAULT_SPATIAL,
  type DAWTrack,
  type Device,
  type OrbitKeyframe,
  type Spatial,
} from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor, inferTrackRole } from '@/lib/daw/palette';
import { colorAlpha, readPluginPalette, tokenColor } from '@/components/daw/theme';
import { Tooltip } from '@/components/ui/tooltip';

export interface SpatialStageProps {
  compact?: boolean;
  onSelectTrack?: (trackId: string) => void;
}

interface StageNode {
  track: DAWTrack;
  code: string;
  color: string;
  azimuth: number;
  elevation: number;
  distance: number;
  spread: number;
  roomSize: number;
  mode: Spatial['mode'];
  enabled: boolean;
  orbitKeyframes: OrbitKeyframe[];
  orbitHz: number;
  hasOrbitPlugin: boolean;
}

type OrbitPresetId = 'static' | 'slowOrbit' | 'figure8' | 'frontArc' | 'risingSpiral';

interface OrbitPresetSpec {
  id: OrbitPresetId;
  label: string;
  desc: string;
  waypoints: ReadonlyArray<{ frac: number; azimuth: number; elevation: number; distance: number }>;
}

const ORBIT_PLUGIN_ID = 'space.rawchunks.space';
const MIN_STAGE_DIST = 0.2;
const MAX_STAGE_DIST = 8.0;
const MAX_ORB_KEYFRAMES = 64;

const ORBIT_PRESETS: readonly OrbitPresetSpec[] = [
  {
    id: 'static',
    label: 'Static',
    desc: 'Hold source at fixed 3D azimuth, elevation, and distance',
    waypoints: [],
  },
  {
    id: 'slowOrbit',
    label: 'Slow Orbit',
    desc: 'Smooth 360° circular 3D orbit around the listener',
    waypoints: [
      { frac: 0, azimuth: 0, elevation: 14, distance: 2.2 },
      { frac: 0.25, azimuth: 90, elevation: 14, distance: 2.2 },
      { frac: 0.5, azimuth: 180, elevation: 14, distance: 2.2 },
      { frac: 0.75, azimuth: -90, elevation: 14, distance: 2.2 },
      { frac: 1, azimuth: 0, elevation: 14, distance: 2.2 },
    ],
  },
  {
    id: 'figure8',
    label: 'Figure-8',
    desc: 'Smooth infinity sweep weaving front-left and front-right',
    waypoints: [
      { frac: 0, azimuth: 0, elevation: 10, distance: 1.5 },
      { frac: 0.17, azimuth: 62, elevation: 24, distance: 2.8 },
      { frac: 0.33, azimuth: 28, elevation: 12, distance: 3.6 },
      { frac: 0.5, azimuth: 0, elevation: 4, distance: 1.5 },
      { frac: 0.67, azimuth: -62, elevation: 24, distance: 2.8 },
      { frac: 0.83, azimuth: -28, elevation: 12, distance: 3.6 },
      { frac: 1, azimuth: 0, elevation: 10, distance: 1.5 },
    ],
  },
  {
    id: 'frontArc',
    label: 'Front Arc',
    desc: 'Expressive panoramic arc sweeping across the front stage',
    waypoints: [
      { frac: 0, azimuth: -66, elevation: 12, distance: 2.3 },
      { frac: 0.25, azimuth: 0, elevation: 22, distance: 1.5 },
      { frac: 0.5, azimuth: 66, elevation: 12, distance: 2.3 },
      { frac: 0.75, azimuth: 0, elevation: 6, distance: 1.9 },
      { frac: 1, azimuth: -66, elevation: 12, distance: 2.3 },
    ],
  },
  {
    id: 'risingSpiral',
    label: 'Spiral',
    desc: 'Helical orbit spiraling inward and upward overhead',
    waypoints: [
      { frac: 0, azimuth: 0, elevation: -16, distance: 4.4 },
      { frac: 0.16, azimuth: 90, elevation: 6, distance: 3.5 },
      { frac: 0.33, azimuth: 180, elevation: 28, distance: 2.6 },
      { frac: 0.5, azimuth: -90, elevation: 52, distance: 1.9 },
      { frac: 0.66, azimuth: 0, elevation: 68, distance: 1.4 },
      { frac: 0.83, azimuth: 120, elevation: 24, distance: 3.0 },
      { frac: 1, azimuth: 0, elevation: -16, distance: 4.4 },
    ],
  },
];

export type StagePresetId = 'wide' | 'intimate' | 'vocalFront' | 'concertHall' | 'arena360';

export interface StagePresetSpec {
  id: StagePresetId;
  label: string;
  desc: string;
}

export const STAGE_PRESETS: ReadonlyArray<StagePresetSpec> = [
  {
    id: 'wide',
    label: 'Wide',
    desc: 'Expansive acoustic stage separating lead center, tight low-end, and wide stereo stems',
  },
  {
    id: 'intimate',
    label: 'Intimate',
    desc: 'Warm close-mic room placing every instrument close in front of the listener',
  },
  {
    id: 'vocalFront',
    label: 'Vocal Front',
    desc: 'Forward lead vocal spotlight with recessed panoramic backing accompaniment',
  },
  {
    id: 'concertHall',
    label: 'Hall',
    desc: 'Elevated 3D orchestral dome with deep hall reflections and overhead air',
  },
  {
    id: 'arena360',
    label: '360° Arena',
    desc: 'Full-sphere 360° surround soundfield distributing all tracks around the listener',
  },
];

/**
 * Computes deterministic, role-aware 3D acoustic placements for every track in the stage
 * for each of the 5 multi-track Stage presets (`wide`, `intimate`, `vocalFront`, `concertHall`, `arena360`).
 */
export function buildStagePresetPlacements(
  presetId: StagePresetId,
  tracks: readonly DAWTrack[],
): Record<string, Partial<Spatial>> {
  const result: Record<string, Partial<Spatial>> = {};
  const count = Math.max(1, tracks.length);
  const roleSeen = new Map<string, number>();

  tracks.forEach((track, idx) => {
    const role = track.id === 'master' ? 'master' : inferTrackRole(track.name, track.id);
    const seen = roleSeen.get(role) ?? 0;
    roleSeen.set(role, seen + 1);
    const side = seen % 2 === 0 ? -1 : 1;
    const altSide = idx % 2 === 0 ? -1 : 1;

    if (presetId === 'wide') {
      if (role === 'vocals') {
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: seen === 0 ? 0 : side * 24,
          elevation: 6,
          distance: seen === 0 ? 1.1 : 1.8,
          spread: seen === 0 ? 0.2 : 0.45,
          roomSize: 0.42,
          roomPreset: 'wide',
          orbitKeyframes: [],
        };
      } else if (role === 'bass') {
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: 0,
          elevation: -10,
          distance: 1.6,
          spread: 0.12,
          roomSize: 0.35,
          roomPreset: 'wide',
          orbitKeyframes: [],
        };
      } else if (role === 'drums') {
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: seen === 0 ? 0 : side * 28,
          elevation: 2,
          distance: 2.3,
          spread: 0.48,
          roomSize: 0.42,
          roomPreset: 'wide',
          orbitKeyframes: [],
        };
      } else if (role === 'guitar' || role === 'keys') {
        const baseAz = role === 'guitar' ? -58 : 58;
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: seen === 0 ? baseAz : wrapDeg(baseAz + side * 22),
          elevation: 12,
          distance: 2.7,
          spread: 0.56,
          roomSize: 0.45,
          roomPreset: 'wide',
          orbitKeyframes: [],
        };
      } else {
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: altSide * Math.min(115, 68 + idx * 14),
          elevation: 16,
          distance: 3.1,
          spread: 0.62,
          roomSize: 0.46,
          roomPreset: 'wide',
          orbitKeyframes: [],
        };
      }
      return;
    }

    if (presetId === 'intimate') {
      const fanStep = count > 1 ? ((idx / (count - 1)) - 0.5) * 56 : 0;
      const az =
        role === 'vocals' || role === 'bass'
          ? seen * side * 10
          : role === 'guitar'
            ? -24
            : role === 'keys'
              ? 24
              : Math.round(fanStep);
      result[track.id] = {
        enabled: true,
        mode: 'binaural',
        binaural: true,
        azimuth: clamp(az, -40, 40),
        elevation: role === 'bass' ? -4 : role === 'vocals' ? 4 : 2,
        distance: role === 'vocals' ? 0.8 : role === 'drums' ? 1.4 : 1.15,
        spread: role === 'bass' ? 0.1 : 0.24,
        roomSize: 0.18,
        roomPreset: 'intimate',
        orbitKeyframes: [],
      };
      return;
    }

    if (presetId === 'vocalFront') {
      if (role === 'vocals') {
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: seen === 0 ? 0 : side * 18,
          elevation: seen === 0 ? 10 : 6,
          distance: seen === 0 ? 0.7 : 1.4,
          spread: seen === 0 ? 0.14 : 0.36,
          roomSize: 0.24,
          roomPreset: 'vocalFront',
          orbitKeyframes: [],
        };
      } else {
        const az =
          role === 'bass'
            ? 0
            : role === 'drums'
              ? side * 22
              : role === 'guitar'
                ? -64
                : role === 'keys'
                  ? 64
                  : altSide * Math.min(108, 48 + idx * 16);
        result[track.id] = {
          enabled: true,
          mode: 'binaural',
          binaural: true,
          azimuth: az,
          elevation: role === 'bass' ? -8 : 4,
          distance: role === 'bass' ? 2.4 : 3.2,
          spread: role === 'bass' ? 0.16 : 0.54,
          roomSize: 0.4,
          roomPreset: 'vocalFront',
          orbitKeyframes: [],
        };
      }
      return;
    }

    if (presetId === 'concertHall') {
      const arcAz = count > 1 ? ((idx / (count - 1)) - 0.5) * 124 : 0;
      const az =
        role === 'vocals'
          ? 0
          : role === 'bass'
            ? -18
            : role === 'drums'
              ? 18
              : role === 'guitar'
                ? -48
                : role === 'keys'
                  ? 48
                  : Math.round(arcAz);
      result[track.id] = {
        enabled: true,
        mode: 'hoa',
        binaural: true,
        azimuth: clamp(az, -90, 90),
        elevation: role === 'vocals' ? 14 : role === 'bass' ? 4 : 24 + (idx % 3) * 7,
        distance: role === 'vocals' ? 2.2 : role === 'drums' ? 3.8 : 3.4,
        spread: role === 'bass' ? 0.25 : 0.64,
        roomSize: 0.74,
        roomPreset: 'concertHall',
        orbitKeyframes: [],
      };
      return;
    }

    // arena360: full-sphere 360° surround distribution around the listener
    const angle = role === 'vocals' && seen === 0
      ? 0
      : wrapDeg((idx * (360 / count)) - 180 + (count > 1 ? 180 / count : 0));
    result[track.id] = {
      enabled: true,
      mode: 'hoa',
      binaural: true,
      azimuth: Math.round(angle),
      elevation: role === 'bass' ? -10 : role === 'vocals' ? 14 : 18 + (idx % 4) * 9,
      distance: role === 'vocals' ? 1.8 : 2.8 + (idx % 3) * 0.6,
      spread: role === 'bass' ? 0.2 : 0.58,
      roomSize: 0.62,
      roomPreset: 'arena360',
      orbitKeyframes: [],
    };
  });

  return result;
}

function wrapDeg(deg: number): number {
  let d = deg;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

function shortestDegDelta(from: number, to: number): number {
  return wrapDeg(to - from);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function formatSignedDeg(deg: number): string {
  const rounded = Math.round(deg);
  if (rounded > 0) return `+${rounded}°`;
  return `${rounded}°`;
}

function distToNorm(distM: number): number {
  return clamp((distM - MIN_STAGE_DIST) / (MAX_STAGE_DIST - MIN_STAGE_DIST), 0, 1);
}

function evalCubicBezier(c0: number, c1: number, c2: number, c3: number, u: number): number {
  const om = 1 - u;
  const om2 = om * om;
  const u2 = u * u;
  return om2 * om * c0 + 3 * om2 * u * c1 + 3 * om * u2 * c2 + u2 * u * c3;
}

/**
 * Evaluates the exact same cubic Catmull-Rom / Bezier 3D trajectory used by the 3D Orbit engine.
 */
function evalOrbitBezier(
  kfs: readonly OrbitKeyframe[],
  timeSec: number,
  loopPeriod = true,
): { azimuth: number; elevation: number; distance: number } {
  const n = kfs.length;
  if (n === 0) return { azimuth: 0, elevation: 0, distance: 1 };
  if (n === 1) {
    return { azimuth: kfs[0].azimuth, elevation: kfs[0].elevation, distance: kfs[0].distance };
  }

  const tStart = kfs[0].time;
  const tEnd = kfs[n - 1].time;
  const span = tEnd - tStart;
  let t = timeSec;
  if (loopPeriod && span > 1e-4) {
    t = tStart + ((((timeSec - tStart) % span) + span) % span);
  }

  if (t <= tStart) {
    return { azimuth: kfs[0].azimuth, elevation: kfs[0].elevation, distance: kfs[0].distance };
  }
  if (t >= tEnd) {
    return {
      azimuth: kfs[n - 1].azimuth,
      elevation: kfs[n - 1].elevation,
      distance: kfs[n - 1].distance,
    };
  }

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (kfs[mid].time <= t) lo = mid;
    else hi = mid;
  }

  const p0 = kfs[Math.max(0, lo - 1)];
  const p1 = kfs[lo];
  const p2 = kfs[Math.min(n - 1, lo + 1)];
  const p3 = kfs[Math.min(n - 1, lo + 2)];

  const dt = Math.max(1e-6, p2.time - p1.time);
  const u = clamp((t - p1.time) / dt, 0, 1);

  const az1 = p1.azimuth;
  const az0 = az1 + shortestDegDelta(az1, p0.azimuth);
  const az2 = az1 + shortestDegDelta(az1, p2.azimuth);
  const az3 = az2 + shortestDegDelta(az2, p3.azimuth);

  const evalCoord = (y0: number, y1: number, y2: number, y3: number) => {
    const m1 = 0.5 * (y2 - y0);
    const m2 = 0.5 * (y3 - y1);
    return evalCubicBezier(y1, y1 + m1 / 3, y2 - m2 / 3, y2, u);
  };

  return {
    azimuth: wrapDeg(evalCoord(az0, az1, az2, az3)),
    elevation: clamp(evalCoord(p0.elevation, p1.elevation, p2.elevation, p3.elevation), -90, 90),
    distance: clamp(
      evalCoord(p0.distance, p1.distance, p2.distance, p3.distance),
      MIN_STAGE_DIST,
      MAX_STAGE_DIST,
    ),
  };
}

function buildPresetKeyframes(
  preset: OrbitPresetSpec,
  cycleSec: number,
  songDurationSec: number,
): OrbitKeyframe[] {
  if (preset.waypoints.length === 0) return [];
  const ptsPerCycle = Math.max(1, preset.waypoints.length - 1);
  const desiredSpan = clamp(Math.max(songDurationSec || 60, cycleSec), 4, 600);
  const maxRepeats = Math.max(1, Math.floor((MAX_ORB_KEYFRAMES - 1) / ptsPerCycle));
  let safeCycle = clamp(cycleSec, 4, 32);
  while (safeCycle * maxRepeats < desiredSpan && safeCycle < 32) {
    safeCycle = Math.min(32, safeCycle * 2);
  }
  const repeats = Math.min(maxRepeats, Math.max(1, Math.ceil(desiredSpan / safeCycle)));

  const out: OrbitKeyframe[] = [];
  for (let rep = 0; rep < repeats; rep++) {
    const baseTime = rep * safeCycle;
    const limit = rep === repeats - 1 ? preset.waypoints.length : ptsPerCycle;
    for (let i = 0; i < limit; i++) {
      const wp = preset.waypoints[i];
      out.push({
        time: Number((baseTime + wp.frac * safeCycle).toFixed(3)),
        azimuth: wp.azimuth,
        elevation: wp.elevation,
        distance: wp.distance,
      });
    }
  }
  return out.slice(0, MAX_ORB_KEYFRAMES);
}

function findSingleCycleSpan(kfs: readonly OrbitKeyframe[]): number {
  if (kfs.length < 2) return 0;
  const first = kfs[0];
  for (let i = 2; i < kfs.length; i++) {
    const cur = kfs[i];
    if (
      Math.abs(shortestDegDelta(first.azimuth, cur.azimuth)) < 0.5 &&
      Math.abs(first.elevation - cur.elevation) < 0.5 &&
      Math.abs(first.distance - cur.distance) < 0.05
    ) {
      return Math.max(0.25, cur.time - first.time);
    }
  }
  return Math.max(0.25, kfs[kfs.length - 1].time - first.time);
}

function defaultFanPosition(
  index: number,
  total: number,
  roleCode: string,
): { azimuth: number; distance: number; elevation: number } {
  const baseCode = roleCode.split(' ')[0];
  // Spread default stems cleanly across all quadrants well clear of center head and each other
  if (baseCode === 'VOC') return { azimuth: 26, distance: 3.4, elevation: 14 };
  if (baseCode === 'BAS') return { azimuth: -32, distance: 5.8, elevation: -10 };
  if (baseCode === 'DRM') return { azimuth: -90, distance: 4.8, elevation: 6 };
  if (baseCode === 'GTR') return { azimuth: 66, distance: 4.5, elevation: 8 };
  if (baseCode === 'PNO') return { azimuth: -124, distance: 4.4, elevation: 10 };
  if (baseCode === 'KEY') return { azimuth: -154, distance: 5.4, elevation: 16 };
  if (baseCode === 'SYN') return { azimuth: 146, distance: 5.2, elevation: 18 };
  if (baseCode === 'OTH') return { azimuth: 108, distance: 4.9, elevation: 12 };
  if (total <= 1) return { azimuth: 0, distance: 3.2, elevation: 0 };
  const frac = total > 1 ? index / (total - 1) : 0.5;
  return {
    azimuth: Math.round(-75 + frac * 150),
    distance: Number((3.4 + (index % 3) * 1.1).toFixed(1)),
    elevation: (index % 2 === 0 ? 1 : -1) * 12,
  };
}

const MAX_ORBIT_HZ = 4;

function getActiveOrbitDevices(track?: DAWTrack | null): Device[] {
  if (!track?.devices?.length) return [];
  return track.devices.filter(
    (d) => d.kind === 'wclap' && d.pluginId === ORBIT_PLUGIN_ID && d.enabled && !d.bypassed,
  );
}

export function readOrbitHzFromTrack(track?: DAWTrack | null): number {
  if (typeof track?.spatial?.orbitHz === 'number' && Number.isFinite(track.spatial.orbitHz)) {
    return clamp(track.spatial.orbitHz, 0, MAX_ORBIT_HZ);
  }
  const orbitDevs = getActiveOrbitDevices(track);
  for (const dev of orbitDevs) {
    const liveVal = wclapHost.getInstance(dev.id)?.params.get('4');
    if (typeof liveVal === 'number' && Number.isFinite(liveVal)) {
      return clamp(liveVal, 0, MAX_ORBIT_HZ);
    }
    const storedVal = Number(dev.params?.['4'] ?? dev.params?.orbitHz);
    if (Number.isFinite(storedVal)) {
      return clamp(storedVal, 0, MAX_ORBIT_HZ);
    }
  }
  return 0;
}

export function syncTrackOrbitPlugin(
  track: DAWTrack,
  nextSpatial: Spatial,
  orbitHz: number,
  updateTrackDevice: (
    trackId: string,
    deviceId: string,
    partial: Partial<Device> & { params?: Record<string, number | string | boolean> },
  ) => void,
  opts?: { persistDevice?: boolean; keyframes?: OrbitKeyframe[] },
): void {
  const orbitDevs = getActiveOrbitDevices(track);
  if (orbitDevs.length === 0) return;

  const clampedHz = clamp(orbitHz, 0, MAX_ORBIT_HZ);
  const isStereo = nextSpatial.mode === 'stereo';
  const modeVal = nextSpatial.mode === 'hoa' ? 0 : 1;
  const mixVal = nextSpatial.enabled && !isStereo ? 1 : 0;
  for (const dev of orbitDevs) {
    wclapHost.setParam(dev.id, 0, clamp(nextSpatial.azimuth, -180, 180));
    wclapHost.setParam(dev.id, 1, clamp(nextSpatial.elevation, -90, 90));
    wclapHost.setParam(dev.id, 2, clamp(nextSpatial.distance, MIN_STAGE_DIST, MAX_STAGE_DIST));
    wclapHost.setParam(dev.id, 3, clamp(nextSpatial.spread, 0, 1));
    wclapHost.setParam(dev.id, 4, clampedHz);
    wclapHost.setParam(dev.id, 5, clamp(nextSpatial.roomSize, 0, 1));
    wclapHost.setParam(dev.id, 6, modeVal);
    wclapHost.setParam(dev.id, 7, mixVal);

    if (opts?.persistDevice) {
      updateTrackDevice(track.id, dev.id, {
        params: {
          ...dev.params,
          '0': clamp(nextSpatial.azimuth, -180, 180),
          '1': clamp(nextSpatial.elevation, -90, 90),
          '2': clamp(nextSpatial.distance, MIN_STAGE_DIST, MAX_STAGE_DIST),
          '3': clamp(nextSpatial.spread, 0, 1),
          '4': clampedHz,
          '5': clamp(nextSpatial.roomSize, 0, 1),
          '6': modeVal,
          '7': mixVal,
        },
      });
    }

    if (opts?.keyframes !== undefined) {
      const traj: OrbitTrajectoryKeyframe[] = opts.keyframes.map((k) => ({
        timeSec: k.time,
        azimuthDeg: k.azimuth,
        elevationDeg: k.elevation,
        distance: k.distance,
      }));
      void wclapHost
        .setOrbitKeyframes(dev.id, traj)
        .then((nextStateBase64) => {
          if (nextStateBase64) {
            updateTrackDevice(track.id, dev.id, { stateBase64: nextStateBase64 });
          }
        })
        .catch((err) => console.warn('[Spatial] orbit keyframes sync failed:', err));
    }
  }
}

function polarToGround(
  azimuthDeg: number,
  distance: number,
  cx: number,
  cy: number,
  radius: number,
): { x: number; y: number } {
  const normDist = clamp(0.1 + distToNorm(distance) * 0.86, 0.1, 0.96);
  const rad = ((azimuthDeg - 90) * Math.PI) / 180;
  return {
    x: cx + Math.cos(rad) * normDist * radius,
    y: cy + Math.sin(rad) * normDist * radius,
  };
}

function projectOrb3D(
  azimuthDeg: number,
  elevationDeg: number,
  distance: number,
  cx: number,
  cy: number,
  radius: number,
): { gx: number; gy: number; ox: number; oy: number; liftPx: number } {
  const g = polarToGround(azimuthDeg, distance, cx, cy, radius);
  const liftPx = -(clamp(elevationDeg, -90, 90) / 90) * radius * 0.22;
  return { gx: g.x, gy: g.y, ox: g.x, oy: g.y + liftPx, liftPx };
}

function canvasToPolar(
  x: number,
  y: number,
  cx: number,
  cy: number,
  radius: number,
): { azimuth: number; distance: number } {
  const dx = x - cx;
  const dy = y - cy;
  const distFrac = clamp((Math.hypot(dx, dy) / Math.max(1, radius) - 0.1) / 0.86, 0, 1);
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return {
    azimuth: Math.round(clamp(deg, -180, 180)),
    distance: Number((MIN_STAGE_DIST + distFrac * (MAX_STAGE_DIST - MIN_STAGE_DIST)).toFixed(2)),
  };
}

export const SpatialStage: React.FC<SpatialStageProps> = ({ compact = false, onSelectTrack }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackSpatial = useDawStore((s) => s.updateTrackSpatial);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const duration = useDawStore((s) => s.duration);
  const selection = useDawStore((s) => s.selection);
  const automationLanes = useDawStore((s) => s.automationLanes);

  const [compactCtrlBank, setCompactCtrlBank] = useState<'auto' | 'pos' | 'space'>('auto');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef<{
    trackId: string;
    shiftMode: boolean;
    startY: number;
    startElev: number;
    liftPx: number;
  } | null>(null);
  const stageSizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 280, h: 160, dpr: 1 });

  // Include ALL mounted non-master tracks (fall back to master only if no stems/instruments mounted)
  const stageTracks = useMemo(() => {
    const stems = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    if (stems.length > 0) return stems;
    return tracks.slice(0, 1);
  }, [tracks]);

  const nodes = useMemo<StageNode[]>(() => {
    const occupiedDefaults: Array<{ azimuth: number; distance: number }> = [];
    const hasSection = Boolean(getActiveSectionSelection(selection, duration));
    return stageTracks.map((t, idx) => {
      const code = formatTrackBadgeCode(t);
      const sp = hasSection ? readScopedTrackSpatial(t, automationLanes, selection, duration) : t.spatial;
      const hasOrbitPlugin = getActiveOrbitDevices(t).length > 0;
      const isCustomized = Boolean(
        sp &&
          (sp.enabled ||
            Math.abs(sp.azimuth) > 0.5 ||
            Math.abs(sp.elevation) > 0.5 ||
            Math.abs(sp.distance - 1) > 0.05 ||
            (sp.orbitKeyframes?.length ?? 0) > 0),
      );
      const fan = defaultFanPosition(idx, stageTracks.length, code);
      let fanAz = fan.azimuth;
      let fanDist = fan.distance;
      if (!isCustomized) {
        let attempts = 0;
        while (
          attempts < 8 &&
          occupiedDefaults.some(
            (occ) =>
              Math.abs(shortestDegDelta(occ.azimuth, fanAz)) < 22 &&
              Math.abs(occ.distance - fanDist) < 1.3,
          )
        ) {
          const stepDir = attempts % 2 === 0 ? 1 : -1;
          const stepMag = Math.ceil((attempts + 1) / 2) * 24;
          fanAz = Math.round(wrapDeg(fan.azimuth + stepDir * stepMag));
          fanDist = Number(clamp(fan.distance + (attempts % 2 === 0 ? 0.6 : -0.6), 2.4, 6.4).toFixed(1));
          attempts++;
        }
        occupiedDefaults.push({ azimuth: fanAz, distance: fanDist });
      }
      const storedOrbitHz = readOrbitHzFromTrack(t);
      return {
        track: t,
        code,
        color: t.id === 'master' ? tokenColor('--mint') : t.color || getStemColor(t.name),
        azimuth: isCustomized && sp ? sp.azimuth : fanAz,
        elevation: isCustomized && sp ? sp.elevation : fan.elevation,
        distance: isCustomized && sp ? clamp(sp.distance, MIN_STAGE_DIST, MAX_STAGE_DIST) : fanDist,
        spread: sp?.spread ?? DEFAULT_SPATIAL.spread,
        roomSize: sp?.roomSize ?? DEFAULT_SPATIAL.roomSize,
        mode: sp?.mode ?? 'binaural',
        enabled: Boolean(sp?.enabled),
        orbitKeyframes: sp?.orbitKeyframes ?? [],
        orbitHz: storedOrbitHz,
        hasOrbitPlugin,
      };
    });
  }, [stageTracks, automationLanes, selection, duration]);

  const selectedTrack =
    stageTracks.find((t) => t.id === selectedTrackId) ?? stageTracks[0] ?? tracks[0];
  const activeNode = nodes.find((n) => n.track.id === selectedTrack?.id) ?? nodes[0];
  const activeSpatial: Spatial = useMemo(
    () => readScopedTrackSpatial(selectedTrack, automationLanes, selection, duration),
    [selectedTrack, automationLanes, selection, duration],
  );
  const activeOrbitHz = activeNode?.orbitHz ?? 0;
  const activeModeIsHoa = activeSpatial.mode === 'hoa';
  const activeModeIsStereo = activeSpatial.mode === 'stereo';
  const activeModeIsObject = !activeModeIsHoa && !activeModeIsStereo;

  const activeStagePresetId = useMemo<StagePresetId | null>(() => {
    const tag = activeSpatial.roomPreset;
    if (
      tag === 'wide' ||
      tag === 'intimate' ||
      tag === 'vocalFront' ||
      tag === 'concertHall' ||
      tag === 'arena360'
    ) {
      return tag;
    }
    return null;
  }, [activeSpatial.roomPreset]);

  const activePresetId = useMemo<OrbitPresetId>(() => {
    const tag = activeSpatial.roomPreset;
    if (
      tag === 'static' ||
      tag === 'slowOrbit' ||
      tag === 'figure8' ||
      tag === 'frontArc' ||
      tag === 'risingSpiral'
    ) {
      return tag;
    }
    return (activeSpatial.orbitKeyframes?.length ?? 0) >= 2 ? 'slowOrbit' : 'static';
  }, [activeSpatial.roomPreset, activeSpatial.orbitKeyframes]);

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const selectedIdRef = useRef(selectedTrack?.id ?? '');
  selectedIdRef.current = selectedTrack?.id ?? '';
  const compactRef = useRef(compact);
  compactRef.current = compact;

  const syncOrbitPlugin = useCallback(
    (
      track: DAWTrack,
      nextSpatial: Spatial,
      orbitHz: number,
      opts?: { persistDevice?: boolean; keyframes?: OrbitKeyframe[] },
    ) => {
      syncTrackOrbitPlugin(track, nextSpatial, orbitHz, updateTrackDevice, opts);
    },
    [updateTrackDevice],
  );

  const commitTrackSpatial = useCallback(
    (
      track: DAWTrack,
      partial: Partial<Spatial>,
      opts?: { orbitHz?: number; persistDevice?: boolean; syncKeyframes?: boolean },
    ) => {
      const base: Spatial = {
        ...DEFAULT_SPATIAL,
        ...track.spatial,
        orbitKeyframes: track.spatial?.orbitKeyframes ?? [],
      };
      const nextOrbitHz = clamp(
        opts?.orbitHz ?? partial.orbitHz ?? readOrbitHzFromTrack(track),
        0,
        MAX_ORBIT_HZ,
      );
      const promotingFromStereo =
        partial.enabled === true && !partial.mode && base.mode === 'stereo';
      const nextMode = promotingFromStereo ? 'binaural' : (partial.mode ?? base.mode);
      const nextPartial: Partial<Spatial> = {
        ...partial,
        ...(promotingFromStereo ? { mode: 'binaural' as const, binaural: true } : {}),
        ...(nextMode === 'stereo' ? { mode: 'stereo' as const, binaural: false } : {}),
        ...(opts?.orbitHz !== undefined ? { orbitHz: nextOrbitHz } : {}),
      };
      const merged: Spatial = {
        ...base,
        ...nextPartial,
        orbitHz: nextOrbitHz,
        orbitKeyframes: nextPartial.orbitKeyframes ?? base.orbitKeyframes,
      };
      const isResetting = partial.enabled === false;
      const scoped = !isResetting && applyScopedSpatial(track.id, nextPartial);
      if (!scoped) {
        updateTrackSpatial(track.id, nextPartial);
      }
      syncOrbitPlugin(track, scoped ? { ...base, enabled: true, mode: nextMode, binaural: nextMode !== 'stereo' } : merged, nextOrbitHz, {
        persistDevice: opts?.persistDevice,
        keyframes: opts?.syncKeyframes ? merged.orbitKeyframes : undefined,
      });
    },
    [updateTrackSpatial, syncOrbitPlugin],
  );

  const getGeometry = useCallback((w: number, h: number) => {
    const showFooter = !compactRef.current && h >= 146;
    const tight = h < 96;
    const topPad = tight ? 13 : 18;
    const bottomPad = showFooter ? 30 : tight ? 12 : 16;
    const sidePad = w >= 240 ? 44 : 26;
    const availW = Math.max(44, w - sidePad * 2);
    const availH = Math.max(36, h - topPad - bottomPad);
    const radius = Math.max(18, Math.min(availW, availH) * 0.49);
    const cx = w * 0.5;
    const cy = topPad + availH * 0.5;
    return { cx, cy, radius, showFooter };
  }, []);

  const syncStageMetrics = useCallback((entry?: ResizeObserverEntry) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr =
      typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const rawW = entry ? entry.contentRect.width : canvas.clientWidth;
    const rawH = entry ? entry.contentRect.height : canvas.clientHeight;
    const w = Math.max(120, rawW || 280);
    const h = Math.max(48, rawH || 156);
    stageSizeRef.current = { w, h, dpr };
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
  }, []);

  const drawStage = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { w, h, dpr } = stageSizeRef.current;
    const { cx, cy, radius, showFooter } = getGeometry(w, h);
    const frame = dspHost.getTelemetry();
    const playing = dspHost.isPlaying();
    const playheadSec = frame.playheadSec || dspHost.getPlayhead();

    const pal = readPluginPalette();
    const mint = pal.mint;
    const surfacePanel = pal.surface1;
    const surfaceAlt = pal.surface2;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, w, h);

    // Hemisphere depth glow
    const bgGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, radius * 1.18);
    bgGrad.addColorStop(0, colorAlpha(pal.accent, 0.11));
    bgGrad.addColorStop(0.55, colorAlpha(pal.accent, 0.06));
    bgGrad.addColorStop(1, colorAlpha(pal.surface0, 0));
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle dome fill
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = colorAlpha(pal.surface1, 0.55);
    ctx.fill();

    // Concentric distance rings (33%, 66%, 100%)
    for (const frac of [0.33, 0.66, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius * frac, 0, Math.PI * 2);
      ctx.strokeStyle = frac === 1 ? colorAlpha(pal.inkSec, 0.34) : colorAlpha(pal.ink, 0.08);
      ctx.lineWidth = frac === 1 ? 1.2 : 1;
      ctx.stroke();
    }

    // Cardinal & 45° reference crosshairs
    ctx.strokeStyle = colorAlpha(pal.ink, 0.07);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx + radius, cy);
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx, cy + radius);
    const diag = radius * Math.SQRT1_2;
    ctx.moveTo(cx - diag, cy - diag);
    ctx.lineTo(cx + diag, cy + diag);
    ctx.moveTo(cx + diag, cy - diag);
    ctx.lineTo(cx - diag, cy + diag);
    ctx.stroke();

    // Compass labels (Screen 05: 0° FRONT, -90° L, +90° R, ±180° REAR)
    const tightH = h < 96;
    const labelFont =
      tightH
        ? 'bold 9px "Courier New", monospace'
        : w < 220
          ? 'bold 10px "Courier New", monospace'
          : 'bold 11px "Courier New", monospace';
    ctx.font = labelFont;
    ctx.fillStyle = pal.inkSec;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('0° FRONT', cx, Math.max(tightH ? 6 : 8, cy - radius - (tightH ? 6 : 9)));
    ctx.fillText(
      '±180° REAR',
      cx,
      Math.min(showFooter ? h - 22 : tightH ? h - 5 : h - 7, cy + radius + (tightH ? 6 : 10)),
    );
    ctx.textAlign = 'right';
    ctx.fillText(w < 220 ? '-90°' : '-90° L', cx - radius - 6, cy);
    ctx.textAlign = 'left';
    ctx.fillText(w < 220 ? '+90°' : '+90° R', cx + radius + 6, cy);

    // Resolve live node positions (applying active Bezier keyframes & Orbit Hz when playing)
    const resolvedNodes = nodesRef.current.map((node) => {
      let liveAz = node.azimuth;
      let liveEl = node.elevation;
      let liveDist = node.distance;
      const isDraggingThis = draggingRef.current?.trackId === node.track.id;

      if (playing && !isDraggingThis && node.enabled) {
        if (node.orbitKeyframes.length >= 2) {
          const ev = evalOrbitBezier(node.orbitKeyframes, playheadSec, true);
          liveAz = ev.azimuth;
          liveEl = ev.elevation;
          liveDist = ev.distance;
        }
        if (node.orbitHz > 0.001) {
          liveAz = wrapDeg(liveAz + playheadSec * node.orbitHz * 360);
        }
      }

      return { ...node, liveAz, liveEl, liveDist };
    });

    const selNode = resolvedNodes.find((n) => n.track.id === selectedIdRef.current) ?? resolvedNodes[0];

    // Live Bezier orbit trajectory preview for active track (matches Screen 05 dashed arc!)
    if (selNode) {
      if (selNode.orbitKeyframes.length >= 2) {
        const kfs = selNode.orbitKeyframes;
        // Visualize exactly one full cycle cleanly without overlapping double-drawn loops
        const firstTime = kfs[0].time;
        const previewSpan = findSingleCycleSpan(kfs);
        const samples = 56;
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= samples; i++) {
          const t = firstTime + (i / samples) * previewSpan;
          const pt = evalOrbitBezier(kfs, t, false);
          const proj = projectOrb3D(pt.azimuth, pt.elevation, pt.distance, cx, cy, radius);
          if (i === 0) ctx.moveTo(proj.ox, proj.oy);
          else ctx.lineTo(proj.ox, proj.oy);
        }
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = colorAlpha(pal.accent, 0.72);
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.setLineDash([]);

        // Draw Bezier keyframe anchors along single cycle
        for (const kf of kfs) {
          if (kf.time > firstTime + previewSpan + 0.01) break;
          const proj = projectOrb3D(kf.azimuth, kf.elevation, kf.distance, cx, cy, radius);
          ctx.beginPath();
          ctx.arc(proj.ox, proj.oy, 2.5, 0, Math.PI * 2);
          ctx.fillStyle = pal.surface0;
          ctx.fill();
          ctx.strokeStyle = pal.violet;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
        ctx.restore();
      } else if (selNode.orbitHz > 0.001) {
        // Circular LFO orbit path preview
        const rOrbit = clamp(0.1 + distToNorm(selNode.liveDist) * 0.86, 0.1, 0.96) * radius;
        const liftY = -(clamp(selNode.liveEl, -90, 90) / 90) * radius * 0.22;
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy + liftY, rOrbit, 0, Math.PI * 2);
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = colorAlpha(pal.violet, 0.62);
        ctx.lineWidth = 1.3;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Listener head center marker (scaled cleanly on compact/mobile hemisphere)
    const isCompactStage = compactRef.current || radius < 50;
    const headR = isCompactStage ? 4.2 : 5.5;
    const headArrowTip = headR + (isCompactStage ? 3.2 : 3.8);
    const headArrowHalf = isCompactStage ? 2.5 : 3.2;
    ctx.beginPath();
    ctx.arc(cx, cy, headR, 0, Math.PI * 2);
    ctx.fillStyle = surfaceAlt;
    ctx.fill();
    ctx.strokeStyle = mint;
    ctx.lineWidth = isCompactStage ? 1.2 : 1.5;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, cy - headArrowTip);
    ctx.lineTo(cx - headArrowHalf, cy - headR + 0.5);
    ctx.lineTo(cx + headArrowHalf, cy - headR + 0.5);
    ctx.closePath();
    ctx.fillStyle = mint;
    ctx.fill();

    // Draw non-selected orbs first, selected orb last so active highlight stays crisp on top
    const orderedNodes = [...resolvedNodes].sort((a, b) => {
      const aSel = a.track.id === selectedIdRef.current ? 1 : 0;
      const bSel = b.track.id === selectedIdRef.current ? 1 : 0;
      return aSel - bSel;
    });

    // Pre-register listener head, every orb halo box + compass labels so callout labels NEVER touch orbs or compass tags
    const placedLabels: Array<{ x0: number; y0: number; x1: number; y1: number }> = [
      { x0: cx - headR - 3, y0: cy - headArrowTip - 2, x1: cx + headR + 3, y1: cy + headR + 3 },
      { x0: cx - 34, y0: Math.max(0, cy - radius - 18), x1: cx + 34, y1: Math.max(14, cy - radius - 2) },
      { x0: cx - 38, y0: Math.min(h - 14, cy + radius + 2), x1: cx + 38, y1: Math.min(h, cy + radius + 16) },
      { x0: Math.max(0, cx - radius - 42), y0: cy - 8, x1: Math.max(40, cx - radius - 4), y1: cy + 8 },
      { x0: Math.min(w - 40, cx + radius + 4), y0: cy - 8, x1: Math.min(w, cx + radius + 42), y1: cy + 8 },
    ];
    for (const node of orderedNodes) {
      const p = projectOrb3D(node.liveAz, node.liveEl, node.liveDist, cx, cy, radius);
      const isNodeSel = node.track.id === selectedIdRef.current;
      const r = isCompactStage ? (isNodeSel ? 10 : 7.5) : isNodeSel ? 12 : 8.5;
      placedLabels.push({ x0: p.ox - r, y0: p.oy - r, x1: p.ox + r, y1: p.oy + r });
    }

    for (const node of orderedNodes) {
      const proj = projectOrb3D(node.liveAz, node.liveEl, node.liveDist, cx, cy, radius);
      const isSel = node.track.id === selectedIdRef.current;
      const isRear = Math.abs(node.liveAz) > 90;
      const elNorm = clamp(node.liveEl / 90, -1, 1);
      const meter = frame.trackMeters[node.track.id];
      const energy = meter ? Math.min(1, Math.max(meter.left, meter.right)) : 0;

      ctx.save();
      ctx.globalAlpha = isSel ? (isRear ? 0.88 : 1.0) : isRear ? 0.62 : 0.9;

      // Ground plane tether from listener to horizontal projection
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(proj.gx, proj.gy);
      if (isRear) ctx.setLineDash([3, 3]);
      ctx.strokeStyle = colorAlpha(node.color, isSel ? 0.53 : 0.21);
      ctx.lineWidth = isSel ? 1.4 : 1;
      ctx.stroke();
      ctx.setLineDash([]);

      // Ground shadow & vertical drop-shadow stem when elevated or lowered
      if (Math.abs(proj.liftPx) > 1.5) {
        ctx.beginPath();
        ctx.ellipse(
          proj.gx,
          proj.gy,
          isCompactStage ? (isSel ? 3.8 : 2.8) : isSel ? 5 : 3.6,
          isCompactStage ? (isSel ? 1.8 : 1.4) : isSel ? 2.4 : 1.8,
          0,
          0,
          Math.PI * 2,
        );
        ctx.fillStyle = colorAlpha(node.color, 0.21);
        ctx.fill();

        ctx.beginPath();
        ctx.moveTo(proj.gx, proj.gy);
        ctx.lineTo(proj.ox, proj.oy);
        if (node.liveEl < 0) ctx.setLineDash([2, 2]);
        ctx.strokeStyle = colorAlpha(node.color, node.liveEl >= 0 ? 0.6 : 0.33);
        ctx.lineWidth = 1.1;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Elevation height halo (compact mobile orb r=5px, halo r=9px; desktop scaled cleanly without kiss)
      const compactRatio = radius < 36 ? Math.max(0.75, radius / 36) : 1;
      const desktopScale = radius < 58 ? Math.max(0.78, radius / 58) : 1;
      const orbR = isCompactStage
        ? (isSel ? 5.0 : 4.0) * compactRatio
        : (isSel ? 7.8 : 5.8) * desktopScale;
      const elevBoost = Math.max(0, elNorm) * (isCompactStage ? 1.2 : 3.0 * desktopScale);
      const haloR = isCompactStage
        ? (isSel ? 9.0 : 6.5) * compactRatio + energy * 2.2
        : orbR + (3.2 + energy * 5.5) * desktopScale + elevBoost;
      ctx.beginPath();
      ctx.arc(proj.ox, proj.oy, haloR, 0, Math.PI * 2);
      ctx.fillStyle = colorAlpha(node.color, isSel ? 0.17 : 0.09);
      ctx.fill();

      // Elevation height ring around orb
      if (isSel || Math.abs(node.liveEl) >= 8) {
        const ringPad = isCompactStage
          ? 2.0 + Math.max(0, elNorm) * 1.0
          : 2.8 + Math.max(0, elNorm) * 1.8;
        ctx.beginPath();
        ctx.arc(proj.ox, proj.oy, orbR + ringPad, 0, Math.PI * 2);
        if (isRear) ctx.setLineDash([3, 2]);
        ctx.strokeStyle = colorAlpha(node.color, isSel ? 0.73 : 0.33);
        ctx.lineWidth = isSel ? (isCompactStage ? 1.1 : 1.3) : 0.9;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 3D Orb body (brighter sheen when elevated)
      ctx.beginPath();
      ctx.arc(proj.ox, proj.oy, orbR, 0, Math.PI * 2);
      ctx.fillStyle = isSel ? node.color : surfacePanel;
      ctx.fill();
      ctx.strokeStyle = node.color;
      ctx.lineWidth = isSel ? (isCompactStage ? 1.5 : 1.9) : (isCompactStage ? 1.3 : 1.5);
      ctx.stroke();

      // Inner elevation brightness specular core
      ctx.beginPath();
      ctx.arc(proj.ox, proj.oy, orbR * (0.45 + Math.max(0, elNorm) * 0.2), 0, Math.PI * 2);
      ctx.fillStyle = isSel ? pal.ink : colorAlpha(node.color, node.liveEl >= 0 ? 0.8 : 0.47);
      ctx.fill();

      // Track code + azimuth callout label with collision-avoidance placement
      ctx.font = isSel
        ? 'bold 11px "Courier New", monospace'
        : 'bold 10px "Courier New", monospace';
      const tag =
        isSel && h >= 85
          ? `${node.code.slice(0, 3)} ${formatSignedDeg(node.liveAz)}`
          : w >= 240 && h >= 135
            ? `${node.code.slice(0, 3)} ${formatSignedDeg(node.liveAz)}`
            : node.code.slice(0, 3);
      const tw = ctx.measureText(tag).width + 4;
      const th = 13;
      const maxLblY = showFooter ? h - 24 : h - 10;
      const dx = proj.ox - cx;
      const dy = proj.oy - cy;
      const preferRight = dx >= -4;
      const candidates: Array<{ x: number; y: number; align: CanvasTextAlign }> = [
        // Selected inner front orb prefers open lower/radial hemisphere first so it never crowds outer side orbs
        ...(isSel && Math.abs(dx) < radius * 0.45
          ? [
              {
                x: clamp(proj.ox, 28, w - 28),
                y: clamp(proj.oy + orbR + 13, 14, maxLblY),
                align: 'center' as CanvasTextAlign,
              },
            ]
          : []),
        {
          x: clamp(proj.ox + (preferRight ? orbR + 8 : -(orbR + 8)), 8, w - 8),
          y: clamp(proj.oy, 14, maxLblY),
          align: preferRight ? 'left' : 'right',
        },
        {
          x: clamp(proj.ox, 28, w - 28),
          y: clamp(proj.oy + orbR + 13, 14, maxLblY),
          align: 'center',
        },
        {
          x: clamp(proj.ox, 28, w - 28),
          y: clamp(proj.oy - orbR - 11, 14, maxLblY),
          align: 'center',
        },
        {
          x: clamp(proj.ox + (preferRight ? orbR + 8 : -(orbR + 8)), 8, w - 8),
          y: clamp(proj.oy + 13, 14, maxLblY),
          align: preferRight ? 'left' : 'right',
        },
        {
          x: clamp(proj.ox + (preferRight ? orbR + 8 : -(orbR + 8)), 8, w - 8),
          y: clamp(proj.oy - 13, 14, maxLblY),
          align: preferRight ? 'left' : 'right',
        },
        {
          x: clamp(proj.ox + (preferRight ? -(orbR + 8) : orbR + 8), 8, w - 8),
          y: clamp(proj.oy + (dy <= 0 ? -13 : 13), 14, maxLblY),
          align: preferRight ? 'right' : 'left',
        },
        {
          x: clamp(proj.ox, 28, w - 28),
          y: clamp(proj.oy + orbR + 24, 14, maxLblY),
          align: 'center',
        },
      ];

      let chosen = candidates[0];
      let bestOverlapArea = Infinity;
      for (const cand of candidates) {
        const x0 = cand.align === 'left' ? cand.x : cand.align === 'right' ? cand.x - tw : cand.x - tw / 2;
        const x1 = x0 + tw;
        const y0 = cand.y - th / 2;
        const y1 = cand.y + th / 2;
        let overlapArea = 0;
        for (const b of placedLabels) {
          const ox = Math.max(0, Math.min(x1, b.x1) - Math.max(x0, b.x0));
          const oy = Math.max(0, Math.min(y1, b.y1) - Math.max(y0, b.y0));
          overlapArea += ox * oy;
        }
        if (overlapArea < bestOverlapArea) {
          bestOverlapArea = overlapArea;
          chosen = cand;
          if (overlapArea === 0) break;
        }
      }
      const cx0 = chosen.align === 'left' ? chosen.x : chosen.align === 'right' ? chosen.x - tw : chosen.x - tw / 2;
      placedLabels.push({ x0: cx0, y0: chosen.y - th / 2, x1: cx0 + tw, y1: chosen.y + th / 2 });

      const pillX = cx0 - 2;
      const pillY = chosen.y - th / 2;
      const pillW = tw + 4;
      ctx.fillStyle = colorAlpha(pal.surface0, 0.86);
      ctx.strokeStyle = colorAlpha(node.color, isSel ? 0.8 : 0.45);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, th, 3);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isSel ? pal.ink : node.color;
      ctx.textAlign = chosen.align;
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, chosen.x, chosen.y);

      ctx.restore();
    }

    // Bottom Screen-05 telemetry readout bar
    if (showFooter && selNode) {
      ctx.strokeStyle = colorAlpha(pal.ink, 0.07);
      ctx.beginPath();
      ctx.moveTo(8, h - 19);
      ctx.lineTo(w - 8, h - 19);
      ctx.stroke();

      const cols = [
        { k: 'AZIMUTH', v: formatSignedDeg(selNode.liveAz), c: selNode.color },
        { k: 'ELEV', v: formatSignedDeg(selNode.liveEl), c: pal.ink },
        { k: 'DIST', v: distToNorm(selNode.liveDist).toFixed(2), c: pal.ink },
        { k: 'SPREAD', v: `${Math.round(selNode.spread * 100)}%`, c: pal.ink },
      ];
      ctx.font = 'bold 10px "Courier New", monospace';
      ctx.textBaseline = 'middle';
      const stepW = (w - 24) / cols.length;
      cols.forEach((col, i) => {
        const x = 12 + i * stepW + stepW * 0.5;
        ctx.fillStyle = pal.inkSec;
        const txt = `${col.k} `;
        const kw = ctx.measureText(txt).width;
        const vw = ctx.measureText(col.v).width;
        const totalW = kw + vw;
        const startX = clamp(x - totalW * 0.5, 8, Math.max(8, w - totalW - 10));
        ctx.textAlign = 'left';
        ctx.fillText(txt, startX, h - 9);
        ctx.fillStyle = col.c;
        ctx.fillText(col.v, startX + kw, h - 9);
      });
    }

    ctx.restore();
  }, [getGeometry]);

  useEffect(() => {
    drawStage();
  }, [nodes, selectedTrack?.id, drawStage]);

  useEffect(() => {
    syncStageMetrics();
    drawStage();
    const unsub = dspHost.subscribeTelemetry(drawStage);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        syncStageMetrics(entries[0]);
        drawStage();
      });
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [drawStage, syncStageMetrics]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { cx, cy, radius } = getGeometry(rect.width, rect.height);

    let hit: StageNode | null = null;
    let bestDist = 28;
    for (const node of nodes) {
      const proj = projectOrb3D(node.azimuth, node.elevation, node.distance, cx, cy, radius);
      const d = Math.hypot(x - proj.ox, y - proj.oy);
      if (d < bestDist) {
        bestDist = d;
        hit = node;
      }
    }

    const target = hit ?? activeNode;
    if (!target) return;

    const targetProj = projectOrb3D(
      target.azimuth,
      target.elevation,
      target.distance,
      cx,
      cy,
      radius,
    );

    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = {
      trackId: target.track.id,
      shiftMode: e.shiftKey,
      startY: y,
      startElev: target.elevation,
      liftPx: targetProj.liftPx,
    };
    setSelectedTrackId(target.track.id);
    onSelectTrack?.(target.track.id);
    pushHistory();

    if (e.shiftKey) return;
    const polar = canvasToPolar(x, y - targetProj.liftPx, cx, cy, radius);
    commitTrackSpatial(target.track, {
      enabled: true,
      azimuth: polar.azimuth,
      distance: polar.distance,
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = draggingRef.current;
    if (!drag) return;
    const targetTrack = stageTracks.find((t) => t.id === drag.trackId);
    if (!targetTrack) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (drag.shiftMode || e.shiftKey) {
      const deltaY = drag.startY - y;
      const nextElev = Math.round(clamp(drag.startElev + deltaY * 0.9, -90, 90));
      commitTrackSpatial(targetTrack, { enabled: true, elevation: nextElev });
      return;
    }

    const { cx, cy, radius } = getGeometry(rect.width, rect.height);
    const polar = canvasToPolar(x, y - drag.liftPx, cx, cy, radius);
    commitTrackSpatial(targetTrack, {
      enabled: true,
      azimuth: polar.azimuth,
      distance: polar.distance,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = draggingRef.current;
    if (!drag) return;
    draggingRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (err) {
      console.warn('[Spatial] pointer capture release warning:', err);
    }
    const targetTrack = useDawStore.getState().tracks.find((t) => t.id === drag.trackId);
    if (targetTrack?.spatial) {
      syncOrbitPlugin(
        targetTrack,
        targetTrack.spatial,
        readOrbitHzFromTrack(targetTrack),
        { persistDevice: true },
      );
    }
  };

  const applyStagePreset = (preset: StagePresetSpec) => {
    if (stageTracks.length === 0) return;
    pushHistory();
    const placements = buildStagePresetPlacements(preset.id, stageTracks);
    for (const t of stageTracks) {
      const partial = placements[t.id];
      if (!partial) continue;
      commitTrackSpatial(t, partial, {
        orbitHz: 0,
        persistDevice: true,
        syncKeyframes: true,
      });
    }
    toast.success(`3D Stage: ${preset.label} (${stageTracks.length} track${stageTracks.length === 1 ? '' : 's'})`);
  };

  const applyOrbitPreset = (preset: OrbitPresetSpec) => {
    if (!selectedTrack) return;
    pushHistory();
    const secPerBar = secondsPerBar(bpm, timeSignature);
    const cycleSec = clamp(secPerBar * 4, 4, 24);
    const keyframes = buildPresetKeyframes(preset, cycleSec, duration || 60);
    const first = keyframes[0];

    const partial: Partial<Spatial> =
      preset.id === 'static'
        ? {
            enabled: true,
            roomPreset: 'static',
            orbitKeyframes: [],
          }
        : {
            enabled: true,
            roomPreset: preset.id,
            azimuth: first ? first.azimuth : activeSpatial.azimuth,
            elevation: first ? first.elevation : activeSpatial.elevation,
            distance: first ? first.distance : activeSpatial.distance,
            binaural: true,
            orbitKeyframes: keyframes,
          };

    commitTrackSpatial(selectedTrack, partial, {
      orbitHz: 0,
      persistDevice: true,
      syncKeyframes: true,
    });
    toast.success(`3D Orbit preset: ${preset.label} (${activeNode?.code || selectedTrack.name})`);
  };

  const handleResetTrack = () => {
    if (!selectedTrack) return;
    pushHistory();
    commitTrackSpatial(
      selectedTrack,
      {
        ...DEFAULT_SPATIAL,
        enabled: false,
        roomPreset: 'static',
        orbitKeyframes: [],
      },
      { orbitHz: 0, persistDevice: true, syncKeyframes: true },
    );
    toast.success(`Reset 3D position: ${activeNode?.code || selectedTrack.name}`);
  };

  const handleResetAllTracks = () => {
    if (stageTracks.length === 0) return;
    pushHistory();
    for (const t of stageTracks) {
      commitTrackSpatial(
        t,
        {
          ...DEFAULT_SPATIAL,
          enabled: false,
          roomPreset: 'static',
          orbitKeyframes: [],
        },
        { orbitHz: 0, persistDevice: true, syncKeyframes: true },
      );
    }
    toast.success(`Reset 3D stage (${stageTracks.length} track${stageTracks.length === 1 ? '' : 's'})`);
  };

  const handleModeSelect = (nextMode: 'hoa' | 'binaural' | 'stereo') => {
    if (!selectedTrack) return;
    pushHistory();
    commitTrackSpatial(
      selectedTrack,
      nextMode === 'stereo'
        ? {
            enabled: false,
            mode: 'stereo',
            binaural: false,
          }
        : {
            enabled: true,
            mode: nextMode,
            binaural: true,
          },
      { persistDevice: true },
    );
  };

  if (!selectedTrack || !activeNode) return null;

  const displayAz = Math.round(activeNode.azimuth);
  const displayEl = Math.round(activeNode.elevation);
  const displayDist = clamp(activeNode.distance, MIN_STAGE_DIST, MAX_STAGE_DIST);

  return (
    <div
      className={`wb-spatial-panel ${compact ? 'is-compact' : ''}`}
      data-ctrl-bank={compact ? compactCtrlBank : undefined}
    >
      {compact ? (
        <div className="wb-spatial-compact-bar">
          <button
            type="button"
            className="wb-preset-pill wb-spatial-mode-btn active"
            aria-label="Cycle 3D Dome, Object, or Stereo mode"
            onClick={() =>
              handleModeSelect(activeModeIsHoa ? 'binaural' : activeModeIsObject ? 'stereo' : 'hoa')
            }
          >
            {activeModeIsHoa ? '3D Dome' : activeModeIsStereo ? 'Stereo' : 'Object'}
          </button>
          <select
            className="wb-mini-select wb-spatial-preset-select"
            aria-label="3D Stage or Orbit preset"
            value={activeStagePresetId ? `stage:${activeStagePresetId}` : `orbit:${activePresetId}`}
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'reset') {
                handleResetTrack();
                return;
              }
              if (val === 'reset-all') {
                handleResetAllTracks();
                return;
              }
              if (val.startsWith('stage:')) {
                const sid = val.slice(6) as StagePresetId;
                const foundStage = STAGE_PRESETS.find((p) => p.id === sid);
                if (foundStage) applyStagePreset(foundStage);
                return;
              }
              if (val.startsWith('orbit:')) {
                const oid = val.slice(6) as OrbitPresetId;
                const foundOrbit = ORBIT_PRESETS.find((p) => p.id === oid);
                if (foundOrbit) applyOrbitPreset(foundOrbit);
              }
            }}
          >
            <optgroup label="Stage Presets">
              {STAGE_PRESETS.map((preset) => (
                <option key={preset.id} value={`stage:${preset.id}`}>
                  {preset.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Orbit Paths">
              {ORBIT_PRESETS.map((preset) => (
                <option key={preset.id} value={`orbit:${preset.id}`}>
                  {preset.label}
                </option>
              ))}
            </optgroup>
            <option value="reset">Reset 3D</option>
            <option value="reset-all">Reset All 3D</option>
          </select>
          <button
            type="button"
            className={`wb-preset-pill ${compactCtrlBank !== 'auto' ? 'active' : ''}`}
            aria-label="Switch 3D controls between Dome, Position, and Space"
            onClick={() =>
              setCompactCtrlBank((b) => (b === 'auto' ? 'pos' : b === 'pos' ? 'space' : 'auto'))
            }
          >
            {compactCtrlBank === 'space' ? 'SPC' : 'POS'}
          </button>
          <span className="is-cyan wb-spatial-code-tag">
            {activeNode.code} {formatSignedDeg(displayAz)}
          </span>
        </div>
      ) : (
        <>
          <div className="wb-micro-title">
            <span className="is-cyan">3D SPATIAL HEMISPHERE</span>
            <div className="wb-micro-actions">
              <Tooltip
                title="3D Soundfield Mode"
                description="Full-sphere immersive 3D soundfield rendering"
              >
                <button
                  type="button"
                  className={`wb-preset-pill wb-spatial-mode-btn ${activeModeIsHoa ? 'active' : ''}`}
                  aria-pressed={activeModeIsHoa}
                  onClick={() => handleModeSelect('hoa')}
                >
                  3D Dome
                </button>
              </Tooltip>
              <Tooltip
                title="3D Object Mode"
                description="Focused 3D spatial audio object placement"
              >
                <button
                  type="button"
                  className={`wb-preset-pill wb-spatial-mode-btn ${activeModeIsObject ? 'active' : ''}`}
                  aria-pressed={activeModeIsObject}
                  onClick={() => handleModeSelect('binaural')}
                >
                  Object
                </button>
              </Tooltip>
              <Tooltip
                title="Stereo Mode"
                description="Keep track in native stereo without 3D spatialization"
              >
                <button
                  type="button"
                  className={`wb-preset-pill wb-spatial-mode-btn ${activeModeIsStereo ? 'active' : ''}`}
                  aria-pressed={activeModeIsStereo}
                  onClick={() => handleModeSelect('stereo')}
                >
                  Stereo
                </button>
              </Tooltip>
              <span className="is-cyan">
                {activeNode.code} {formatSignedDeg(displayAz)}
              </span>
            </div>
          </div>

          <div className="wb-pill-strip wb-spatial-presets" role="group" aria-label="3D Stage presets">
            {STAGE_PRESETS.map((preset) => (
              <Tooltip key={preset.id} title={preset.label} description={preset.desc}>
                <button
                  type="button"
                  className={`wb-preset-pill ${activeStagePresetId === preset.id ? 'active' : ''}`}
                  aria-pressed={activeStagePresetId === preset.id}
                  onClick={() => applyStagePreset(preset)}
                >
                  {preset.label}
                </button>
              </Tooltip>
            ))}
            <Tooltip title="Reset All Stage Tracks" description="Reset 3D position, orbit, and room settings for every track on stage">
              <button type="button" className="wb-preset-pill" onClick={handleResetAllTracks}>
                Reset All
              </button>
            </Tooltip>
          </div>

          <div className="wb-pill-strip wb-spatial-presets" role="group" aria-label="3D Orbit presets">
            {ORBIT_PRESETS.map((preset) => (
              <Tooltip key={preset.id} title={preset.label} description={preset.desc}>
                <button
                  type="button"
                  className={`wb-preset-pill ${!activeStagePresetId && activePresetId === preset.id ? 'active' : ''}`}
                  aria-pressed={!activeStagePresetId && activePresetId === preset.id}
                  onClick={() => applyOrbitPreset(preset)}
                >
                  {preset.label}
                </button>
              </Tooltip>
            ))}
            <Tooltip title="Reset Track Spatial" description="Return selected track to center with static orbit">
              <button type="button" className="wb-preset-pill" onClick={handleResetTrack}>
                Reset
              </button>
            </Tooltip>
          </div>
        </>
      )}

      <div className="wb-spatial-canvas-box">
        <canvas
          ref={canvasRef}
          className="wb-spatial-canvas"
          role="img"
          aria-label={`Interactive 3D spatial hemisphere for ${selectedTrack.name}. Drag orbs for azimuth and distance, Shift+drag for elevation.`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
      </div>

      <div className="wb-spatial-controls">
        {(!compact || compactCtrlBank === 'auto' || compactCtrlBank === 'pos') && (
          <>
            <Tooltip title="Azimuth Angle" description="Horizontal position around listener (-180° to +180°)">
              <label className="wb-sp-ctrl">
                <span>AZIM {formatSignedDeg(displayAz)}</span>
                <input
                  type="range"
                  aria-label="3D Azimuth"
                  min={-180}
                  max={180}
                  step={1}
                  value={displayAz}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true, azimuth: parseFloat(e.target.value) },
                      { persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>

            <Tooltip title="Elevation Angle" description="Vertical height above or below listener (-90° to +90°)">
              <label className="wb-sp-ctrl">
                <span>ELEV {formatSignedDeg(displayEl)}</span>
                <input
                  type="range"
                  aria-label="3D Elevation"
                  min={-90}
                  max={90}
                  step={1}
                  value={displayEl}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true, elevation: parseFloat(e.target.value) },
                      { persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>

            <Tooltip title="Distance" description="Perceived depth from listener (0.2m to 8.0m)">
              <label className="wb-sp-ctrl">
                <span>
                  {compact
                    ? `DIST ${displayDist.toFixed(1)}m`
                    : `DIST ${displayDist.toFixed(1)}m · ${distToNorm(displayDist).toFixed(2)}`}
                </span>
                <input
                  type="range"
                  aria-label="3D Distance"
                  min={MIN_STAGE_DIST}
                  max={MAX_STAGE_DIST}
                  step={0.1}
                  value={displayDist}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true, distance: parseFloat(e.target.value) },
                      { persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>
          </>
        )}

        {(!compact || compactCtrlBank === 'space') && (
          <>
            <Tooltip title="Spread" description="Apparent width of the source in the 3D field (0–100%)">
              <label className="wb-sp-ctrl">
                <span>SPREAD {Math.round(activeSpatial.spread * 100)}%</span>
                <input
                  type="range"
                  aria-label="3D Spread"
                  min={0}
                  max={1}
                  step={0.02}
                  value={activeSpatial.spread}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true, spread: parseFloat(e.target.value) },
                      { persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>

            <Tooltip title="3D Orbit Rate" description={`Continuous horizontal orbit rotation speed (0–${MAX_ORBIT_HZ} Hz)`}>
              <label className="wb-sp-ctrl">
                <span>ORBIT {activeOrbitHz.toFixed(2)} Hz</span>
                <input
                  type="range"
                  aria-label="3D Orbit Rate"
                  min={0}
                  max={MAX_ORBIT_HZ}
                  step={0.05}
                  value={activeOrbitHz}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true },
                      { orbitHz: parseFloat(e.target.value), persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>

            <Tooltip title="Room Ambience" description="Early spatial reflections and virtual room depth (0–100%)">
              <label className="wb-sp-ctrl">
                <span>ROOM {Math.round(activeSpatial.roomSize * 100)}%</span>
                <input
                  type="range"
                  aria-label="3D Room Ambience"
                  min={0}
                  max={1}
                  step={0.02}
                  value={activeSpatial.roomSize}
                  onChange={(e) =>
                    commitTrackSpatial(
                      selectedTrack,
                      { enabled: true, roomSize: parseFloat(e.target.value) },
                      { persistDevice: true },
                    )
                  }
                />
              </label>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  );
};
