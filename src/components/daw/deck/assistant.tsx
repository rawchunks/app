import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, Loader2, Radar, SlidersHorizontal, X } from 'lucide-react';
import { toast } from 'sonner';
import { useMobile, useSize, useViewport } from '@/hooks/use-viewport';
import { mixClient, studioClient } from '@/lib/daw/client';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { getStemColor, inferTrackRole } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_BUS,
  DEFAULT_SPATIAL,
  createDefaultDevice,
  type AutomationLane,
  type Bus,
  type DAWTrack,
  type Device,
  type DeviceKind,
  type EqBand,
  type MasterEq,
  type Spatial,
  type Telemetry,
} from '@/lib/daw/types';
import { duration as formatShortTime } from '@/lib/format';

export interface AssistantStatus {
  matched: boolean;
  deltaLufs: number;
  previewSide: 'A' | 'B' | null;
  busy: boolean;
}

export interface AssistantProps {
  onStatusChange?: (status: AssistantStatus) => void;
}

interface QuickPrompt {
  id: string;
  label: string;
  prompt: string;
}

interface StagedBand {
  index?: number;
  id?: string;
  freqHz: number;
  gainDb: number;
  q?: number;
  type?: 'bell' | 'lowshelf' | 'highshelf' | 'hpf' | 'lpf' | 'notch';
  dynamicDb?: number;
  sidechainTrackId?: string;
  enabled?: boolean;
}

interface StagedOp {
  op:
    | 'add_device'
    | 'set_device_param'
    | 'set_mixer'
    | 'add_automation'
    | 'set_spatial'
    | 'set_master_eq'
    | 'match_lufs';
  trackId?: string;
  deviceId?: string;
  device?: DeviceKind;
  slot?: number;
  preset?: string;
  params?: Record<string, number | string | boolean>;
  bands?: StagedBand[];
  linearPhase?: boolean;
  volumeDb?: number;
  trimDb?: number;
  pan?: number;
  width?: number;
  hpfHz?: number;
  mute?: boolean;
  solo?: boolean;
  polarity?: boolean;
  mono?: boolean;
  sendA?: number;
  sendB?: number;
  sidechainSource?: string | null;
  parameter?: string;
  mode?: 'absolute' | 'trim';
  points?: Array<{ timeSec: number; value: number; curve?: string }>;
  azimuthDeg?: number;
  elevationDeg?: number;
  distance?: number;
  spread?: number;
  roomSize?: number;
  binaural?: boolean;
  targetLufs?: number;
  ceilingDbtp?: number;
  makeupGainDb?: number;
  label: string;
  summary: string;
  staged?: boolean;
}

interface StagedPlan {
  id: string;
  title: string;
  rationale: string;
  range?: { startSec: number; endSec: number };
  loudnessMatch: {
    targetLufs: number;
    measuredLufs: number | null;
    compensationDb: number;
    deltaLufs: number;
  };
  operations: StagedOp[];
}

interface TrackSnapshot {
  id: string;
  volume: number;
  pan: number;
  muted: boolean;
  solo: boolean;
  devices: Device[];
  bus: Bus;
  spatial: Spatial;
  automationParams: string[];
}

interface PreviewSnapshot {
  tracks: Map<string, TrackSnapshot>;
  masterEq: MasterEq;
  existingLanes: AutomationLane[];
}

const VALID_ROLES = new Set(['vocals', 'drums', 'bass', 'keys', 'guitar', 'synth', 'fx', 'other']);

function toBackendRole(track: DAWTrack): string {
  const role = inferTrackRole(track.stemType || track.name, track.id);
  if (role === 'master') return 'other';
  if (VALID_ROLES.has(role)) return role;
  if (track.type === 'strudel' || track.type === 'pianoroll') return 'synth';
  return 'other';
}

function linearToDb(vol: number): number {
  if (!(vol > 1e-4)) return -60;
  return Math.max(-60, Math.min(12, Math.round(20 * Math.log10(vol) * 10) / 10));
}

function dbToLinear(db: number): number {
  return Math.max(0, Math.min(1.5, Math.pow(10, db / 20)));
}

function mapEqBandType(type?: StagedBand['type']): EqBand['type'] {
  if (type === 'lowshelf') return 'lowshelf';
  if (type === 'highshelf') return 'highshelf';
  if (type === 'hpf') return 'highpass';
  if (type === 'lpf') return 'lowpass';
  return 'peaking';
}

