import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Trash2, Waves } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { fetchPluginShelf, wclapHost } from '@/lib/daw/wclap';
import type { DAWTrack, GlobalModRoute, GlobalModSource } from '@/lib/daw/types';
import { Tooltip } from '@/components/ui/tooltip';

type ModSourceKind = GlobalModSource['kind'];

const MOD_SOURCES: ReadonlyArray<{ id: number; label: string; kind: ModSourceKind }> = [
  { id: 0, label: 'M1', kind: 'macro' },
  { id: 1, label: 'M2', kind: 'macro' },
  { id: 2, label: 'M3', kind: 'macro' },
  { id: 3, label: 'M4', kind: 'macro' },
  { id: 4, label: 'LFO 1', kind: 'lfo' },
  { id: 5, label: 'ENV 1', kind: 'env' },
  { id: 6, label: 'S&H', kind: 'snh' },
];

const LFO_SHAPES: ReadonlyArray<{ id: number; label: string }> = [
  { id: 0, label: 'Sine' },
  { id: 1, label: 'Tri' },
  { id: 2, label: 'Saw' },
  { id: 3, label: 'Sq' },
];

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
  const clearGlobalModRoutes = useDawStore((s) => s.clearGlobalModRoutes);

  const lfoSource = useMemo(() => modSources.find((s) => s.id === 4), [modSources]);
  const envSource = useMemo(() => modSources.find((s) => s.id === 5), [modSources]);
  const snhSource = useMemo(() => modSources.find((s) => s.id === 6), [modSources]);
  const lfoRateHz = lfoSource?.p0 ?? 1.2;
  const lfoShape = Math.round(lfoSource?.p1 ?? 0);
  const envAttackMs = Math.round(envSource?.p1 ?? 12);
  const envReleaseMs = Math.round(envSource?.p2 ?? 140);
  const snhRateHz = snhSource?.p0 ?? 2.0;

  const [selectedSrcId, setSelectedSrcId] = useState<number>(4);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [selectedParam, setSelectedParam] = useState<string>('');
  const [routeDepth, setRouteDepth] = useState<number>(0.35);
  const [bipolar, setBipolar] = useState<boolean>(true);
  const [manifestTick, setManifestTick] = useState<number>(0);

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
    if (activeDevice.kind === 'wclap') {
      const manifest =
        wclapHost.getInstance(activeDevice.id)?.manifest ??
        (activeDevice.pluginId ? wclapHost.getManifest(activeDevice.pluginId) : undefined);
      for (const spec of manifest?.params ?? []) {
        if (spec.readonly) continue;
        const key = String(spec.id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, label: spec.name || spec.key || key });
      }
    }
    for (const [k, v] of Object.entries(activeDevice.params ?? {})) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ key: k, label: k });
    }
    return out.slice(0, 32);
  }, [activeDevice, manifestTick]);

  const effectiveParam = useMemo(() => {
    if (selectedParam && paramOptions.some((opt) => opt.key === selectedParam)) return selectedParam;
    return paramOptions[0]?.key ?? '';
  }, [selectedParam, paramOptions]);

  const pushLfoSource = useCallback(
    (rate: number, shape: number) => {
      setModSource({
        id: 4,
        kind: 'lfo',
        p0: rate,
        p1: shape,
        p2: 0,
        p3: 0,
      });
    },
    [setModSource],
  );

  const pushEnvSource = useCallback(
    (attMs: number, relMs: number) => {
      setModSource({
        id: 5,
        kind: 'env',
        p0: 0,
        p1: attMs,
        p2: relMs,
        p3: 1,
      });
    },
    [setModSource],
  );

  const pushSnhSource = useCallback(
    (rate: number) => {
      setModSource({
        id: 6,
        kind: 'snh',
        p0: rate,
        p1: 0,
        p2: 0,
        p3: 0,
      });
    },
    [setModSource],
  );

  const handleMacroChange = useCallback(
    (idx: number, val: number) => {
      setModMacro(idx, val);
    },
    [setModMacro],
  );

  const handleAddRoute = useCallback(() => {
    if (!activeDevice || !effectiveParam) return;
    if (selectedSrcId === 4) {
      pushLfoSource(lfoRateHz, lfoShape);
    } else if (selectedSrcId === 5) {
      pushEnvSource(envAttackMs, envReleaseMs);
    } else if (selectedSrcId === 6) {
      pushSnhSource(snhRateHz);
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
    macros,
    track.id,
    routeDepth,
    bipolar,
    routes.length,
    pushLfoSource,
    pushEnvSource,
    pushSnhSource,
    setModMacro,
    addGlobalModRoute,
  ]);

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
            {MOD_SOURCES.slice(0, compact ? 5 : MOD_SOURCES.length).map((src) => (
              <button
                key={src.id}
                type="button"
                className={`wb-mod-chip ${selectedSrcId === src.id ? 'active' : ''}`}
                aria-pressed={selectedSrcId === src.id}
                onClick={() => setSelectedSrcId(src.id)}
              >
                {src.label}
              </button>
            ))}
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
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      pushLfoSource(next, lfoShape);
                    }}
                  />
                </label>
                {LFO_SHAPES.map((sh) => (
                  <button
                    key={sh.id}
                    type="button"
                    className={`wb-mod-chip ${lfoShape === sh.id ? 'active' : ''}`}
                    onClick={() => {
                      pushLfoSource(lfoRateHz, sh.id);
                    }}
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
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    pushSnhSource(next);
                  }}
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
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      pushEnvSource(next, envReleaseMs);
                    }}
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
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      pushEnvSource(envAttackMs, next);
                    }}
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
                return (
                  <span key={r.id ?? `${r.srcId}-${r.targetDeviceId}-${r.targetParam}-${rIdx}`} className="wb-mod-chip active">
                    {srcLbl} → {devLbl}.{paramLbl} ({Math.round(r.depth * 100)}%)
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
