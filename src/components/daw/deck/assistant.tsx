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

export const Assistant: React.FC<AssistantProps> = ({ onStatusChange }) => {
  const isMobile = useMobile();
  const { height: windowH } = useViewport();
  const tracks = useDawStore((s) => s.tracks);
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const ceilDb = useDawStore((s) => s.masterEq.ceilDb);

  const [input, setInput] = useState('');
  const [userPrompt, setUserPrompt] = useState<string | null>(null);
  const [plan, setPlan] = useState<StagedPlan | null>(null);
  const [applied, setApplied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusStep, setStatusStep] = useState<string>('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewSide, setPreviewSide] = useState<'A' | 'B'>('A');
  const [opsPage, setOpsPage] = useState(0);
  const [quickPrompts, setQuickPrompts] = useState<QuickPrompt[]>([]);
  const [opsPerPage, setOpsPerPage] = useState<number>(2);

  const abortRef = useRef<AbortController | null>(null);
  const previewSnapshotRef = useRef<PreviewSnapshot | null>(null);
  const diffListRef = useRef<HTMLDivElement | null>(null);
  const { height: diffListH } = useSize(diffListRef);

  const intLufsRef = useRef<HTMLSpanElement | null>(null);
  const shortLufsRef = useRef<HTMLSpanElement | null>(null);
  const truePeakRef = useRef<HTMLSpanElement | null>(null);
  const headroomRef = useRef<HTMLSpanElement | null>(null);
  const idleLufsPillRef = useRef<HTMLSpanElement | null>(null);
  const meterFillLRef = useRef<HTMLSpanElement | null>(null);
  const meterFillRRef = useRef<HTMLSpanElement | null>(null);

  const isIdle = !plan && !busy && !errorText;

  const trackCounts = useMemo(() => {
    const stems = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    if (stems.length === 0) {
      return { active: 1, total: 1, label: '1 MASTER' };
    }
    const anySolo = stems.some((t) => Boolean(t.solo || t.mixer?.solo));
    const active = stems.filter((t) =>
      anySolo ? Boolean(t.solo || t.mixer?.solo) : !(t.muted || t.mixer?.muted),
    ).length;
    return { active, total: stems.length, label: `${active} / ${stems.length}` };
  }, [tracks]);

  const applyTelemetryDom = useCallback(
    (tele: Telemetry) => {
      const hasInt = Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69;
      const hasShort = Number.isFinite(tele.lufsShortTerm) && tele.lufsShortTerm > -69;
      const hasPeak = Number.isFinite(tele.truePeakMax) && tele.truePeakMax > -70;

      if (intLufsRef.current) {
        intLufsRef.current.textContent = hasInt ? `${tele.lufsIntegrated.toFixed(1)} LUFS` : '— LUFS';
        intLufsRef.current.classList.toggle('is-live', hasInt);
      }
      if (shortLufsRef.current) {
        shortLufsRef.current.textContent = hasShort ? `${tele.lufsShortTerm.toFixed(1)} LUFS` : '— LUFS';
        shortLufsRef.current.classList.toggle('is-live', hasShort);
      }
      if (truePeakRef.current) {
        truePeakRef.current.textContent = hasPeak ? `${tele.truePeakMax.toFixed(1)} dBTP` : '— dBTP';
        truePeakRef.current.classList.toggle('is-warn', hasPeak && tele.truePeakMax > -1.0 && tele.truePeakMax <= -0.1);
        truePeakRef.current.classList.toggle('is-hot', hasPeak && tele.truePeakMax > -0.1);
      }
      if (headroomRef.current) {
        if (hasInt) {
          const deltaLu = matchTargetLufs - tele.lufsIntegrated;
          const sign = deltaLu >= 0 ? '+' : '';
          headroomRef.current.textContent = `${sign}${deltaLu.toFixed(1)} LU · ${ceilDb.toFixed(1)} dBTP`;
          headroomRef.current.classList.toggle('is-hot', deltaLu < -1.0);
          headroomRef.current.classList.toggle('is-live', Math.abs(deltaLu) <= 1.0);
        } else {
          headroomRef.current.textContent = `${matchTargetLufs.toFixed(0)} LUFS · ${ceilDb.toFixed(1)} dBTP`;
          headroomRef.current.classList.remove('is-hot', 'is-live');
        }
      }
      if (idleLufsPillRef.current) {
        idleLufsPillRef.current.textContent = hasInt
          ? `${tele.lufsIntegrated.toFixed(1)} / ${matchTargetLufs.toFixed(0)} LUFS`
          : `${matchTargetLufs.toFixed(0)} LUFS`;
      }
      if (meterFillLRef.current) {
        const clampedL = Math.max(0, Math.min(1, Number.isFinite(tele.leftPeak) ? tele.leftPeak : 0));
        meterFillLRef.current.style.transform = `scaleX(${clampedL.toFixed(3)})`;
      }
      if (meterFillRRef.current) {
        const clampedR = Math.max(0, Math.min(1, Number.isFinite(tele.rightPeak) ? tele.rightPeak : 0));
        meterFillRRef.current.style.transform = `scaleX(${clampedR.toFixed(3)})`;
      }
    },
    [matchTargetLufs, ceilDb],
  );

  // Zero-re-render real-time telemetry subscription for Acoustic Telemetry Snapshot & live LUFS badge
  useEffect(() => {
    if (!isIdle) return;
    applyTelemetryDom(dspHost.getTelemetry());
    return dspHost.subscribeTelemetry(applyTelemetryDom);
  }, [isIdle, applyTelemetryDom]);

  // Measure available staged-diff list height dynamically so opsPerPage never clips on any viewport
  useLayoutEffect(() => {
    const el = diffListRef.current;
    if (!el || typeof window === 'undefined') return;
    const cs = window.getComputedStyle(el);
    const gapPx = parseFloat(cs.rowGap || cs.gap) || 4;
    const flexGrow = parseFloat(cs.flexGrow) || 0;
    const maxH = parseFloat(cs.maxHeight);
    const hasMaxH = Number.isFinite(maxH) && maxH > 0;
    const availH =
      flexGrow === 0 && hasMaxH
        ? maxH
        : hasMaxH && el.clientHeight > 0
          ? Math.min(el.clientHeight, maxH)
          : el.clientHeight;
    if (availH <= 0) return;
    const rowNode = el.querySelector<HTMLElement>('.diff-row');
    const rowH = rowNode && rowNode.getBoundingClientRect().height > 0 ? rowNode.getBoundingClientRect().height : 42;
    const next = Math.max(1, Math.floor((availH + gapPx) / (rowH + gapPx)));
    setOpsPerPage((prev) => (prev === next ? prev : next));
  }, [diffListH, windowH, plan?.operations.length]);

  const activeRoles = useMemo(() => {
    const set = new Set<string>();
    for (const t of tracks) {
      if (t.id === 'master' || t.mounted === false) continue;
      set.add(toBackendRole(t));
    }
    return Array.from(set).sort();
  }, [tracks]);

  const rolesKey = activeRoles.join(',');

  // Dynamically load contextual producer prompts from /api/studio/prompts
  useEffect(() => {
    const controller = new AbortController();
    const tele = dspHost.getTelemetry();
    const measured =
      Number.isFinite(tele.lufsIntegrated) && tele.lufsIntegrated > -69
        ? tele.lufsIntegrated
        : undefined;

    studioClient
      .prompts(activeRoles, measured, controller.signal)
      .then((res) => {
        const raw = (res as { prompts?: unknown[] })?.prompts;
        if (!Array.isArray(raw)) return;
        const normalized: QuickPrompt[] = raw
          .map((item, idx) => {
            if (typeof item === 'string') {
              return { id: `qp-${idx}`, label: item, prompt: item };
            }
            if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              const label = String(obj.label ?? obj.prompt ?? '').trim();
              const promptText = String(obj.prompt ?? obj.label ?? '').trim();
              if (!label) return null;
              return { id: String(obj.id ?? `qp-${idx}`), label, prompt: promptText };
            }
            return null;
          })
          .filter((item): item is QuickPrompt => Boolean(item))
          .slice(0, 4);
        if (normalized.length > 0) setQuickPrompts(normalized);
      })
      .catch(() => {});

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rolesKey]);

  const restorePreviewAudio = useCallback(() => {
    const snap = previewSnapshotRef.current;
    if (!snap) return;
    for (const [trackId, ts] of snap.tracks.entries()) {
      dawEngine.updateTrackDevices(trackId, ts.devices);
      dawEngine.updateTrackBus(trackId, ts.bus);
      dawEngine.updateTrackMixer(trackId, {
        volume: ts.volume,
        pan: ts.pan,
        muted: ts.muted,
        solo: ts.solo,
      });
      dawEngine.updateTrackSpatial(trackId, ts.spatial);
      for (const param of ts.automationParams) {
        const origLane = snap.existingLanes.find((l) => l.trackId === trackId && l.param === param);
        if (origLane) dawEngine.setAutomationLane(origLane);
        else dawEngine.clearAutomation(trackId, param);
      }
    }
    dawEngine.setMasterEq(snap.masterEq);
    previewSnapshotRef.current = null;
    setPreviewSide('A');
  }, []);

  // Ensure temporary preview state is restored cleanly on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      restorePreviewAudio();
    };
  }, [restorePreviewAudio]);

  // Report live loudness-match status to right dock switcher badge
  useEffect(() => {
    onStatusChange?.({
      matched: Boolean(plan),
      deltaLufs: plan?.loudnessMatch.deltaLufs ?? 0.0,
      previewSide: plan ? previewSide : null,
      busy,
    });
  }, [onStatusChange, plan, previewSide, busy]);

  const applyPreviewAudio = useCallback(
    (targetPlan: StagedPlan) => {
      restorePreviewAudio();
      const state = useDawStore.getState();
      const computed = computeNextStateForOps(targetPlan.operations, state);

      // Snapshot every affected track (plus master for loudness-matched compensationDb)
      const affectedIds = new Set<string>(['master']);
      for (const id of computed.trackDevices.keys()) affectedIds.add(id);
      for (const id of computed.trackBuses.keys()) affectedIds.add(id);
      for (const id of computed.trackMixers.keys()) affectedIds.add(id);
      for (const id of computed.trackSpatials.keys()) affectedIds.add(id);
      for (const lane of computed.automationLanes) affectedIds.add(lane.trackId);

      const snapTracks = new Map<string, TrackSnapshot>();
      for (const id of affectedIds) {
        const t = state.tracks.find((item) => item.id === id);
        if (!t) continue;
        snapTracks.set(id, {
          id,
          volume: t.mixer?.volume ?? t.volume ?? 1,
          pan: t.mixer?.pan ?? t.pan ?? 0,
          muted: Boolean(t.mixer?.muted ?? t.muted),
          solo: Boolean(t.mixer?.solo ?? t.solo),
          devices: structuredClone(t.devices ?? []),
          bus: { ...DEFAULT_BUS, ...(t.bus ?? {}) },
          spatial: {
            ...DEFAULT_SPATIAL,
            ...(t.spatial ?? {}),
            orbitKeyframes: structuredClone(t.spatial?.orbitKeyframes ?? []),
          },
          automationParams: computed.automationLanes
            .filter((l) => l.trackId === id)
            .map((l) => l.param),
        });
      }

      previewSnapshotRef.current = {
        tracks: snapTracks,
        masterEq: {
          ...state.masterEq,
          bands: state.masterEq.bands.map((b) => ({ ...b })),
        },
        existingLanes: structuredClone(state.automationLanes),
      };

      // Apply staged DSP graph live to dawEngine without mutating store history
      for (const [id, devices] of computed.trackDevices.entries()) {
        dawEngine.updateTrackDevices(id, devices);
      }
      for (const [id, mixer] of computed.trackMixers.entries()) {
        dawEngine.updateTrackMixer(id, mixer);
      }
      for (const [id, spatial] of computed.trackSpatials.entries()) {
        dawEngine.updateTrackSpatial(id, spatial);
      }
      for (const lane of computed.automationLanes) {
        dawEngine.setAutomationLane(lane);
      }
      if (computed.masterEq) {
        dawEngine.setMasterEq(computed.masterEq);
      }

      // Apply loudness-matched compensationDb on master bus so A/B compares at Δ 0.0 LUFS
      const compDb = targetPlan.loudnessMatch.compensationDb || 0;
      const masterBus = computed.trackBuses.get('master') ?? {
        ...DEFAULT_BUS,
        ...(state.tracks.find((t) => t.id === 'master')?.bus ?? {}),
      };
      for (const [id, bus] of computed.trackBuses.entries()) {
        if (id !== 'master') dawEngine.updateTrackBus(id, bus);
      }
      dawEngine.updateTrackBus('master', {
        ...masterBus,
        trimDb: Math.max(-24, Math.min(24, masterBus.trimDb + compDb)),
      });

      setPreviewSide('B');
    },
    [restorePreviewAudio],
  );

  const handleToggleAB = () => {
    if (!plan) return;
    if (previewSide === 'B') {
      restorePreviewAudio();
    } else {
      applyPreviewAudio(plan);
    }
  };

  const handleApplyPlan = () => {
    if (!plan || applied) return;
    // Restore clean pre-preview engine state before committing so Undo snapshot is exact
    restorePreviewAudio();

    const store = useDawStore.getState();
    const computed = computeNextStateForOps(plan.operations, store);

    store.pushHistory();

    for (const [id, devices] of computed.trackDevices.entries()) {
      store.setTrackDevices(id, devices);
    }
    for (const [id, bus] of computed.trackBuses.entries()) {
      store.updateTrackBus(id, bus);
    }
    for (const [id, mixer] of computed.trackMixers.entries()) {
      store.updateTrackMixer(id, mixer);
    }
    for (const [id, spatial] of computed.trackSpatials.entries()) {
      store.updateTrackSpatial(id, spatial);
    }
    for (const lane of computed.automationLanes) {
      store.upsertAutomationLane(lane);
    }
    if (computed.masterEq) {
      store.updateMasterEq(computed.masterEq);
    }
    if (computed.matchTargetLufs !== null) {
      store.setMatchTargetLufs(computed.matchTargetLufs);
      void dawEngine.matchLufs(computed.matchTargetLufs);
    }

    setApplied(true);
    toast.success(`Applied ${plan.operations.length} mix edit${plan.operations.length === 1 ? '' : 's'}`);
  };

  const handleDismissPlan = () => {
    restorePreviewAudio();
    setPlan(null);
    setUserPrompt(null);
    setApplied(false);
    setErrorText(null);
    setOpsPage(0);
  };

  const handleScanMix = async () => {
    if (busy) return;
    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setOpsPage(0);
    setUserPrompt('Run objective masking, headroom & loudness analysis.');
    setStatusStep('Measuring spectral masking & headroom...');

    try {
      const payload = buildTelemetryPayload();
      const report = (await mixClient.analyze(
        {
          songId: payload.songId,
          targetLufs: payload.targetLufs,
          master: payload.meterSnapshot.master,
          tracks: payload.meterSnapshot.tracks,
        },
        controller.signal,
      )) as Record<string, any>;

      if (controller.signal.aborted) return;

      const stagedOps = Array.isArray(report?.stagedOps) ? (report.stagedOps as StagedOp[]) : [];
      const lm = report?.loudnessMatch ?? {};
      const nextPlan: StagedPlan = {
        id: `scan_${Date.now().toString(36)}`,
        title: 'MIX DIAGNOSTIC',
        rationale:
          typeof report?.summary === 'string' && report.summary.trim()
            ? report.summary.trim()
            : `Measured ${payload.meterSnapshot.master.lufsI.toFixed(1)} LUFS against ${payload.targetLufs.toFixed(1)} LUFS target.`,
        loudnessMatch: {
          targetLufs: typeof lm.targetLufs === 'number' ? lm.targetLufs : payload.targetLufs,
          measuredLufs: typeof lm.measuredLufs === 'number' ? lm.measuredLufs : payload.meterSnapshot.master.lufsI,
          compensationDb: typeof lm.abCompensationDb === 'number' ? lm.abCompensationDb : 0,
          deltaLufs: typeof lm.deltaLufs === 'number' ? lm.deltaLufs : 0,
        },
        operations: stagedOps,
      };
      setPlan(nextPlan);
      if (stagedOps.length > 0) {
        applyPreviewAudio(nextPlan);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setErrorText(err instanceof Error ? err.message : 'Mix analysis failed');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const handleSubmitPrompt = async (promptText?: string) => {
    const trimmed = (promptText ?? input).trim();
    if (!trimmed || busy) return;

    restorePreviewAudio();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setInput('');
    setUserPrompt(trimmed);
    setBusy(true);
    setErrorText(null);
    setApplied(false);
    setOpsPage(0);
    setStatusStep('Analyzing session telemetry...');

    const streamedOps: StagedOp[] = [];
    let resolvedPlan: StagedPlan | null = null;
    let streamError: string | null = null;

    try {
      const payload = buildTelemetryPayload();
      const result = await studioClient.turn(
        {
          ...(payload as Record<string, unknown>),
          prompt: trimmed,
          stream: true,
        } as any,
        {
          signal: controller.signal,
          onEvent: (ev) => {
            const type = String(ev.type || '');
            if (type === 'status' && typeof ev.step === 'string') {
              setStatusStep(ev.step);
            } else if (type === 'operation' && ev.operation && typeof ev.operation === 'object') {
              streamedOps.push(ev.operation as StagedOp);
            } else if ((type === 'plan' || type === 'done') && ev.plan && typeof ev.plan === 'object') {
              resolvedPlan = ev.plan as StagedPlan;
            } else if (type === 'error' && typeof ev.message === 'string') {
              streamError = ev.message;
            }
          },
        },
      );

      if (controller.signal.aborted) return;
      if (streamError) throw new Error(streamError);

      const finalPlan: StagedPlan | null =
        resolvedPlan ??
        ((result as Record<string, unknown>)?.plan as StagedPlan | undefined) ??
        (streamedOps.length > 0
          ? {
              id: `turn_${Date.now().toString(36)}`,
              title: 'STAGED MIX EDITS',
              rationale: String((result as Record<string, unknown>)?.summary || 'Staged edits ready for loudness-matched audition.'),
              loudnessMatch: {
                targetLufs: matchTargetLufs,
                measuredLufs: null,
                compensationDb: 0,
                deltaLufs: 0,
              },
              operations: streamedOps,
            }
          : null);

      if (!finalPlan) {
        throw new Error('No mix edits returned for that request.');
      }

      setPlan(finalPlan);
      if (finalPlan.operations.length > 0) {
        applyPreviewAudio(finalPlan);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setErrorText(err instanceof Error ? err.message : 'Mix assistant request failed');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setStatusStep('');
    }
  };

  const totalOpPages = plan ? Math.max(1, Math.ceil(plan.operations.length / opsPerPage)) : 1;
  const safeOpPage = Math.max(0, Math.min(totalOpPages - 1, opsPage));
  const visibleOps = plan
    ? plan.operations.slice(safeOpPage * opsPerPage, (safeOpPage + 1) * opsPerPage)
    : [];

  return (
    <div className={`asst-panel ${isIdle ? 'is-idle' : 'has-active-card'}`}>
      <div className="asst-feed">
        {userPrompt && !isMobile && <div className="msg-user">{userPrompt}</div>}

        {busy && (
          <div className="msg-asst-card is-loading">
            <div className="asst-card-head">
              <span className="asst-card-title">
                <Loader2 size={12} className="toolbox-spin-icon" />
                <span>STAGING PLAN</span>
              </span>
              <button
                type="button"
                className="deck-btn-xs"
                onClick={() => abortRef.current?.abort()}
              >
                STOP
              </button>
            </div>
            <div className="asst-diag">{statusStep || 'Analyzing mix...'}</div>
          </div>
        )}

        {errorText && !busy && (
          <div className="msg-asst-card is-error" role="alert">
            <div className="asst-card-head">
              <span className="asst-card-title">ASSISTANT</span>
              <button type="button" className="deck-btn-xs" onClick={handleDismissPlan} aria-label="Dismiss error">
                <X size={12} />
              </button>
            </div>
            <div className="asst-diag">{errorText}</div>
          </div>
        )}

        {plan && !busy && (
          <div className="msg-asst-card">
            <div className="asst-card-head">
              <span className="asst-card-title">
                ◈ {plan.title} · {plan.operations.length} EDIT{plan.operations.length === 1 ? '' : 'S'}
              </span>
              <div className="asst-card-head-right">
                {totalOpPages > 1 && (
                  <div className="asst-ops-pager">
                    <button
                      type="button"
                      className="lyrics-pager-btn"
                      disabled={safeOpPage <= 0}
                      onClick={() => setOpsPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous staged edits"
                    >
                      ‹
                    </button>
                    <span>
                      {safeOpPage + 1}/{totalOpPages}
                    </span>
                    <button
                      type="button"
                      className="lyrics-pager-btn"
                      disabled={safeOpPage >= totalOpPages - 1}
                      onClick={() => setOpsPage((p) => Math.min(totalOpPages - 1, p + 1))}
                      aria-label="Next staged edits"
                    >
                      ›
                    </button>
                  </div>
                )}
                {plan.range && (
                  <span className="asst-range-pill">
                    {formatShortTime(plan.range.startSec)} – {formatShortTime(plan.range.endSec)}
                  </span>
                )}
              </div>
            </div>

            {!isMobile && <div className="asst-diag">{plan.rationale}</div>}

            {visibleOps.length > 0 && (
              <div ref={diffListRef} className="diff-list">
                {visibleOps.map((op, idx) => {
                  const rowColor = resolveOpAccent(op, tracks);
                  return (
                    <div
                      key={`${op.op}-${op.trackId ?? 'm'}-${safeOpPage * opsPerPage + idx}`}
                      className="diff-row"
                      style={{ '--row-col': rowColor } as React.CSSProperties}
                    >
                      <div className="diff-top">
                        <span className="diff-label">{op.label}</span>
                        <span className={`diff-state ${applied ? 'is-applied' : ''}`}>
                          {applied ? 'APPLIED' : 'STAGED'}
                        </span>
                      </div>
                      <div className="diff-val">{op.summary}</div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="ab-card-bar">
              {plan.operations.length > 0 && !applied && (
                <>
                  <button
                    type="button"
                    className={`asst-ab-btn ${previewSide === 'B' ? 'is-b' : ''}`}
                    onClick={handleToggleAB}
                  >
                    <SlidersHorizontal size={12} />
                    <span>A/B PREVIEW · {previewSide}</span>
                  </button>
                  <button
                    type="button"
                    className="asst-apply-btn"
                    onClick={handleApplyPlan}
                  >
                    <Check size={12} />
                    <span>APPLY</span>
                  </button>
                </>
              )}
              {applied && (
                <span className="asst-applied-badge">
                  <Check size={12} />
                  <span>APPLIED</span>
                </span>
              )}
              <button
                type="button"
                className="asst-dismiss-btn"
                onClick={handleDismissPlan}
                aria-label="Dismiss staged edits"
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )}

        {isIdle && (
          <>
            <div className="asst-idle-bar">
              <button
                type="button"
                className="asst-scan-btn"
                onClick={() => void handleScanMix()}
              >
                <Radar size={13} />
                <span>SCAN MIX</span>
              </button>
              <span ref={idleLufsPillRef} className="asst-target-pill">
                {matchTargetLufs.toFixed(0)} LUFS
              </span>
            </div>

            {!isMobile && (
              <div className="asst-telemetry-card" aria-label="Live acoustic telemetry">
                <div className="asst-tele-row-3">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">INT LUFS</span>
                    <span ref={intLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">SHORT</span>
                    <span ref={shortLufsRef} className="asst-tele-val">— LUFS</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TRUE PEAK</span>
                    <span ref={truePeakRef} className="asst-tele-val">— dBTP</span>
                  </div>
                </div>
                <div className="asst-tele-row-2">
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">ACTIVE TRACKS</span>
                    <span className="asst-tele-val is-accent">{trackCounts.label}</span>
                  </div>
                  <div className="asst-tele-cell">
                    <span className="asst-tele-lbl">TARGET HEADROOM</span>
                    <span ref={headroomRef} className="asst-tele-val">
                      {matchTargetLufs.toFixed(0)} LUFS · {ceilDb.toFixed(1)} dBTP
                    </span>
                  </div>
                </div>
                <div className="asst-tele-meter" aria-hidden="true">
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillLRef} className="asst-tele-meter-fill" />
                  </span>
                  <span className="asst-tele-meter-track">
                    <span ref={meterFillRRef} className="asst-tele-meter-fill" />
                  </span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Live Contextual Producer Prompts from /api/studio/prompts ONLY */}
      {!plan && !busy && quickPrompts.length > 0 && (
        <div className="asst-quick-block">
          <div className="quick-prompts-grid">
            {quickPrompts.map((qp) => (
              <button
                key={qp.id}
                type="button"
                className="qp-btn"
                disabled={busy}
                onClick={() => void handleSubmitPrompt(qp.prompt)}
              >
                <span className="qp-label">{qp.label}</span>
                <span className="qp-arrow" aria-hidden="true">→</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Pinned Prompt Input + SEND */}
      <form
        className="asst-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmitPrompt();
        }}
      >
        <input
          type="text"
          className="asst-input"
          aria-label="Ask mix assistant"
          placeholder="Ask mix assistant..."
          value={input}
          disabled={busy}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          type="submit"
          className="asst-send-btn"
          disabled={busy || !input.trim()}
        >
          <ArrowRight size={13} />
          <span>SEND</span>
        </button>
      </form>
    </div>
  );
};