function encodeBandParams(bands: StagedBand[]): Record<string, number | string | boolean> {
  const out: Record<string, number | string | boolean> = {};
  bands.slice(0, 8).forEach((b, idx) => {
    const slot = Math.max(1, Math.min(8, (typeof b.index === 'number' ? b.index : idx) + 1));
    out[`b${slot}Enabled`] = b.enabled !== false;
    out[`b${slot}Freq`] = b.freqHz;
    out[`b${slot}Gain`] = b.gainDb;
    if (typeof b.q === 'number') out[`b${slot}Q`] = b.q;
    if (b.type) out[`b${slot}Type`] = b.type === 'hpf' ? 'highpass' : b.type === 'lpf' ? 'lowpass' : b.type;
  });
  return out;
}

function buildTelemetryPayload() {
  const state = useDawStore.getState();
  const tele = dspHost.getTelemetry();
  const spectrum = Array.from(tele.fftBins, (v) =>
    Number.isFinite(v) ? Math.max(-120, Math.min(24, Math.round(v * 10) / 10)) : -96,
  );
  const measuredLufs = Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69
    ? Math.max(-70, Math.min(0, Math.round(tele.lufsIntegrated * 10) / 10))
    : state.matchTargetLufs;
  const master = {
    lufsI: measuredLufs,
    ...(Number.isFinite(tele.lufsShortTerm) && tele.lufsShortTerm > -69
      ? { lufsS: Math.max(-70, Math.min(0, Math.round(tele.lufsShortTerm * 10) / 10)) }
      : {}),
    ...(Number.isFinite(tele.lufsMomentary) && tele.lufsMomentary > -69
      ? { lufsM: Math.max(-70, Math.min(0, Math.round(tele.lufsMomentary * 10) / 10)) }
      : {}),
    ...(Number.isFinite(tele.lra) && tele.lra >= 0 ? { lra: Math.min(30, Math.round(tele.lra * 10) / 10) } : {}),
    ...(Number.isFinite(tele.truePeakMax) && tele.truePeakMax > -70
      ? { truePeakDbtp: Math.max(-70, Math.min(12, Math.round(tele.truePeakMax * 10) / 10)) }
      : {}),
    correlation: Math.max(-1, Math.min(1, Math.round((tele.phase || 0) * 100) / 100)),
    ...(spectrum.length >= 8 ? { spectrum: spectrum.slice(0, 512) } : {}),
  };

  const trackTelemetry = state.tracks
    .filter((t) => t.id !== 'master' && t.mounted !== false)
    .map((t) => {
      const m = tele.trackMeters[t.id];
      const peakDb = m && Number.isFinite(m.peakDb) && m.peakDb > -70 ? Math.max(-70, Math.min(12, m.peakDb)) : -18;
      const rmsDb = m && Number.isFinite(m.rmsDb) && m.rmsDb > -70 ? Math.max(-70, Math.min(6, m.rmsDb)) : -22;
      return {
        id: t.id,
        name: t.name,
        role: toBackendRole(t),
        lufsI: Math.max(-70, Math.min(0, rmsDb)),
        peakDbfs: peakDb,
        rmsDbfs: rmsDb,
        pan: t.pan ?? 0,
        volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
        muted: Boolean(t.muted || t.mixer?.muted),
        solo: Boolean(t.solo || t.mixer?.solo),
      };
    });

  const studioTracks = state.tracks.map((t) => ({
    id: t.id,
    name: t.name,
    type: t.type,
    role: toBackendRole(t),
    volumeDb: linearToDb(t.mixer?.volume ?? t.volume ?? 1),
    pan: t.pan ?? 0,
    ...(t.bus ? { width: t.bus.width, trimDb: t.bus.trimDb, hpfHz: Math.max(20, Math.min(500, t.bus.hpfHz || 20)) } : {}),
    muted: Boolean(t.muted || t.mixer?.muted),
    solo: Boolean(t.solo || t.mixer?.solo),
    devices: (t.devices ?? []).map((d) => ({
      id: d.id,
      device: d.kind,
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  }));

  const activeDevices = state.tracks.flatMap((t) =>
    (t.devices ?? []).map((d) => ({
      id: d.id,
      trackId: t.id,
      device: d.kind,
      enabled: d.enabled && !d.bypassed,
      preset: d.preset,
      params: d.params,
    })),
  );

  return {
    songId: state.songId || undefined,
    bpm: state.bpm || 120,
    keyScale: state.keyScale || undefined,
    timeSignature: `${state.timeSignature[0]}/${state.timeSignature[1]}`,
    playhead: dspHost.getPlayhead() || state.playhead || 0,
    selection: state.selection
      ? { start: state.selection.start, end: state.selection.end, trackId: state.selectedTrackId }
      : undefined,
    targetLufs: state.matchTargetLufs ?? -14,
    tracks: studioTracks,
    activeDevices,
    meterSnapshot: { master, tracks: trackTelemetry },
  };
}

function resolveOpAccent(op: StagedOp, tracks: readonly DAWTrack[]): string {
  if (op.op === 'add_automation') return 'var(--warning)';
  if (op.op === 'set_master_eq' || op.op === 'match_lufs' || op.trackId === 'master') {
    return 'var(--primary)';
  }
  const track = op.trackId ? tracks.find((t) => t.id === op.trackId) : undefined;
  if (track?.color) return track.color;
  if (track) return getStemColor(track.stemType || track.name);
  return 'var(--accent)';
}

function computeNextStateForOps(
  operations: readonly StagedOp[],
  state: ReturnType<typeof useDawStore.getState>,
): {
  trackDevices: Map<string, Device[]>;
  trackBuses: Map<string, Bus>;
  trackMixers: Map<string, { volume: number; pan: number; muted: boolean; solo: boolean }>;
  trackSpatials: Map<string, Spatial>;
  automationLanes: AutomationLane[];
  masterEq: MasterEq | null;
  matchTargetLufs: number | null;
} {
  const trackDevices = new Map<string, Device[]>();
  const trackBuses = new Map<string, Bus>();
  const trackMixers = new Map<string, { volume: number; pan: number; muted: boolean; solo: boolean }>();
  const trackSpatials = new Map<string, Spatial>();
  const automationLanes: AutomationLane[] = [];
  let masterEq: MasterEq | null = null;
  let matchTargetLufs: number | null = null;

  const getTrack = (id?: string) => state.tracks.find((t) => t.id === (id || 'master')) ?? state.tracks[0];
  const getDevices = (trackId: string): Device[] => {
    const existing = trackDevices.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = structuredClone(t?.devices ?? []);
    trackDevices.set(trackId, cloned);
    return cloned;
  };
  const getBus = (trackId: string): Bus => {
    const existing = trackBuses.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = { ...DEFAULT_BUS, ...(t?.bus ?? {}) };
    trackBuses.set(trackId, cloned);
    return cloned;
  };
  const getMixer = (trackId: string) => {
    const existing = trackMixers.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = {
      volume: t?.mixer?.volume ?? t?.volume ?? 1,
      pan: t?.mixer?.pan ?? t?.pan ?? 0,
      muted: Boolean(t?.mixer?.muted ?? t?.muted),
      solo: Boolean(t?.mixer?.solo ?? t?.solo),
    };
    trackMixers.set(trackId, cloned);
    return cloned;
  };
  const getSpatial = (trackId: string): Spatial => {
    const existing = trackSpatials.get(trackId);
    if (existing) return existing;
    const t = getTrack(trackId);
    const cloned = {
      ...DEFAULT_SPATIAL,
      ...(t?.spatial ?? {}),
      orbitKeyframes: structuredClone(t?.spatial?.orbitKeyframes ?? []),
    };
    trackSpatials.set(trackId, cloned);
    return cloned;
  };

  for (const op of operations) {
    const targetId = op.trackId || 'master';

    if (op.op === 'add_device' && op.device) {
      const list = getDevices(targetId);
      const created = createDefaultDevice(op.device, op.preset);
      if (op.params) created.params = { ...created.params, ...op.params };
      if (typeof op.slot === 'number' && op.slot >= 0 && op.slot <= list.length) {
        list.splice(op.slot, 0, created);
      } else {
        list.push(created);
      }
      continue;
    }

    if (op.op === 'set_device_param' && op.device) {
      const list = getDevices(targetId);
      let dev =
        (op.deviceId ? list.find((d) => d.id === op.deviceId) : undefined) ??
        list.find((d) => d.kind === op.device);
      if (!dev) {
        dev = createDefaultDevice(op.device, op.preset);
        list.push(dev);
      }
      dev.enabled = true;
      dev.bypassed = false;
      if (op.params) {
        dev.params = { ...dev.params, ...op.params };
      }
      if (op.bands?.length) {
        dev.params = { ...dev.params, ...encodeBandParams(op.bands) };
        const scBand = op.bands.find((b) => b.sidechainTrackId);
        if (scBand?.sidechainTrackId) {
          const bus = getBus(targetId);
          bus.sidechainSource = scBand.sidechainTrackId;
        }
      }
      continue;
    }

    if (op.op === 'set_mixer') {
      const mixer = getMixer(targetId);
      const bus = getBus(targetId);
      if (typeof op.volumeDb === 'number') mixer.volume = dbToLinear(op.volumeDb);
      if (typeof op.pan === 'number') mixer.pan = Math.max(-1, Math.min(1, op.pan));
      if (typeof op.mute === 'boolean') mixer.muted = op.mute;
      if (typeof op.solo === 'boolean') mixer.solo = op.solo;
      if (typeof op.trimDb === 'number') bus.trimDb = op.trimDb;
      if (typeof op.hpfHz === 'number') bus.hpfHz = op.hpfHz;
      if (typeof op.width === 'number') bus.width = op.width;
      if (typeof op.polarity === 'boolean') bus.polarity = op.polarity;
      if (typeof op.mono === 'boolean') bus.mono = op.mono;
      if (typeof op.sendA === 'number') bus.sendA = op.sendA;
      if (typeof op.sendB === 'number') bus.sendB = op.sendB;
      if (op.sidechainSource !== undefined) bus.sidechainSource = op.sidechainSource;
      continue;
    }

    if (op.op === 'add_automation' && op.parameter && op.points?.length) {
      automationLanes.push({
        id: `auto-${targetId}-${op.parameter}`,
        trackId: targetId,
        param: op.parameter,
        mode: 'read',
        visible: true,
        trimOffset: 0,
        points: op.points.map((p, idx) => ({
          id: `pt-${targetId}-${op.parameter}-${idx}`,
          time: p.timeSec,
          value: p.value,
        })),
      });
      continue;
    }

    if (op.op === 'set_spatial') {
      const sp = getSpatial(targetId);
      sp.enabled = true;
      if (typeof op.azimuthDeg === 'number') sp.azimuth = op.azimuthDeg;
      if (typeof op.elevationDeg === 'number') sp.elevation = op.elevationDeg;
      if (typeof op.distance === 'number') sp.distance = op.distance;
      if (typeof op.spread === 'number') sp.spread = op.spread;
      if (typeof op.roomSize === 'number') sp.roomSize = op.roomSize;
      if (typeof op.binaural === 'boolean') sp.binaural = op.binaural;
      continue;
    }

    if (op.op === 'set_master_eq' && op.bands?.length) {
      const base: MasterEq = masterEq ?? {
        ...state.masterEq,
        bands: state.masterEq.bands.map((b) => ({ ...b })),
      };
      base.enabled = true;
      base.bypassed = false;
      if (typeof op.linearPhase === 'boolean') base.linearPhase = op.linearPhase;
      for (const band of op.bands) {
        const idx = typeof band.index === 'number' ? band.index : -1;
        const matched =
          (band.id ? base.bands.find((b) => b.id === band.id) : undefined) ??
          (idx >= 0 && idx < base.bands.length ? base.bands[idx] : undefined) ??
          base.bands.reduce((best, curr) =>
            Math.abs(Math.log2(curr.freq / band.freqHz)) < Math.abs(Math.log2(best.freq / band.freqHz))
              ? curr
              : best,
          );
        if (matched) {
          matched.freq = band.freqHz;
          matched.gainDb = band.gainDb;
          if (typeof band.q === 'number') matched.q = band.q;
          if (band.type) matched.type = mapEqBandType(band.type);
          matched.enabled = band.enabled !== false;
        }
      }
      masterEq = base;
      continue;
    }

    if (op.op === 'match_lufs' && typeof op.targetLufs === 'number') {
      matchTargetLufs = op.targetLufs;
      const base: MasterEq = masterEq ?? {
        ...state.masterEq,
        bands: state.masterEq.bands.map((b) => ({ ...b })),
      };
      if (typeof op.ceilingDbtp === 'number') base.ceilDb = op.ceilingDbtp;
      if (typeof op.makeupGainDb === 'number') {
        const bus = getBus('master');
        bus.trimDb = Math.max(-18, Math.min(18, bus.trimDb + op.makeupGainDb));
      }
      masterEq = base;
    }
  }

  return {
    trackDevices,
    trackBuses,
    trackMixers,
    trackSpatials,
    automationLanes,
    masterEq,
    matchTargetLufs,
  };
}