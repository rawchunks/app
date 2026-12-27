import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Trash2, Waves } from 'lucide-react';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import { fetchPluginShelf, wclapHost } from '@/lib/daw/wclap';
import type { DAWTrack, GlobalModRoute, GlobalModSource } from '@/lib/daw/types';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
import { Tooltip } from '@/components/ui/tooltip';

type ModSourceKind = GlobalModSource['kind'];

export type ModRouteCurveId = 0 | 1 | 2 | 3;

export const MOD_ROUTE_CURVES: ReadonlyArray<{
  id: ModRouteCurveId;
  label: string;
  desc: string;
}> = [
  { id: 0, label: 'LIN', desc: 'Linear modulation curve' },
  { id: 1, label: 'EXP', desc: 'Exponential modulation curve' },
  { id: 2, label: 'S', desc: 'Smooth S-curve modulation' },
  { id: 3, label: 'STP', desc: 'Stepped modulation curve' },
];

const MOD_SOURCES: ReadonlyArray<{ id: number; label: string; kind: ModSourceKind }> = [
  { id: 0, label: 'M1', kind: 'macro' },
  { id: 1, label: 'M2', kind: 'macro' },
  { id: 2, label: 'M3', kind: 'macro' },
  { id: 3, label: 'M4', kind: 'macro' },
  { id: 4, label: 'LFO 1', kind: 'lfo' },
  { id: 5, label: 'ENV 1', kind: 'env' },
  { id: 6, label: 'S&H', kind: 'snh' },
  { id: 7, label: 'CHAOS', kind: 'chaos' },
  { id: 8, label: 'PHYS', kind: 'physics' },
  { id: 9, label: 'GEST', kind: 'gesture' },
];

const LFO_SHAPES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'Sine' },
  { id: 1, label: 'Tri' },
  { id: 2, label: 'Saw' },
  { id: 3, label: 'Sq' },
];

const CHAOS_AXES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'X' },
  { id: 1, label: 'Y' },
  { id: 2, label: 'Z' },
];

const PHYSICS_MODES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'Bounce' },
  { id: 1, label: 'Pend' },
];

const GESTURE_MODES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'Pad' },
  { id: 1, label: 'Song' },
  { id: 2, label: 'Notes' },
];

function shapeCurveNorm(v: number, curve: number, bipolar: boolean): number {
  const base = bipolar ? Math.max(-1, Math.min(1, v)) : Math.max(0, Math.min(1, 0.5 * (v + 1)));
  const mag = Math.abs(base);
  const sign = base < 0 ? -1 : 1;
  if (curve === 1) return sign * Math.pow(mag, 2.2);
  if (curve === 2) return sign * (mag * mag * (3 - 2 * mag));
  if (curve === 3) return sign * (Math.round(mag * 4) / 4);
  return base;
}

function evalSourceValue(
  srcId: number,
  tSec: number,
  macros: readonly number[],
  sources: readonly GlobalModSource[],
  gestureVal: number,
  trackId: string,
): number {
  if (srcId >= 0 && srcId <= 3) {
    return (macros[srcId] ?? 0.5) * 2 - 1;
  }
  const src = sources.find((s) => s.id === srcId);
  if (srcId === 4 || src?.kind === 'lfo') {
    const rate = Math.max(0.05, src?.p0 ?? 1.2);
    const shape = Math.round(src?.p1 ?? 0);
    const ph = (tSec * rate) % 1;
    if (shape === 1) return ph < 0.25 ? 4 * ph : ph < 0.75 ? 2 - 4 * ph : 4 * ph - 4;
    if (shape === 2) return 2 * ph - 1;
    if (shape === 3) return ph < 0.5 ? 1 : -1;
    return Math.sin(ph * Math.PI * 2);
  }
  if (srcId === 5 || src?.kind === 'env') {
    const frame = dspHost.getTelemetry();
    const tm = frame.trackMeters[trackId];
    const lvl = Math.max(tm?.left ?? 0, tm?.right ?? 0, frame.leftRms ?? 0);
    return Math.max(-1, Math.min(1, lvl * 2 - 1));
  }
  if (srcId === 6 || src?.kind === 'snh') {
    const rate = Math.max(0.1, src?.p0 ?? 2.0);
    const step = Math.floor(tSec * rate);
    const hash = Math.sin(step * 12.9898 + 78.233) * 43758.5453;
    return (hash - Math.floor(hash)) * 2 - 1;
  }
  if (srcId === 7 || src?.kind === 'chaos') {
    const rate = Math.max(0.05, src?.p0 ?? 1.6);
    const axis = Math.round(src?.p1 ?? 0);
    const w = tSec * rate * 1.4;
    const raw =
      axis === 1
        ? Math.sin(w * 1.618) * 0.6 + Math.cos(w * 2.718) * 0.4
        : axis === 2
          ? Math.cos(w * 1.324) * 0.65 + Math.sin(w * 3.141) * 0.35
          : Math.sin(w * 1.27) * 0.55 + Math.sin(w * 2.31 + 0.9) * 0.45;
    return Math.max(-1, Math.min(1, raw));
  }
  if (srcId === 8 || src?.kind === 'physics') {
    const isPend = (src?.p0 ?? 0) >= 0.5;
    const freq = Math.max(0.1, src?.p1 ?? 1.4);
    const damp = Math.max(0.05, Math.min(0.99, src?.p2 ?? 0.72));
    if (isPend) {
      const cyc = (tSec * freq) % 4;
      return Math.sin(cyc * Math.PI * 2) * Math.exp(-cyc * (1 - damp) * 0.9);
    }
    const ph = (tSec * freq) % 1;
    const parabola = 1 - Math.pow(ph * 2 - 1, 2);
    return Math.max(-1, Math.min(1, parabola * 2 - 1));
  }
  if (srcId === 9 || src?.kind === 'gesture') {
    const sub = Math.round(src?.p0 ?? 0);
    if (sub === 1) {
      const period = Math.max(1, src?.p1 ?? 16);
      const frame = dspHost.getTelemetry();
      const beat = (frame.playheadSec * (dspHost.getBpm() || 120)) / 60;
      return ((beat / period) % 1) * 2 - 1;
    }
    return Math.max(-1, Math.min(1, gestureVal * 2 - 1));
  }
  return 0;
}

interface ExcursionArcProps {
  srcId: number;
  depth: number;
  bipolar: boolean;
  curve: number;
  trackId: string;
  macrosRef: React.MutableRefObject<readonly number[]>;
  sourcesRef: React.MutableRefObject<readonly GlobalModSource[]>;
  gestureRef: React.MutableRefObject<number>;
  size?: number;
}

/**
 * Zero-re-render 120 Hz modulation excursion arc rendered directly on `<canvas>` via rAF ref.
 */
const ModExcursionArc: React.FC<ExcursionArcProps> = ({
  srcId,
  depth,
  bipolar,
  curve,
  trackId,
  macrosRef,
  sourcesRef,
  gestureRef,
  size = 18,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ srcId, depth, bipolar, curve, trackId, size });
  propsRef.current = { srcId, depth, bipolar, curve, trackId, size };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof requestAnimationFrame !== 'function') return;
    let rafId = 0;
    const startMs = performance.now();

    const tick = (now: number) => {
      const { srcId: id, depth: d, bipolar: bi, curve: cv, trackId: tid, size: px } = propsRef.current;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
        const bw = Math.round(px * dpr);
        if (canvas.width !== bw || canvas.height !== bw) {
          canvas.width = bw;
          canvas.height = bw;
        }
        const pal = readPluginPalette();
        const tSec = (now - startMs) * 0.001;
        const raw = evalSourceValue(id, tSec, macrosRef.current, sourcesRef.current, gestureRef.current, tid);
        const shaped = shapeCurveNorm(raw, cv, bi) * d;

        const cx = px * 0.5;
        const cy = px * 0.5;
        const r = Math.max(3, px * 0.38);
        const startA = Math.PI * 0.75;
        const sweepA = Math.PI * 1.5;

        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, px, px);

        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.strokeStyle = colorAlpha(pal.ink, 0.16);
        ctx.beginPath();
        ctx.arc(cx, cy, r, startA, startA + sweepA);
        ctx.stroke();

        const anchorA = bi ? startA + sweepA * 0.5 : startA;
        const targetA = bi
          ? anchorA + Math.max(-1, Math.min(1, shaped)) * (sweepA * 0.5)
          : startA + Math.max(0, Math.min(1, Math.abs(shaped))) * sweepA;

        ctx.strokeStyle = shaped < 0 ? pal.amber : pal.primary;
        ctx.beginPath();
        if (targetA >= anchorA) {
          ctx.arc(cx, cy, r, anchorA, targetA, false);
        } else {
          ctx.arc(cx, cy, r, anchorA, targetA, true);
        }
        ctx.stroke();
        ctx.restore();
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [macrosRef, sourcesRef, gestureRef]);

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      aria-hidden="true"
      style={{ width: `${size}px`, height: `${size}px`, display: 'block', flexShrink: 0 }}
    />
  );
};

export interface ModulateBarProps {
  track: DAWTrack;
  compact?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  onRouteCountChange?: (count: number) => void;
  hideCollapsedStrip?: boolean;
}

export const ModulateBar: React.FC<ModulateBarProps> = ({
  track,
  compact = false,
  expanded: controlledExpanded,
  onToggleExpanded,
  onRouteCountChange,
  hideCollapsedStrip = false,
}) => {
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const toggleExpanded = useCallback(() => {
    if (onToggleExpanded) {
      onToggleExpanded();
    } else {
      setInternalExpanded((v) => !v);
    }
  }, [onToggleExpanded]);
  const macros = useDawStore((s) => s.modMacros);
  const modSources = useDawStore((s) => s.modSources);
  const routes = useDawStore((s) => s.globalModRoutes);
  const setModMacro = useDawStore((s) => s.setModMacro);
  const setModSource = useDawStore((s) => s.setModSource);
  const addGlobalModRoute = useDawStore((s) => s.addGlobalModRoute);
  const setGlobalModRoutes = useDawStore((s) => s.setGlobalModRoutes);
  const clearGlobalModRoutes = useDawStore((s) => s.clearGlobalModRoutes);

  const lfoSource = useMemo(() => modSources.find((s) => s.id === 4), [modSources]);
  const envSource = useMemo(() => modSources.find((s) => s.id === 5), [modSources]);
  const snhSource = useMemo(() => modSources.find((s) => s.id === 6), [modSources]);
  const chaosSource = useMemo(() => modSources.find((s) => s.id === 7), [modSources]);
  const physSource = useMemo(() => modSources.find((s) => s.id === 8), [modSources]);
  const gestSource = useMemo(() => modSources.find((s) => s.id === 9), [modSources]);

  const lfoRateHz = lfoSource?.p0 ?? 1.2;
  const lfoShape = Math.round(lfoSource?.p1 ?? 0);
  const envAttackMs = Math.round(envSource?.p1 ?? 12);
  const envReleaseMs = Math.round(envSource?.p2 ?? 140);
  const snhRateHz = snhSource?.p0 ?? 2.0;
  const chaosRateHz = chaosSource?.p0 ?? 1.6;
  const chaosAxis = Math.round(chaosSource?.p1 ?? 0);
  const chaosLoop = Math.round(chaosSource?.p2 ?? 0);
  const chaosLock = chaosSource?.p3 ?? 0.5;
  const physMode = (physSource?.p0 ?? 0) >= 0.5 ? 1 : 0;
  const physFreq = physSource?.p1 ?? 1.4;
  const physDamp = physSource?.p2 ?? 0.72;
  const physImpulse = physSource?.p3 ?? 0.8;
  const gestMode = Math.round(gestSource?.p0 ?? 0);
  const gestBeats = Math.round(gestSource?.p1 ?? 16);
  const gestSmoothMs = Math.round(gestSource?.p2 ?? 24);

  const [selectedSrcId, setSelectedSrcId] = useState<number>(4);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [selectedParam, setSelectedParam] = useState<string>('');
  const [routeDepth, setRouteDepth] = useState<number>(0.35);
  const [bipolar, setBipolar] = useState<boolean>(true);
  const [routeCurve, setRouteCurve] = useState<ModRouteCurveId>(0);
  const [gestureValue, setGestureValue] = useState<number>(0.5);
  const [manifestTick, setManifestTick] = useState<number>(0);

  const macrosRef = useRef<readonly number[]>(macros);
  macrosRef.current = macros;
  const sourcesRef = useRef<readonly GlobalModSource[]>(modSources);
  sourcesRef.current = modSources;
  const gestureRef = useRef<number>(gestureValue);
  gestureRef.current = gestureValue;

  const trackDevices = useMemo(
    () => (track.devices ?? []).filter((d) => d.enabled && !d.bypassed),
    [track.devices],
  );

  const activeDevice = useMemo(
    () => trackDevices.find((d) => d.id === selectedDeviceId) ?? trackDevices[0] ?? null,
    [trackDevices, selectedDeviceId],
  );

  useEffect(() => {
    if (!expanded || !activeDevice || activeDevice.kind !== 'wclap' || !activeDevice.pluginId) return;
    if (wclapHost.getInstance(activeDevice.id)?.manifest || wclapHost.getManifest(activeDevice.pluginId)) {
      return;
    }
    let cancelled = false;
    void fetchPluginShelf().then((shelf) => {
      if (!cancelled && shelf.length > 0) {
        setManifestTick((n) => n + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, activeDevice]);

  const paramOptions = useMemo(() => {
    if (!activeDevice) return [] as Array<{ key: string; label: string }>;
    const out: Array<{ key: string; label: string }> = [];
    const seen = new Set<string>();
    const hiddenKeys = new Set<string>();
    if (activeDevice.kind === 'wclap') {
      const manifest =
        wclapHost.getInstance(activeDevice.id)?.manifest ??
        (activeDevice.pluginId ? wclapHost.getManifest(activeDevice.pluginId) : undefined);
      for (const spec of manifest?.params ?? []) {
        if (spec.hidden) {
          hiddenKeys.add(String(spec.id));
          if (spec.key) hiddenKeys.add(spec.key);
          continue;
        }
        if (spec.readonly) continue;
        const key = String(spec.id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, label: spec.name || spec.key || key });
      }
    }
    for (const [k, v] of Object.entries(activeDevice.params ?? {})) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (hiddenKeys.has(k) || seen.has(k)) continue;
      seen.add(k);
      out.push({ key: k, label: k });
    }
    return out.slice(0, 48);
  }, [activeDevice, manifestTick]);

  const effectiveParam = useMemo(() => {
    if (selectedParam && paramOptions.some((opt) => opt.key === selectedParam)) return selectedParam;
    return paramOptions[0]?.key ?? '';
  }, [selectedParam, paramOptions]);

  const pushLfoSource = useCallback(
    (rate: number, shape: number) => {
      setModSource({ id: 4, kind: 'lfo', p0: rate, p1: shape, p2: 0, p3: 0 });
    },
    [setModSource],
  );

  const pushEnvSource = useCallback(
    (attMs: number, relMs: number) => {
      setModSource({ id: 5, kind: 'env', p0: 0, p1: attMs, p2: relMs, p3: 1 });
    },
    [setModSource],
  );

  const pushSnhSource = useCallback(
    (rate: number) => {
      setModSource({ id: 6, kind: 'snh', p0: rate, p1: 0, p2: 0, p3: 0 });
    },
    [setModSource],
  );

  const pushChaosSource = useCallback(
    (rate: number, axis: number, loopLen: number, lock: number) => {
      setModSource({ id: 7, kind: 'chaos', p0: rate, p1: axis, p2: loopLen, p3: lock });
    },
    [setModSource],
  );

  const pushPhysicsSource = useCallback(
    (mode: number, freq: number, damp: number, impulse: number) => {
      setModSource({ id: 8, kind: 'physics', p0: mode, p1: freq, p2: damp, p3: impulse });
    },
    [setModSource],
  );

  const pushGestureSource = useCallback(
    (subMode: number, periodBeats: number, smoothMs: number) => {
      setModSource({ id: 9, kind: 'gesture', p0: subMode, p1: periodBeats, p2: smoothMs, p3: 0 });
    },
    [setModSource],
  );

  const handleFeedGesture = useCallback(
    (nextVal: number) => {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(nextVal) ? nextVal : 0.5));
      setGestureValue(clamped);
      gestureRef.current = clamped;
      if (!gestSource) {
        pushGestureSource(gestMode, gestBeats, gestSmoothMs);
      }
      dawEngine.feedModGesture(9, clamped);
    },
    [gestSource, gestMode, gestBeats, gestSmoothMs, pushGestureSource],
  );

  const handleMacroChange = useCallback(
    (idx: number, val: number) => {
      setModMacro(idx, val);
    },
    [setModMacro],
  );

  const handleSelectSource = useCallback(
    (srcId: number) => {
      setSelectedSrcId(srcId);
      if (srcId === 7 && !chaosSource) {
        pushChaosSource(chaosRateHz, chaosAxis, chaosLoop, chaosLock);
      } else if (srcId === 8 && !physSource) {
        pushPhysicsSource(physMode, physFreq, physDamp, physImpulse);
      } else if (srcId === 9 && !gestSource) {
        pushGestureSource(gestMode, gestBeats, gestSmoothMs);
      }
    },
    [
      chaosSource,
      chaosRateHz,
      chaosAxis,
      chaosLoop,
      chaosLock,
      physSource,
      physMode,
      physFreq,
      physDamp,
      physImpulse,
      gestSource,
      gestMode,
      gestBeats,
      gestSmoothMs,
      pushChaosSource,
      pushPhysicsSource,
      pushGestureSource,
    ],
  );

  const handleAddRoute = useCallback(() => {
    if (!activeDevice || !effectiveParam) return;
    if (selectedSrcId === 4) {
      pushLfoSource(lfoRateHz, lfoShape);
    } else if (selectedSrcId === 5) {
      pushEnvSource(envAttackMs, envReleaseMs);
    } else if (selectedSrcId === 6) {
      pushSnhSource(snhRateHz);
    } else if (selectedSrcId === 7) {
      pushChaosSource(chaosRateHz, chaosAxis, chaosLoop, chaosLock);
    } else if (selectedSrcId === 8) {
      pushPhysicsSource(physMode, physFreq, physDamp, physImpulse);
    } else if (selectedSrcId === 9) {
      pushGestureSource(gestMode, gestBeats, gestSmoothMs);
      dawEngine.feedModGesture(9, gestureRef.current);
    } else if (selectedSrcId >= 0 && selectedSrcId <= 3) {
      setModMacro(selectedSrcId, macros[selectedSrcId]);
    }

    const nextRoute: GlobalModRoute = {
      id: `mod-${Date.now().toString(36)}-${routes.length + 1}`,
      srcId: selectedSrcId,
      targetTrackId: track.id,
      targetDeviceId: activeDevice.id,
      targetParam: effectiveParam,
      depth: routeDepth,
      bipolar,
      curve: routeCurve,
      deviceName: activeDevice.name,
      deviceKind: activeDevice.kind,
    };
    addGlobalModRoute(nextRoute);
  }, [
    activeDevice,
    effectiveParam,
    selectedSrcId,
    lfoRateHz,
    lfoShape,
    envAttackMs,
    envReleaseMs,
    snhRateHz,
    chaosRateHz,
    chaosAxis,
    chaosLoop,
    chaosLock,
    physMode,
    physFreq,
    physDamp,
    physImpulse,
    gestMode,
    gestBeats,
    gestSmoothMs,
    macros,
    track.id,
    routeDepth,
    bipolar,
    routeCurve,
    routes.length,
    pushLfoSource,
    pushEnvSource,
    pushSnhSource,
    pushChaosSource,
    pushPhysicsSource,
    pushGestureSource,
    setModMacro,
    addGlobalModRoute,
  ]);

  const handleCycleExistingRouteCurve = useCallback(
    (routeId: string | undefined, idxInAll: number) => {
      const nextRoutes = routes.map((r, i) => {
        const match = routeId ? r.id === routeId : i === idxInAll;
        if (!match) return r;
        const cur = Number.isFinite(r.curve) ? Math.max(0, Math.min(3, Math.round(r.curve!))) : 0;
        const nextCurve = ((cur + 1) % 4) as ModRouteCurveId;
        return { ...r, curve: nextCurve };
      });
      setGlobalModRoutes(nextRoutes);
    },
    [routes, setGlobalModRoutes],
  );

  const handleClearRoutes = useCallback(() => {
    clearGlobalModRoutes(track.id);
  }, [clearGlobalModRoutes, track.id]);

  const trackRoutes = useMemo(
    () => routes.filter((r) => r.targetTrackId === track.id),
    [routes, track.id],
  );

  useEffect(() => {
    onRouteCountChange?.(trackRoutes.length);
  }, [onRouteCountChange, trackRoutes.length]);

  if (hideCollapsedStrip && !expanded) {
    return null;
  }

  const activeCurveMeta = MOD_ROUTE_CURVES[routeCurve] ?? MOD_ROUTE_CURVES[0];

  return (
    <div className={`wb-mod-strip ${expanded ? 'is-open' : ''}`} role="region" aria-label="Modulators">
      <div className="wb-mod-row">
        <button
          type="button"
          className={`wb-mod-chip ${expanded ? 'active' : ''}`}
          aria-expanded={expanded}
          onClick={toggleExpanded}
        >
          {expanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
          <Waves size={11} aria-hidden="true" />
          <span>MOD</span>
        </button>

        {!expanded && (
          <>
            {macros.slice(0, compact ? 2 : 4).map((val, idx) => (
              <span key={idx} className="wb-mod-chip">
                M{idx + 1} {Math.round(val * 100)}%
              </span>
            ))}
            <span className="wb-mod-chip">
              {trackRoutes.length} {trackRoutes.length === 1 ? 'ROUTE' : 'ROUTES'}
            </span>
          </>
        )}

        {expanded && (
          <>
            {compact ? (
              <select
                className="wb-mini-select"
                aria-label="Modulation source"
                value={selectedSrcId}
                onChange={(e) => handleSelectSource(Number(e.target.value))}
              >
                {MOD_SOURCES.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.label}
                  </option>
                ))}
              </select>
            ) : (
              MOD_SOURCES.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  className={`wb-mod-chip ${selectedSrcId === src.id ? 'active' : ''}`}
                  aria-pressed={selectedSrcId === src.id}
                  onClick={() => handleSelectSource(src.id)}
                >
                  {src.label}
                </button>
              ))
            )}
            <ModExcursionArc
              srcId={selectedSrcId}
              depth={routeDepth}
              bipolar={bipolar}
              curve={routeCurve}
              trackId={track.id}
              macrosRef={macrosRef}
              sourcesRef={sourcesRef}
              gestureRef={gestureRef}
              size={18}
            />
            {trackRoutes.length > 0 && (
              <Tooltip title="Clear Track Mod Routes" description="Remove modulation assignments targeting this track">
                <button
                  type="button"
                  className="wb-mod-chip"
                  aria-label="Clear modulation routes"
                  onClick={handleClearRoutes}
                >
                  <Trash2 size={10} aria-hidden="true" />
                  <span>CLR</span>
                </button>
              </Tooltip>
            )}
          </>
        )}
      </div>

      {expanded && (
        <>
          <div className="wb-mod-row">
            {macros.map((val, idx) => (
              <label key={idx} className="wb-zone-ctrl">
                <span>M{idx + 1} {Math.round(val * 100)}%</span>
                <input
                  type="range"
                  aria-label={`Macro ${idx + 1}`}
                  min={0}
                  max={1}
                  step={0.01}
                  value={val}
                  onChange={(e) => handleMacroChange(idx, Number(e.target.value))}
                />
              </label>
            ))}
          </div>

          <div className="wb-mod-row">
            {selectedSrcId === 4 ? (
              <>
                <label className="wb-zone-ctrl">
                  <span>RATE {lfoRateHz.toFixed(1)}Hz</span>
                  <input
                    type="range"
                    aria-label="LFO rate Hz"
                    min={0.1}
                    max={20}
                    step={0.1}
                    value={lfoRateHz}
                    onChange={(e) => pushLfoSource(Number(e.target.value), lfoShape)}
                  />
                </label>
                {LFO_SHAPES.map((sh) => (
                  <button
                    key={sh.id}
                    type="button"
                    className={`wb-mod-chip ${lfoShape === sh.id ? 'active' : ''}`}
                    onClick={() => pushLfoSource(lfoRateHz, sh.id)}
                  >
                    {sh.label}
                  </button>
                ))}
              </>
            ) : selectedSrcId === 6 ? (
              <label className="wb-zone-ctrl">
                <span>S&amp;H {snhRateHz.toFixed(1)}Hz</span>
                <input
                  type="range"
                  aria-label="Sample and Hold rate Hz"
                  min={0.1}
                  max={20}
                  step={0.1}
                  value={snhRateHz}
                  onChange={(e) => pushSnhSource(Number(e.target.value))}
                />
              </label>
            ) : selectedSrcId === 5 ? (
              <>
                <label className="wb-zone-ctrl">
                  <span>ATK {envAttackMs}ms</span>
                  <input
                    type="range"
                    aria-label="Envelope attack ms"
                    min={1}
                    max={200}
                    step={1}
                    value={envAttackMs}
                    onChange={(e) => pushEnvSource(Number(e.target.value), envReleaseMs)}
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>REL {envReleaseMs}ms</span>
                  <input
                    type="range"
                    aria-label="Envelope release ms"
                    min={10}
                    max={800}
                    step={5}
                    value={envReleaseMs}
                    onChange={(e) => pushEnvSource(envAttackMs, Number(e.target.value))}
                  />
                </label>
              </>
            ) : selectedSrcId === 7 ? (
              <>
                <label className="wb-zone-ctrl">
                  <span>RATE {chaosRateHz.toFixed(1)}Hz</span>
                  <input
                    type="range"
                    aria-label="Chaos rate Hz"
                    min={0.05}
                    max={20}
                    step={0.05}
                    value={chaosRateHz}
                    onChange={(e) => pushChaosSource(Number(e.target.value), chaosAxis, chaosLoop, chaosLock)}
                  />
                </label>
                {CHAOS_AXES.map((ax) => (
                  <button
                    key={ax.id}
                    type="button"
                    className={`wb-mod-chip ${chaosAxis === ax.id ? 'active' : ''}`}
                    onClick={() => pushChaosSource(chaosRateHz, ax.id, chaosLoop, chaosLock)}
                  >
                    {ax.label}
                  </button>
                ))}
                <label className="wb-zone-ctrl">
                  <span>LOOP {chaosLoop === 0 ? 'FREE' : `${chaosLoop}S`}</span>
                  <input
                    type="range"
                    aria-label="Chaos shift-register loop steps"
                    min={0}
                    max={32}
                    step={1}
                    value={chaosLoop}
                    onChange={(e) => pushChaosSource(chaosRateHz, chaosAxis, Number(e.target.value), chaosLock)}
                  />
                </label>
              </>
            ) : selectedSrcId === 8 ? (
              <>
                {PHYSICS_MODES.map((pm) => (
                  <button
                    key={pm.id}
                    type="button"
                    className={`wb-mod-chip ${physMode === pm.id ? 'active' : ''}`}
                    onClick={() => pushPhysicsSource(pm.id, physFreq, physDamp, physImpulse)}
                  >
                    {pm.label}
                  </button>
                ))}
                <label className="wb-zone-ctrl">
                  <span>FREQ {physFreq.toFixed(1)}Hz</span>
                  <input
                    type="range"
                    aria-label="Physics frequency Hz"
                    min={0.1}
                    max={15}
                    step={0.1}
                    value={physFreq}
                    onChange={(e) => pushPhysicsSource(physMode, Number(e.target.value), physDamp, physImpulse)}
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>DAMP {Math.round(physDamp * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Physics damping"
                    min={0.05}
                    max={0.99}
                    step={0.01}
                    value={physDamp}
                    onChange={(e) => pushPhysicsSource(physMode, physFreq, Number(e.target.value), physImpulse)}
                  />
                </label>
              </>
            ) : selectedSrcId === 9 ? (
              <>
                {GESTURE_MODES.map((gm) => (
                  <button
                    key={gm.id}
                    type="button"
                    className={`wb-mod-chip ${gestMode === gm.id ? 'active' : ''}`}
                    onClick={() => pushGestureSource(gm.id, gestBeats, gestSmoothMs)}
                  >
                    {gm.label}
                  </button>
                ))}
                <label className="wb-zone-ctrl">
                  <span>PAD {Math.round(gestureValue * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Gesture pad value"
                    min={0}
                    max={1}
                    step={0.01}
                    value={gestureValue}
                    onPointerDown={(e) => handleFeedGesture(Number(e.currentTarget.value))}
                    onChange={(e) => handleFeedGesture(Number(e.target.value))}
                  />
                </label>
                <label className="wb-zone-ctrl">
                  <span>SMTH {gestSmoothMs}ms</span>
                  <input
                    type="range"
                    aria-label="Gesture smoothing ms"
                    min={1}
                    max={200}
                    step={1}
                    value={gestSmoothMs}
                    onChange={(e) => pushGestureSource(gestMode, gestBeats, Number(e.target.value))}
                  />
                </label>
              </>
            ) : null}

            <select
              className="wb-mini-select"
              aria-label="Modulation target device"
              value={activeDevice?.id ?? ''}
              disabled={trackDevices.length === 0}
              onChange={(e) => {
                setSelectedDeviceId(e.target.value);
                setSelectedParam('');
              }}
            >
              {trackDevices.length === 0 ? (
                <option value="">Add device first</option>
              ) : (
                trackDevices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))
              )}
            </select>

            <select
              className="wb-mini-select"
              aria-label="Modulation target parameter"
              value={effectiveParam}
              disabled={paramOptions.length === 0}
              onChange={(e) => setSelectedParam(e.target.value)}
            >
              {paramOptions.length === 0 ? (
                <option value="">No params</option>
              ) : (
                paramOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))
              )}
            </select>

            <label className="wb-zone-ctrl">
              <span>AMT {Math.round(routeDepth * 100)}%</span>
              <input
                type="range"
                aria-label="Modulation depth"
                min={-1}
                max={1}
                step={0.05}
                value={routeDepth}
                onChange={(e) => setRouteDepth(Number(e.target.value))}
              />
            </label>

            <Tooltip title={`Route Curve: ${activeCurveMeta.label}`} description={`${activeCurveMeta.desc} · Click to cycle LIN / EXP / S / STP`}>
              <button
                type="button"
                className={`wb-mod-chip ${routeCurve !== 0 ? 'active' : ''}`}
                aria-label={`Modulation curve ${activeCurveMeta.label}`}
                onClick={() => setRouteCurve((c) => ((c + 1) % 4) as ModRouteCurveId)}
              >
                {activeCurveMeta.label}
              </button>
            </Tooltip>

            <button
              type="button"
              className={`wb-mod-chip ${bipolar ? 'active' : ''}`}
              aria-pressed={bipolar}
              onClick={() => setBipolar((v) => !v)}
            >
              {bipolar ? '±BI' : '+UNI'}
            </button>

            <button
              type="button"
              className="wb-mod-chip active"
              disabled={!activeDevice || !effectiveParam}
              onClick={handleAddRoute}
            >
              <Plus size={10} aria-hidden="true" />
              <span>ROUTE</span>
            </button>
          </div>

          {trackRoutes.length > 0 && (
            <div className="wb-mod-row">
              {trackRoutes.slice(-4).map((r, rIdx) => {
                const srcLbl = MOD_SOURCES.find((s) => s.id === r.srcId)?.label ?? `S${r.srcId}`;
                const targetDev = (track.devices ?? []).find((d) => d.id === r.targetDeviceId);
                const devLbl = r.deviceName ?? targetDev?.name ?? r.targetDeviceId;
                const manifest =
                  targetDev?.kind === 'wclap'
                    ? (wclapHost.getInstance(targetDev.id)?.manifest ??
                      (targetDev.pluginId ? wclapHost.getManifest(targetDev.pluginId) : undefined))
                    : undefined;
                const paramStr = String(r.targetParam);
                const paramLbl =
                  manifest?.params.find((p) => String(p.id) === paramStr || p.key === paramStr)?.name ??
                  paramStr;
                const curveIdx = Number.isFinite(r.curve)
                  ? Math.max(0, Math.min(3, Math.round(r.curve!)))
                  : 0;
                const curveLbl = MOD_ROUTE_CURVES[curveIdx]?.label ?? 'LIN';
                const globalIdx = routes.indexOf(r);
                return (
                  <span
                    key={r.id ?? `${r.srcId}-${r.targetDeviceId}-${r.targetParam}-${rIdx}`}
                    className="wb-mod-chip active"
                  >
                    <ModExcursionArc
                      srcId={r.srcId}
                      depth={r.depth}
                      bipolar={r.bipolar !== false}
                      curve={curveIdx}
                      trackId={track.id}
                      macrosRef={macrosRef}
                      sourcesRef={sourcesRef}
                      gestureRef={gestureRef}
                      size={14}
                    />
                    <span>
                      {srcLbl} → {devLbl}.{paramLbl} ({Math.round(r.depth * 100)}%)
                    </span>
                    <button
                      type="button"
                      className="wb-preset-pill active"
                      aria-label={`Cycle curve for ${srcLbl} to ${paramLbl}`}
                      onClick={() => handleCycleExistingRouteCurve(r.id, globalIdx)}
                    >
                      {curveLbl}
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
};
