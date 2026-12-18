import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, Power, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { applyScopedTrackParam } from '@/lib/daw/store/scope';
import {
  getActiveSectionSelection,
  readScopedTrackBus,
  readScopedTrackMixer,
} from '@/lib/daw/window';
import { dawEngine } from '@/lib/daw/engine';
import { automationValueToNorm, dspHost, volumeToAutomationNorm } from '@/lib/daw/host';
import {
  VOLUME_BOUNDS,
  type AuxReturnId,
  type DAWTrack,
  type Device,
  type SendSlot,
} from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { readPluginPalette } from '@/components/daw/theme';
import { useGuideOwner } from '@/components/guide/owners';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { CompactMaster } from './master';

export interface MixerProps {
  onOpenTrackFx?: (trackId: string) => void;
  onSelectTrack?: (trackId: string) => void;
  mobile?: boolean;
}

const HPF_STEPS = [0, 32, 65, 95, 110, 160] as const;

const OUT_BUS_OPTIONS = [
  { id: 'master', label: 'MST' },
  { id: 'group1', label: 'GRP 1' },
  { id: 'group2', label: 'GRP 2' },
  { id: 'group3', label: 'GRP 3' },
  { id: 'group4', label: 'GRP 4' },
] as const;

const GROUP_BUS_IDS = ['group1', 'group2', 'group3', 'group4'] as const;
const AUX_SENDS_PER_BANK = 4;
const VCA_INDICES = [0, 1, 2, 3] as const;
const SEND_TAPS: ReadonlyArray<{ id: NonNullable<SendSlot['tap']>; label: string }> = [
  { id: 'pre-fx', label: 'PRE-FX' },
  { id: 'pre-fader', label: 'PRE' },
  { id: 'post-fader', label: 'POST' },
];

/**
 * Console fader taper:
 * 0.00 -> -∞ dB (0)
 * 0.30 -> -24 dB
 * 0.50 -> -12 dB
 * 0.75 ->  0 dB (unity)
 * 1.00 -> +6 dB
 */
export function faderNormToVolume(norm: number): number {
  const n = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0.75));
  if (n <= 0.002) return 0;
  let db: number;
  if (n < 0.3) {
    db = -24 - 48 * (1 - n / 0.3);
  } else if (n < 0.5) {
    db = -24 + ((n - 0.3) / 0.2) * 12;
  } else if (n < 0.75) {
    db = -12 + ((n - 0.5) / 0.25) * 12;
  } else {
    db = ((n - 0.75) / 0.25) * 6;
  }
  return Number(Math.pow(10, db / 20).toFixed(4));
}

export function volumeToFaderNorm(vol: number): number {
  if (!(vol > 1e-4)) return 0;
  const db = 20 * Math.log10(vol);
  if (db >= 0) {
    return Math.max(0.75, Math.min(1, 0.75 + (db / 6) * 0.25));
  }
  if (db >= -12) {
    return 0.5 + ((db + 12) / 12) * 0.25;
  }
  if (db >= -24) {
    return 0.3 + ((db + 24) / 12) * 0.2;
  }
  return Math.max(0, 0.3 * (1 - (-24 - db) / 48));
}

function formatPan(val: number): string {
  if (Math.abs(val) < 0.03) return 'C';
  return val < 0 ? `L${Math.round(Math.abs(val) * 100)}` : `R${Math.round(val * 100)}`;
}

function formatVolDb(vol: number): string {
  if (!(vol > 0.0005)) return '-∞';
  const db = 20 * Math.log10(vol);
  if (Math.abs(db) < 0.05) return '0.0';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
}

function countActiveFx(track: DAWTrack): number {
  return (track.devices ?? []).filter((d) => d.enabled && !d.bypassed).length;
}

function readAuxParamSpec(dev: Device): { key: string; label: string; min: number; max: number; step: number; unit: string; value: number } {
  const p = dev.params ?? {};
  const num = (k: string, fb: number) => {
    const v = p[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : fb;
  };
  if (dev.kind === 'reverb') {
    return { key: 'decay', label: 'DECAY', min: 0.3, max: 8, step: 0.1, unit: 's', value: num('decay', 2.1) };
  }
  if (dev.kind === 'delay') {
    return { key: 'feedback', label: 'FDBK', min: 0, max: 0.9, step: 0.02, unit: '%', value: num('feedback', 0.35) };
  }
  return { key: 'mix', label: 'MIX', min: 0, max: 1, step: 0.02, unit: '%', value: num('mix', num('wet', 0.5)) };
}

const ChannelMeterCanvas: React.FC<{ trackId: string; stereo?: boolean; segments?: number }> = ({
  trackId,
  stereo = true,
  segments = 20,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cachedDpr =
      typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    let cachedW = Math.max(8, canvas.clientWidth || (stereo ? 16 : 9));
    let cachedH = Math.max(36, canvas.clientHeight || 110);

    const syncBackingStore = () => {
      const targetW = Math.round(cachedW * cachedDpr);
      const targetH = Math.round(cachedH * cachedDpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const updateMetrics = (entry?: ResizeObserverEntry) => {
      cachedDpr =
        typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const nextW = entry ? entry.contentRect.width : canvas.clientWidth;
      const nextH = entry ? entry.contentRect.height : canvas.clientHeight;
      cachedW = Math.max(8, nextW || (stereo ? 16 : 9));
      cachedH = Math.max(36, nextH || 110);
      syncBackingStore();
    };

    syncBackingStore();

    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = cachedDpr;
      const w = cachedW;
      const h = cachedH;

      const frame = dspHost.getTelemetry();
      const tm = frame.trackMeters[trackId];
      const leftLin = trackId === 'master' ? frame.leftPeak : (tm?.left ?? 0);
      const rightLin = trackId === 'master' ? frame.rightPeak : (tm?.right ?? leftLin);

      const toNorm = (lin: number) => {
        const db = 20 * Math.log10(Math.max(1e-5, lin));
        return Math.max(0, Math.min(1, (db + 60) / 60));
      };

      const pal = readPluginPalette();
      const bgCol = pal.surface0;
      const offCol = pal.surface2;
      const dangerCol = pal.danger;
      const amberCol = pal.amber;
      const primaryCol = pal.primary;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = bgCol;
      ctx.fillRect(0, 0, w, h);

      const cols = stereo ? 2 : 1;
      const pad = 1.5;
      const gap = 2;
      const colW = Math.max(3, (w - pad * 2 - gap * (cols - 1)) / cols);
      const segGap = 1.5;
      const segH = Math.max(2, (h - pad * 2 - segGap * (segments - 1)) / segments);
      const vals = stereo ? [toNorm(leftLin), toNorm(rightLin)] : [toNorm(Math.max(leftLin, rightLin))];

      for (let c = 0; c < cols; c++) {
        const bx = pad + c * (colW + gap);
        const lit = Math.round(vals[c] * segments);
        for (let s = 0; s < segments; s++) {
          const y = h - pad - (s + 1) * segH - s * segGap;
          const ratio = s / segments;
          ctx.fillStyle =
            s >= lit
              ? offCol
              : ratio > 0.88
                ? dangerCol
                : ratio > 0.72
                  ? amberCol
                  : primaryCol;
          ctx.fillRect(bx, y, colW, segH);
        }
      }
      ctx.restore();
    };

    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        updateMetrics(entries[0]);
        draw();
      });
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [trackId, stereo, segments]);

  return (
    <canvas
      ref={canvasRef}
      className={`wb-ch-meter-canvas ${stereo ? 'is-stereo' : 'is-mono'}`}
      aria-label={`${trackId} level meter`}
    />
  );
};

interface AuxReturnMiniStripProps {
  auxId: AuxReturnId;
  compact?: boolean;
  inspecting: boolean;
  onToggleInspect: () => void;
}

const AuxReturnMiniStrip: React.FC<AuxReturnMiniStripProps> = ({
  auxId,
  compact = false,
  inspecting,
  onToggleInspect,
}) => {
  const aux = useDawStore((s) => s.auxReturns[auxId]);
  const updateAuxReturn = useDawStore((s) => s.updateAuxReturn);
  const addAuxReturnDevice = useDawStore((s) => s.addAuxReturnDevice);
  const updateAuxReturnDevice = useDawStore((s) => s.updateAuxReturnDevice);
  const removeAuxReturnDevice = useDawStore((s) => s.removeAuxReturnDevice);

  const label = auxId === 'a' ? 'AUX A' : 'AUX B';
  const color = auxId === 'a' ? 'var(--accent)' : 'var(--violet)';
  const gainPct = Math.max(0, Math.min(100, ((aux.gainDb + 48) / 60) * 100));
  const activeCount = aux.devices.filter((d) => d.enabled && !d.bypassed).length;

  const syncAux = () => {
    dspHost.syncAuxReturns(useDawStore.getState().auxReturns);
  };

  return (
    <div
      className={`wb-aux-mini ${compact ? 'is-compact' : ''} ${inspecting ? 'is-inspecting' : ''}`}
      style={{ '--ch-color': color } as React.CSSProperties}
    >
      <span className="wb-aux-badge">{label}</span>

      <Tooltip title={`${label} Return Level`} description="Adjust return bus gain · Double-click for 0.0 dB">
        <div className="wb-color-slider is-slim wb-aux-slider" style={{ '--band-color': color } as React.CSSProperties}>
          <div className="wb-color-slider-fill" style={{ width: `${gainPct}%` }} />
          <input
            type="range"
            aria-label={`${label} return gain`}
            min={-48}
            max={12}
            step={0.5}
            value={aux.gainDb}
            onChange={(e) => {
              updateAuxReturn(auxId, { gainDb: parseFloat(e.target.value) });
              syncAux();
            }}
            onDoubleClick={() => {
              updateAuxReturn(auxId, { gainDb: 0 });
              syncAux();
            }}
          />
        </div>
      </Tooltip>

      <span className="wb-aux-db">
        {aux.gainDb <= -47.5 ? '-∞' : `${aux.gainDb > 0 ? '+' : ''}${aux.gainDb.toFixed(0)}dB`}
      </span>

      <Tooltip title={aux.mute ? `Unmute ${label}` : `Mute ${label}`}>
        <button
          type="button"
          className={`wb-msr-btn wb-aux-ms ${aux.mute ? 'm-on' : ''}`}
          aria-pressed={aux.mute}
          aria-label={`Mute ${label}`}
          onClick={() => {
            updateAuxReturn(auxId, { mute: !aux.mute });
            syncAux();
          }}
        >
          M
        </button>
      </Tooltip>

      <Tooltip title={aux.solo ? `Unsolo ${label}` : `Solo ${label}`}>
        <button
          type="button"
          className={`wb-msr-btn wb-aux-ms ${aux.solo ? 's-on' : ''}`}
          aria-pressed={aux.solo}
          aria-label={`Solo ${label}`}
          onClick={() => {
            updateAuxReturn(auxId, { solo: !aux.solo });
            syncAux();
          }}
        >
          S
        </button>
      </Tooltip>

      <Tooltip
        title={aux.devices.length > 0 ? `Inspect ${label} FX` : `Add ${auxId === 'a' ? 'Reverb' : 'Delay'} to ${label}`}
        description={
          aux.devices.length > 0
            ? `Inspect, edit, bypass, or delete ${aux.devices.length} FX on ${label}`
            : `Insert a ${auxId === 'a' ? 'Hall Reverb' : 'Tempo Delay'} on ${label} return`
        }
      >
        <button
          type="button"
          className={`wb-btn-xs ${inspecting || aux.devices.length > 0 ? 'is-cyan' : ''}`}
          aria-expanded={inspecting}
          onClick={() => {
            if (aux.devices.length === 0) {
              addAuxReturnDevice(auxId, auxId === 'a' ? 'reverb' : 'delay');
              syncAux();
            }
            onToggleInspect();
          }}
        >
          {aux.devices.length > 0 ? (
            <>
              <SlidersHorizontal size={9} />
              <span>{activeCount}/{aux.devices.length}FX</span>
            </>
          ) : (
            <>
              <Plus size={9} />
              <span>{auxId === 'a' ? 'REV' : 'DLY'}</span>
            </>
          )}
        </button>
      </Tooltip>

      {inspecting && (
        <div className="wb-aux-inspector" onClick={(e) => e.stopPropagation()}>
          <div className="wb-aux-slot-row">
            <span className="wb-aux-slot-name">PAN {formatPan(aux.pan ?? 0)}</span>
            <div
              className="wb-color-slider is-slim wb-aux-slider"
              style={{ '--band-color': color } as React.CSSProperties}
            >
              <div
                className="wb-color-slider-fill"
                style={{ width: `${Math.max(0, Math.min(100, (((aux.pan ?? 0) + 1) / 2) * 100))}%` }}
              />
              <input
                type="range"
                aria-label={`${label} return pan`}
                min={-1}
                max={1}
                step={0.02}
                value={aux.pan ?? 0}
                onChange={(e) => {
                  updateAuxReturn(auxId, { pan: parseFloat(e.target.value) });
                  syncAux();
                }}
                onDoubleClick={() => {
                  updateAuxReturn(auxId, { pan: 0 });
                  syncAux();
                }}
              />
            </div>
            <div className="wb-aux-slot-actions">
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => {
                  addAuxReturnDevice(auxId, 'reverb');
                  syncAux();
                }}
              >
                +REV
              </button>
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => {
                  addAuxReturnDevice(auxId, 'delay');
                  syncAux();
                }}
              >
                +DLY
              </button>
            </div>
          </div>

          {aux.devices.map((dev) => {
            const isOn = dev.enabled && !dev.bypassed;
            const spec = readAuxParamSpec(dev);
            const displayVal =
              spec.unit === '%' ? `${Math.round(spec.value * 100)}%` : `${spec.value.toFixed(1)}${spec.unit}`;
            return (
              <div key={dev.id} className="wb-aux-slot-row">
                <button
                  type="button"
                  className={`wb-msr-btn ${isOn ? 's-on' : ''}`}
                  aria-label={`${isOn ? 'Bypass' : 'Enable'} ${dev.name}`}
                  aria-pressed={isOn}
                  onClick={() => {
                    updateAuxReturnDevice(auxId, dev.id, { enabled: true, bypassed: isOn });
                    syncAux();
                  }}
                >
                  <Power size={9} />
                </button>
                <span className="wb-aux-slot-name">{dev.name}</span>
                <label className="wb-route-knob">
                  <span>{spec.label}</span>
                  <input
                    type="range"
                    aria-label={`${dev.name} ${spec.label}`}
                    min={spec.min}
                    max={spec.max}
                    step={spec.step}
                    value={spec.value}
                    onChange={(e) => {
                      updateAuxReturnDevice(auxId, dev.id, {
                        enabled: true,
                        bypassed: false,
                        params: { [spec.key]: parseFloat(e.target.value) },
                      });
                      syncAux();
                    }}
                  />
                  <span>{displayVal}</span>
                </label>
                <div className="wb-aux-slot-actions">
                  <button
                    type="button"
                    className="wb-msr-btn"
                    aria-label={`Remove ${dev.name}`}
                    onClick={() => {
                      removeAuxReturnDevice(auxId, dev.id);
                      syncAux();
                    }}
                  >
                    <Trash2 size={9} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface GroupBusColumnProps {
  tracks: readonly DAWTrack[];
  inspectAuxId: AuxReturnId | null;
  onToggleInspectAux: (auxId: AuxReturnId) => void;
  onOpenFx: (trackId: string) => void;
}

const GroupBusColumn: React.FC<GroupBusColumnProps> = ({
  tracks,
  inspectAuxId,
  onToggleInspectAux,
  onOpenFx,
}) => {
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const ensureGroupBusTrack = useDawStore((s) => s.ensureGroupBusTrack);
  const vcaState = useDawStore((s) => s.vcaGroups);
  const setVcaGain = useDawStore((s) => s.setVcaGain);
  const setVcaMute = useDawStore((s) => s.setVcaMute);
  const setVcaSolo = useDawStore((s) => s.setVcaSolo);

  const handleVcaGain = (idx: number, gain: number) => {
    setVcaGain(idx, gain);
  };

  const handleVcaMute = (idx: number) => {
    const cur = vcaState.find((v) => v.index === idx) ?? vcaState[idx];
    setVcaMute(idx, !cur?.muted);
  };

  const handleVcaSolo = (idx: number) => {
    const cur = vcaState.find((v) => v.index === idx) ?? vcaState[idx];
    setVcaSolo(idx, !cur?.solo);
  };

  const groups = useMemo(() => {
    return GROUP_BUS_IDS.map((gid, idx) => {
      const busTrack = tracks.find((t) => t.id === gid);
      const members = tracks.filter(
        (t) => t.id !== 'master' && t.id !== gid && t.mounted !== false && (t.bus?.outBus ?? 'master') === gid,
      );
      const busVol = busTrack ? (busTrack.mixer?.volume ?? busTrack.volume ?? 1) : 1;
      const busMuted = busTrack ? Boolean(busTrack.mixer?.muted ?? busTrack.muted) : false;
      const busSolo = busTrack ? Boolean(busTrack.mixer?.solo ?? busTrack.solo) : false;
      const fxCount = busTrack ? countActiveFx(busTrack) : 0;
      return {
        id: gid,
        label: `GRP ${idx + 1}`,
        busTrack,
        members,
        busVol,
        busMuted,
        busSolo,
        fxCount,
        volDb: formatVolDb(busVol),
        faderNorm: volumeToFaderNorm(busVol),
      };
    }).filter((g, idx) => Boolean(g.busTrack) || g.members.length > 0 || idx === 0);
  }, [tracks]);

  return (
    <div className="wb-bus-aux-col" aria-label="Group Buses and Aux Returns">
      {!inspectAuxId &&
        groups.map((grp) => {
          const isActive = Boolean(grp.busTrack) || grp.members.length > 0;
          const faderPct = Math.max(0, Math.min(100, grp.faderNorm * 100));
          return (
            <div key={grp.id} className={`wb-group-strip ${isActive ? 'has-members' : ''}`}>
              <div className="wb-group-strip-head">
                <span className="wb-aux-badge">{grp.label}</span>
                <span className="wb-aux-db">{isActive ? `${grp.volDb}dB` : 'EMPTY'}</span>
              </div>
              <div className="wb-group-strip-sub">
                {isActive ? (
                  <>
                    <div
                      className="wb-color-slider is-slim wb-vca-slider"
                      style={{ '--band-color': grp.busMuted ? 'var(--ink-muted)' : 'var(--amber)' } as React.CSSProperties}
                    >
                      <div className="wb-color-slider-fill" style={{ width: `${faderPct}%` }} />
                      <input
                        type="range"
                        aria-label={`${grp.label} fader`}
                        min={0}
                        max={1}
                        step={0.005}
                        value={grp.faderNorm}
                        onChange={(e) => {
                          const target = grp.busTrack ?? ensureGroupBusTrack(grp.id);
                          updateTrackMixer(target.id, { volume: faderNormToVolume(parseFloat(e.target.value)) });
                        }}
                        onDoubleClick={() => {
                          const target = grp.busTrack ?? ensureGroupBusTrack(grp.id);
                          updateTrackMixer(target.id, { volume: VOLUME_BOUNDS.default });
                        }}
                      />
                    </div>
                    <div className="wb-aux-slot-actions">
                      <button
                        type="button"
                        className={`wb-btn-xs ${grp.fxCount > 0 ? 'is-green' : ''}`}
                        aria-label={`Open ${grp.label} FX chain`}
                        onClick={() => {
                          const target = grp.busTrack ?? ensureGroupBusTrack(grp.id);
                          onOpenFx(target.id);
                        }}
                      >
                        {grp.fxCount > 0 ? `${grp.fxCount} FX` : '+ FX'}
                      </button>
                      <button
                        type="button"
                        className={`wb-msr-btn ${grp.busMuted ? 'm-on' : ''}`}
                        aria-label={`Mute ${grp.label}`}
                        aria-pressed={grp.busMuted}
                        onClick={() => {
                          const target = grp.busTrack ?? ensureGroupBusTrack(grp.id);
                          updateTrackMixer(target.id, { muted: !grp.busMuted });
                        }}
                      >
                        M
                      </button>
                      <button
                        type="button"
                        className={`wb-msr-btn ${grp.busSolo ? 's-on' : ''}`}
                        aria-label={`Solo ${grp.label}`}
                        aria-pressed={grp.busSolo}
                        onClick={() => {
                          const target = grp.busTrack ?? ensureGroupBusTrack(grp.id);
                          updateTrackMixer(target.id, { solo: !grp.busSolo });
                        }}
                      >
                        S
                      </button>
                    </div>
                  </>
                ) : (
                  <span>Route tracks via OUT</span>
                )}
              </div>
            </div>
          );
        })}

      {(!inspectAuxId || inspectAuxId === 'a') && (
        <AuxReturnMiniStrip
          auxId="a"
          inspecting={inspectAuxId === 'a'}
          onToggleInspect={() => onToggleInspectAux('a')}
        />
      )}
      {(!inspectAuxId || inspectAuxId === 'b') && (
        <AuxReturnMiniStrip
          auxId="b"
          inspecting={inspectAuxId === 'b'}
          onToggleInspect={() => onToggleInspectAux('b')}
        />
      )}

      {!inspectAuxId && (
        <div className="wb-group-strip wb-vca-strip" aria-label="VCA Masters 1 to 4">
          <div className="wb-group-strip-head wb-vca-head">
            <span className="wb-aux-badge">VCA 1–4</span>
            <span className="wb-aux-db">MASTERS</span>
          </div>
          <div className="wb-vca-grid">
            {VCA_INDICES.map((vIdx) => {
              const vca =
                vcaState.find((v) => v.index === vIdx) ??
                vcaState[vIdx] ?? {
                  index: vIdx,
                  name: `VCA ${vIdx + 1}`,
                  gain: 1,
                  muted: false,
                  solo: false,
                };
              const vcaName = vca.name?.trim() || `VCA ${vIdx + 1}`;
              const membersCount = tracks.filter((t) => t.bus?.vcaIndex === vIdx).length;
              const pct = Math.max(0, Math.min(100, (vca.gain / 2) * 100));
              return (
                <div key={vIdx} className="wb-vca-item">
                  <span
                    className="wb-vca-label"
                    title={`${vcaName}${membersCount > 0 ? ` (${membersCount})` : ''}`}
                  >
                    {vcaName}
                    {membersCount > 0 ? ` (${membersCount})` : ''}
                  </span>
                  <div
                    className="wb-color-slider is-slim wb-vca-slider"
                    style={{ '--band-color': vca.muted ? 'var(--ink-muted)' : 'var(--mint)' } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                    <input
                      type="range"
                      aria-label={`${vcaName} gain`}
                      min={0}
                      max={2}
                      step={0.02}
                      value={vca.gain}
                      onChange={(e) => handleVcaGain(vIdx, parseFloat(e.target.value))}
                      onDoubleClick={() => handleVcaGain(vIdx, 1)}
                    />
                  </div>
                  <div className="wb-aux-slot-actions">
                    <button
                      type="button"
                      className={`wb-msr-btn wb-vca-mute ${vca.muted ? 'm-on' : ''}`}
                      aria-label={`Mute ${vcaName}`}
                      aria-pressed={Boolean(vca.muted)}
                      onClick={() => handleVcaMute(vIdx)}
                    >
                      M
                    </button>
                    <button
                      type="button"
                      className={`wb-msr-btn wb-vca-mute ${vca.solo ? 's-on' : ''}`}
                      aria-label={`Solo ${vcaName}`}
                      aria-pressed={Boolean(vca.solo)}
                      onClick={() => handleVcaSolo(vIdx)}
                    >
                      S
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

interface RoutingMatrixPaneProps {
  channels: readonly DAWTrack[];
  allTracks: readonly DAWTrack[];
  selectedTrack?: DAWTrack;
  inspectAuxId: AuxReturnId | null;
  onToggleInspectAux: (auxId: AuxReturnId) => void;
  onSelectChannel: (trackId: string) => void;
  onOpenFx: (trackId: string) => void;
}

const RoutingMatrixPane: React.FC<RoutingMatrixPaneProps> = ({
  channels,
  allTracks,
  selectedTrack,
  inspectAuxId,
  onToggleInspectAux,
  onSelectChannel,
  onOpenFx,
}) => {
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const ensureDynamicAuxTrack = useDawStore((s) => s.ensureDynamicAuxTrack);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const vcaGroups = useDawStore((s) => s.vcaGroups);
  const targetTrack =
    selectedTrack && selectedTrack.id !== 'master' ? selectedTrack : channels[0];
  const targetBus = useMemo(
    () => readScopedTrackBus(targetTrack, automationLanes, selection, duration),
    [targetTrack, automationLanes, selection, duration],
  );
  const targetAutoMode = targetTrack?.autoMode ?? 'read';
  const busTouchRef = useRef<{ param: 'sendA' | 'sendB' | 'trimDb' | 'width'; baselineNorm: number; baselineRaw: number } | null>(null);

  const recordBusAuto = (param: 'sendA' | 'sendB' | 'trimDb' | 'width', rawVal: number) => {
    if (!targetTrack || targetAutoMode === 'read') return;
    const tSec = Number((dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3));
    const norm = automationValueToNorm(param, rawVal);
    setAutomationPoint(targetTrack.id, param, {
      time: tSec,
      value: Number(Math.max(0, Math.min(1, norm)).toFixed(3)),
    });
  };

  const startBusTouch = (param: 'sendA' | 'sendB' | 'trimDb' | 'width', rawVal: number) => {
    if (!targetTrack || targetAutoMode === 'read') return;
    busTouchRef.current = { param, baselineNorm: automationValueToNorm(param, rawVal), baselineRaw: rawVal };
    recordBusAuto(param, rawVal);
  };

  const endBusTouch = () => {
    const touch = busTouchRef.current;
    busTouchRef.current = null;
    if (!touch || !targetTrack || targetAutoMode !== 'touch') return;
    const tSec = Number(((dspHost.getPlayhead() || useDawStore.getState().playhead || 0) + 0.08).toFixed(3));
    setAutomationPoint(targetTrack.id, touch.param, {
      time: tSec,
      value: Number(touch.baselineNorm.toFixed(3)),
    });
    updateTrackBus(targetTrack.id, { [touch.param]: touch.baselineRaw });
  };
  const targetColor = targetTrack ? targetTrack.color || getStemColor(targetTrack.name) : 'var(--accent)';
  const targetFxCount = targetTrack ? countActiveFx(targetTrack) : 0;
  const scCandidates = useMemo(
    () =>
      targetTrack
        ? allTracks.filter((t) => t.id !== targetTrack.id && t.id !== 'master')
        : [],
    [allTracks, targetTrack],
  );

  const [auxBankPage, setAuxBankPage] = useState(0);
  const sendAPct = Math.max(0, Math.min(100, targetBus.sendA * 100));
  const sendBPct = Math.max(0, Math.min(100, targetBus.sendB * 100));
  const trimPct = Math.max(0, Math.min(100, ((targetBus.trimDb + 18) / 36) * 100));
  const widthPct = Math.max(0, Math.min(100, (targetBus.width / 2) * 100));
  const extraSends: SendSlot[] = targetBus.sends ?? [];
  const dynamicSends = useMemo(
    () => extraSends.filter((s) => s.auxIdx >= 2).sort((a, b) => a.auxIdx - b.auxIdx),
    [extraSends],
  );
  const auxBankCount = Math.max(1, Math.ceil(dynamicSends.length / AUX_SENDS_PER_BANK));
  const safeAuxBank = Math.max(0, Math.min(auxBankPage, auxBankCount - 1));
  const visibleDynamicSends = dynamicSends.slice(
    safeAuxBank * AUX_SENDS_PER_BANK,
    (safeAuxBank + 1) * AUX_SENDS_PER_BANK,
  );
  const primaryTap: NonNullable<SendSlot['tap']> = extraSends[0]?.tap ?? 'post-fader';

  const handleAssignVca = (rawVal: string) => {
    if (!targetTrack) return;
    const vcaIndex = rawVal === '' ? null : Number(rawVal);
    updateTrackBus(targetTrack.id, { vcaIndex });
    dawEngine.setTrackVca(targetTrack.id, vcaIndex);
  };

  const handleToggleSoloSafe = () => {
    if (!targetTrack) return;
    const next = !targetBus.soloSafe;
    updateTrackBus(targetTrack.id, { soloSafe: next });
    dawEngine.setTrackSoloSafe(targetTrack.id, next);
  };

  const handleCycleSendTap = () => {
    if (!targetTrack) return;
    const idx = SEND_TAPS.findIndex((t) => t.id === primaryTap);
    const nextTap = SEND_TAPS[(idx + 1) % SEND_TAPS.length].id;
    const hasAux0 = extraSends.some((s) => s.auxIdx === 0);
    const hasAux1 = extraSends.some((s) => s.auxIdx === 1);
    const syncedBase: SendSlot[] = extraSends.map((s) => ({
      ...s,
      gain: s.auxIdx === 0 ? targetBus.sendA : s.auxIdx === 1 ? targetBus.sendB : s.gain,
      tap: nextTap,
    }));
    if (!hasAux0) syncedBase.unshift({ auxIdx: 0, gain: targetBus.sendA, tap: nextTap });
    if (!hasAux1) syncedBase.splice(1, 0, { auxIdx: 1, gain: targetBus.sendB, tap: nextTap });
    updateTrackBus(targetTrack.id, { sends: syncedBase });
    for (const s of syncedBase) {
      dawEngine.setTrackSend(targetTrack.id, s);
    }
  };

  const handleUpdatePrimarySend = (auxIdx: 0 | 1, gain: number) => {
    if (!targetTrack) return;
    const key = auxIdx === 0 ? 'sendA' : 'sendB';
    if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
      applyScopedTrackParam(targetTrack.id, key, gain);
      return;
    }
    const hasEntry = extraSends.some((s) => s.auxIdx === auxIdx);
    const nextSends = hasEntry
      ? extraSends.map((s) => (s.auxIdx === auxIdx ? { ...s, gain } : s))
      : undefined;
    updateTrackBus(targetTrack.id, {
      [key]: gain,
      ...(nextSends ? { sends: nextSends } : {}),
    });
    if (nextSends) {
      const changed = nextSends.find((s) => s.auxIdx === auxIdx);
      if (changed) dawEngine.setTrackSend(targetTrack.id, changed);
    }
    recordBusAuto(key, gain);
  };

  const handleAddDynamicAux = () => {
    if (!targetTrack) return;
    const used = new Set(extraSends.map((s) => s.auxIdx));
    let nextIdx = 2;
    while (used.has(nextIdx) && nextIdx < 16) nextIdx += 1;
    if (nextIdx >= 16) return;
    const auxTrack = ensureDynamicAuxTrack(nextIdx);
    if (auxTrack.id === targetTrack.id) return;
    const slot: SendSlot = { auxIdx: nextIdx, gain: 0.25, tap: primaryTap, followPan: true };
    const updatedSends = [...extraSends, slot];
    updateTrackBus(targetTrack.id, { sends: updatedSends });
    dawEngine.setAuxBus(nextIdx, auxTrack.id);
    dawEngine.setTrackSend(targetTrack.id, slot);
    const nextDynamicCount = updatedSends.filter((s) => s.auxIdx >= 2).length;
    setAuxBankPage(Math.floor((nextDynamicCount - 1) / AUX_SENDS_PER_BANK));
  };

  const handleUpdateDynamicSend = (auxIdx: number, patch: Partial<SendSlot>) => {
    if (!targetTrack) return;
    const updatedSends = extraSends.map((s) => (s.auxIdx === auxIdx ? { ...s, ...patch } : s));
    updateTrackBus(targetTrack.id, { sends: updatedSends });
    const changed = updatedSends.find((s) => s.auxIdx === auxIdx);
    if (changed) dawEngine.setTrackSend(targetTrack.id, changed);
  };

  return (
    <div className="wb-routing-pane" aria-label="Channel Routing and Aux Matrix">
      {channels.length > 0 && targetTrack && (
        <>
          <div className="wb-routing-tabs" role="tablist" aria-label="Routing channel">
            {channels.map((ch) => {
              const isSel = ch.id === targetTrack.id;
              const chColor = ch.color || getStemColor(ch.name);
              const outBus = ch.bus?.outBus || 'master';
              const grpTag = outBus.startsWith('group') ? `G${outBus.slice(5)}` : null;
              return (
                <button
                  key={ch.id}
                  type="button"
                  role="tab"
                  aria-selected={isSel}
                  className={`wb-routing-tab ${isSel ? 'is-active' : ''}`}
                  style={{ '--ch-color': chColor } as React.CSSProperties}
                  onClick={() => onSelectChannel(ch.id)}
                >
                  <span className="wb-track-pill-dot" />
                  <span>{formatTrackBadgeCode(ch)}</span>
                  {grpTag && <span className="wb-routing-tab-bus">{grpTag}</span>}
                </button>
              );
            })}
          </div>

          <div
            className="wb-routing-card"
            style={{ '--ch-color': targetColor } as React.CSSProperties}
          >
            <div className="wb-routing-select-row">
              <Tooltip title="Output Bus" description="Route channel to Master or Group Bus 1–4">
                <select
                  className="wb-route-select"
                  aria-label={`${targetTrack.name} output bus`}
                  value={targetBus.outBus || 'master'}
                  onChange={(e) => updateTrackBus(targetTrack.id, { outBus: e.target.value })}
                >
                  {OUT_BUS_OPTIONS.filter((opt) => opt.id !== targetTrack.id).map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      OUT: {opt.label}
                    </option>
                  ))}
                </select>
              </Tooltip>

              <Tooltip title="Sidechain Key" description="Pick an external sidechain key source for dynamics">
                <select
                  className="wb-route-select"
                  aria-label={`${targetTrack.name} sidechain key`}
                  value={targetBus.sidechainSource ?? ''}
                  onChange={(e) =>
                    updateTrackBus(targetTrack.id, { sidechainSource: e.target.value || null })
                  }
                >
                  <option value="">SC: OFF</option>
                  {scCandidates.map((c) => (
                    <option key={c.id} value={c.id}>
                      SC: {formatTrackBadgeCode(c)}
                    </option>
                  ))}
                </select>
              </Tooltip>

              <Tooltip title="VCA Group" description="Assign channel to VCA Master 1–4">
                <select
                  className="wb-route-select"
                  aria-label={`${targetTrack.name} VCA group`}
                  value={targetBus.vcaIndex === null || targetBus.vcaIndex === undefined ? '' : String(targetBus.vcaIndex)}
                  onChange={(e) => handleAssignVca(e.target.value)}
                >
                  <option value="">VCA: OFF</option>
                  {VCA_INDICES.map((vIdx) => {
                    const vca = vcaGroups.find((v) => v.index === vIdx) ?? vcaGroups[vIdx];
                    return (
                      <option key={vIdx} value={String(vIdx)}>
                        {vca?.name?.trim() || `VCA ${vIdx + 1}`}
                      </option>
                    );
                  })}
                </select>
              </Tooltip>
            </div>

            <div className="wb-routing-flags">
                <Tooltip title="Solo-Safe" description="Keep channel audible when other tracks are soloed">
                  <button
                    type="button"
                    className={`wb-btn-xs ${targetBus.soloSafe ? 'is-amber' : ''}`}
                    aria-pressed={Boolean(targetBus.soloSafe)}
                    aria-label={`Solo-safe ${targetTrack.name}`}
                    onClick={handleToggleSoloSafe}
                  >
                    SAFE
                  </button>
                </Tooltip>
                <Tooltip title="Send Tap Point" description="Cycle sends between Pre-FX, Pre-Fader, and Post-Fader">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    aria-label={`${targetTrack.name} send tap`}
                    onClick={handleCycleSendTap}
                  >
                    {SEND_TAPS.find((t) => t.id === primaryTap)?.label ?? 'POST'}
                  </button>
                </Tooltip>
                <Tooltip title="Add Aux Send (up to 16)" description="Add another dynamic aux send slot on this channel">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    disabled={extraSends.filter((s) => s.auxIdx >= 2).length >= 14}
                    onClick={handleAddDynamicAux}
                  >
                    +AUX
                  </button>
                </Tooltip>
                <Tooltip title={targetBus.polarity ? 'Polarity Inverted (Ø)' : 'Invert Polarity (Ø)'}>
                  <button
                    type="button"
                    className={`wb-msr-btn ${targetBus.polarity ? 'r-on' : ''}`}
                    aria-pressed={targetBus.polarity}
                    aria-label={`Invert phase ${targetTrack.name}`}
                    onClick={() => updateTrackBus(targetTrack.id, { polarity: !targetBus.polarity })}
                  >
                    Ø
                  </button>
                </Tooltip>
                <Tooltip title={targetBus.mono ? 'Mono Sum Active' : 'Sum Channel to Mono'}>
                  <button
                    type="button"
                    className={`wb-msr-btn ${targetBus.mono ? 's-on' : ''}`}
                    aria-pressed={targetBus.mono}
                    aria-label={`Mono sum ${targetTrack.name}`}
                    onClick={() => updateTrackBus(targetTrack.id, { mono: !targetBus.mono })}
                  >
                    Σ
                  </button>
                </Tooltip>
                <Tooltip title={`Open ${targetTrack.name} FX Chain`}>
                  <button
                    type="button"
                    className={`wb-btn-xs ${targetFxCount > 0 ? 'is-green' : ''}`}
                    onClick={() => onOpenFx(targetTrack.id)}
                  >
                    {targetFxCount > 0 ? `${targetFxCount} FX` : '+ FX'}
                  </button>
                </Tooltip>
            </div>

            <div className="wb-routing-sliders-grid">
              <Tooltip
                title={`Send A (${Math.round(targetBus.sendA * 100)}%)`}
                description="Send signal to Aux A return · Double-click to zero"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>SEND A</span>
                    <span>{Math.round(targetBus.sendA * 100)}%</span>
                  </div>
                  <div
                    className="wb-color-slider is-sq"
                    style={{ '--band-color': 'var(--accent)' } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${sendAPct}%` }} />
                    <input
                      type="range"
                      aria-label={`${targetTrack.name} Send A`}
                      min={0}
                      max={1}
                      step={0.02}
                      value={targetBus.sendA}
                      onPointerDown={() => startBusTouch('sendA', targetBus.sendA)}
                      onPointerUp={endBusTouch}
                      onPointerCancel={endBusTouch}
                      onChange={(e) => {
                        handleUpdatePrimarySend(0, parseFloat(e.target.value));
                      }}
                      onDoubleClick={() => {
                        handleUpdatePrimarySend(0, 0);
                      }}
                    />
                  </div>
                </div>
              </Tooltip>

              <Tooltip
                title={`Send B (${Math.round(targetBus.sendB * 100)}%)`}
                description="Send signal to Aux B return · Double-click to zero"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>SEND B</span>
                    <span>{Math.round(targetBus.sendB * 100)}%</span>
                  </div>
                  <div
                    className="wb-color-slider is-sq"
                    style={{ '--band-color': 'var(--violet)' } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${sendBPct}%` }} />
                    <input
                      type="range"
                      aria-label={`${targetTrack.name} Send B`}
                      min={0}
                      max={1}
                      step={0.02}
                      value={targetBus.sendB}
                      onPointerDown={() => startBusTouch('sendB', targetBus.sendB)}
                      onPointerUp={endBusTouch}
                      onPointerCancel={endBusTouch}
                      onChange={(e) => {
                        handleUpdatePrimarySend(1, parseFloat(e.target.value));
                      }}
                      onDoubleClick={() => {
                        handleUpdatePrimarySend(1, 0);
                      }}
                    />
                  </div>
                </div>
              </Tooltip>

              <Tooltip
                title={`Input Trim (${targetBus.trimDb > 0 ? '+' : ''}${targetBus.trimDb.toFixed(1)} dB)`}
                description="Pre-fader gain trim · Double-click for 0 dB"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>TRIM</span>
                    <span>
                      {targetBus.trimDb > 0 ? '+' : ''}
                      {targetBus.trimDb.toFixed(1)} dB
                    </span>
                  </div>
                  <div
                    className="wb-color-slider is-sq"
                    style={{ '--band-color': targetColor } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${trimPct}%` }} />
                    <input
                      type="range"
                      aria-label={`${targetTrack.name} Input Trim`}
                      min={-18}
                      max={18}
                      step={0.5}
                      value={targetBus.trimDb}
                      onPointerDown={() => startBusTouch('trimDb', targetBus.trimDb)}
                      onPointerUp={endBusTouch}
                      onPointerCancel={endBusTouch}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value);
                        if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
                          applyScopedTrackParam(targetTrack.id, 'trimDb', v);
                        } else {
                          updateTrackBus(targetTrack.id, { trimDb: v });
                          recordBusAuto('trimDb', v);
                        }
                      }}
                      onDoubleClick={() => {
                        if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
                          applyScopedTrackParam(targetTrack.id, 'trimDb', 0);
                        } else {
                          updateTrackBus(targetTrack.id, { trimDb: 0 });
                          recordBusAuto('trimDb', 0);
                        }
                      }}
                    />
                  </div>
                </div>
              </Tooltip>

              <Tooltip
                title={`Stereo Width (${Math.round(targetBus.width * 100)}%)`}
                description="0% mono, 100% stereo, 200% wide · Double-click for 100%"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>WIDTH</span>
                    <span>{Math.round(targetBus.width * 100)}%</span>
                  </div>
                  <div
                    className="wb-color-slider is-sq"
                    style={{ '--band-color': targetColor } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${widthPct}%` }} />
                    <input
                      type="range"
                      aria-label={`${targetTrack.name} Stereo Width`}
                      min={0}
                      max={2}
                      step={0.05}
                      value={targetBus.width}
                      onPointerDown={() => startBusTouch('width', targetBus.width)}
                      onPointerUp={endBusTouch}
                      onPointerCancel={endBusTouch}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value);
                        if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
                          applyScopedTrackParam(targetTrack.id, 'width', v);
                        } else {
                          updateTrackBus(targetTrack.id, { width: v });
                          recordBusAuto('width', v);
                        }
                      }}
                      onDoubleClick={() => {
                        if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
                          applyScopedTrackParam(targetTrack.id, 'width', 1);
                        } else {
                          updateTrackBus(targetTrack.id, { width: 1 });
                          recordBusAuto('width', 1);
                        }
                      }}
                    />
                  </div>
                </div>
              </Tooltip>
            </div>

            {dynamicSends.length > 0 && (
              <>
                {auxBankCount > 1 && (
                  <div className="wb-routing-slider-head" role="group" aria-label="Aux send bank pagination">
                    <span>
                      AUX {visibleDynamicSends[0] ? visibleDynamicSends[0].auxIdx + 1 : 3}–
                      {visibleDynamicSends[visibleDynamicSends.length - 1]
                        ? visibleDynamicSends[visibleDynamicSends.length - 1].auxIdx + 1
                        : 6}
                    </span>
                    <div className="wb-pill-strip">
                      <button
                        type="button"
                        className="wb-btn-xs"
                        aria-label="Previous aux bank"
                        disabled={safeAuxBank <= 0}
                        onClick={() => setAuxBankPage((p) => Math.max(0, p - 1))}
                      >
                        <ChevronLeft size={10} />
                      </button>
                      <span>
                        {safeAuxBank + 1}/{auxBankCount}
                      </span>
                      <button
                        type="button"
                        className="wb-btn-xs"
                        aria-label="Next aux bank"
                        disabled={safeAuxBank >= auxBankCount - 1}
                        onClick={() => setAuxBankPage((p) => Math.min(auxBankCount - 1, p + 1))}
                      >
                        <ChevronRight size={10} />
                      </button>
                    </div>
                  </div>
                )}
                <div className="wb-routing-extra-sends">
                  {visibleDynamicSends.map((slot) => {
                    const auxPct = Math.max(0, Math.min(100, slot.gain * 100));
                    return (
                      <div key={slot.auxIdx} className="wb-routing-extra-item">
                        <span className="wb-routing-extra-lbl">AUX {slot.auxIdx + 1}</span>
                        <div
                          className="wb-color-slider is-slim wb-routing-extra-slider"
                          style={{ '--band-color': 'var(--mint)' } as React.CSSProperties}
                        >
                          <div className="wb-color-slider-fill" style={{ width: `${auxPct}%` }} />
                          <input
                            type="range"
                            aria-label={`${targetTrack.name} Aux ${slot.auxIdx + 1}`}
                            min={0}
                            max={1}
                            step={0.02}
                            value={slot.gain}
                            onChange={(e) =>
                              handleUpdateDynamicSend(slot.auxIdx, { gain: parseFloat(e.target.value) })
                            }
                            onDoubleClick={() => handleUpdateDynamicSend(slot.auxIdx, { gain: 0 })}
                          />
                        </div>
                        <span className="wb-routing-extra-val">{Math.round(auxPct)}%</span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </>
      )}

      <GroupBusColumn
        tracks={allTracks}
        inspectAuxId={inspectAuxId}
        onToggleInspectAux={onToggleInspectAux}
        onOpenFx={onOpenFx}
      />
    </div>
  );
};

interface ChannelStripProps {
  track: DAWTrack;
  isSelected: boolean;
  mobile: boolean;
  onSelect: () => void;
  onOpenFx: () => void;
  onOpenDetail?: () => void;
}

const ChannelStrip: React.FC<ChannelStripProps> = ({
  track,
  isSelected,
  mobile,
  onSelect,
  onOpenFx,
  onOpenDetail,
}) => {
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);

  const railRef = useRef<HTMLDivElement | null>(null);
  const touchStateRef = useRef<{
    param: 'volume' | 'pan';
    baselineNorm: number;
    baselineRaw: number;
    lastNorm: number;
  } | null>(null);
  const latchValueRef = useRef<{ param: 'volume' | 'pan'; norm: number } | null>(null);
  const isMaster = track.id === 'master';
  const color = isMaster ? 'var(--mint)' : track.color || getStemColor(track.name);
  const code = formatTrackBadgeCode(track);
  const scopedMixer = useMemo(
    () => readScopedTrackMixer(track, automationLanes, selection, duration),
    [track, automationLanes, selection, duration],
  );
  const scopedBus = useMemo(
    () => readScopedTrackBus(track, automationLanes, selection, duration),
    [track, automationLanes, selection, duration],
  );
  const vol = scopedMixer.volume;
  const pan = scopedMixer.pan;
  const muted = Boolean(track.mixer?.muted ?? track.muted);
  const solo = Boolean(track.mixer?.solo ?? track.solo);
  const bus = scopedBus;
  const masterWidthPct = Math.round((bus.width ?? 1) * 100);
  const autoMode = track.autoMode ?? 'read';
  const fxCount = countActiveFx(track);
  const faderNorm = volumeToFaderNorm(vol);
  const volPct = Math.max(0, Math.min(100, faderNorm * 100));

  const currentAutoTime = () =>
    Number((dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3));

  const writeAutoPoint = (param: 'volume' | 'pan', norm: number) => {
    setAutomationPoint(track.id, param, {
      time: currentAutoTime(),
      value: Number(Math.max(0, Math.min(1, norm)).toFixed(3)),
    });
  };

  useEffect(() => {
    if (!isPlaying || (autoMode !== 'latch' && autoMode !== 'write')) {
      latchValueRef.current = null;
      return;
    }
    const interval = window.setInterval(() => {
      const state = useDawStore.getState();
      if (!state.isPlaying) return;
      const cur = state.tracks.find((t) => t.id === track.id);
      if (!cur) return;
      if (autoMode === 'latch') {
        const latched = latchValueRef.current;
        if (latched) writeAutoPoint(latched.param, latched.norm);
        return;
      }
      writeAutoPoint('volume', volumeToAutomationNorm(cur.mixer?.volume ?? cur.volume ?? 1));
    }, 90);
    return () => window.clearInterval(interval);
  }, [isPlaying, autoMode, track.id]);

  const startAutoGesture = (param: 'volume' | 'pan', baselineRaw: number) => {
    const baselineNorm =
      param === 'volume'
        ? volumeToAutomationNorm(baselineRaw)
        : automationValueToNorm('pan', baselineRaw);
    touchStateRef.current = { param, baselineNorm, baselineRaw, lastNorm: baselineNorm };
    if (autoMode !== 'read') {
      writeAutoPoint(param, baselineNorm);
    }
  };

  const endAutoGesture = () => {
    const touch = touchStateRef.current;
    touchStateRef.current = null;
    if (!touch || autoMode === 'read') return;
    if (autoMode === 'touch') {
      const tSec = Number((currentAutoTime() + 0.08).toFixed(3));
      setAutomationPoint(track.id, touch.param, {
        time: tSec,
        value: Number(touch.baselineNorm.toFixed(3)),
      });
      if (touch.param === 'volume') {
        updateTrackMixer(track.id, { volume: touch.baselineRaw });
      } else {
        updateTrackMixer(track.id, { pan: touch.baselineRaw });
      }
    } else if (autoMode === 'latch') {
      latchValueRef.current = { param: touch.param, norm: touch.lastNorm };
    }
  };

  const applyVolumeChange = (nextVol: number) => {
    if (autoMode === 'read' && getActiveSectionSelection(selection, duration)) {
      applyScopedTrackParam(track.id, 'volume', nextVol);
      return;
    }
    updateTrackMixer(track.id, { volume: nextVol });
    const norm = volumeToAutomationNorm(nextVol);
    if (touchStateRef.current?.param === 'volume') {
      touchStateRef.current.lastNorm = norm;
    }
    if (autoMode !== 'read') {
      writeAutoPoint('volume', norm);
      if (autoMode === 'latch') latchValueRef.current = { param: 'volume', norm };
    }
  };

  const applyPanChange = (nextPan: number) => {
    if (autoMode === 'read' && getActiveSectionSelection(selection, duration)) {
      applyScopedTrackParam(track.id, 'pan', nextPan);
      return;
    }
    updateTrackMixer(track.id, { pan: nextPan });
    const norm = automationValueToNorm('pan', nextPan);
    if (touchStateRef.current?.param === 'pan') {
      touchStateRef.current.lastNorm = norm;
    }
    if (autoMode !== 'read') {
      writeAutoPoint('pan', norm);
      if (autoMode === 'latch') latchValueRef.current = { param: 'pan', norm };
    }
  };

  const updateFaderFromClientY = (clientY: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const rect = rail.getBoundingClientRect();
    const capInset = Math.min(4, rect.height * 0.1);
    const travel = Math.max(1, rect.height - capInset * 2);
    const norm = 1 - Math.max(0, Math.min(1, (clientY - (rect.top + capInset)) / travel));
    const nextVol = faderNormToVolume(norm);
    applyVolumeChange(nextVol);
  };

  const handleFaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    onSelect();
    pushHistory();
    startAutoGesture('volume', vol);
    updateFaderFromClientY(e.clientY);
  };

  const handleFaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    updateFaderFromClientY(e.clientY);
  };

  const handleFaderPointerUp = () => {
    endAutoGesture();
  };

  const handleCycleHpf = () => {
    const idx = HPF_STEPS.findIndex((hz) => hz >= (bus.hpfHz || 0));
    const nextHz = HPF_STEPS[(idx + 1) % HPF_STEPS.length];
    applyScopedTrackParam(track.id, 'hpfHz', nextHz);
  };

  const dbLabel = formatVolDb(vol);

  if (mobile) {
    return (
      <div
        className={`wb-m-ch ${isMaster ? 'is-mst' : ''} ${isSelected ? 'is-selected' : ''} ${muted ? 'is-muted' : ''} ${solo ? 'is-solo' : ''}`}
        style={{ '--ch-color': color } as React.CSSProperties}
        data-guide={isSelected ? 'mixer.level-pan' : undefined}
        onClick={onSelect}
      >
        <button
          type="button"
          className="wb-m-ch-code-btn"
          aria-label={`${track.name} channel settings`}
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
            onOpenDetail?.();
          }}
        >
          <span className="wb-m-ch-code">{code}</span>
        </button>

        <div className="wb-m-fader-row">
          <div
            ref={railRef}
            className="wb-vfader"
            onPointerDown={handleFaderPointerDown}
            onPointerMove={handleFaderPointerMove}
            onPointerUp={handleFaderPointerUp}
            onPointerCancel={handleFaderPointerUp}
            onDoubleClick={() => applyVolumeChange(VOLUME_BOUNDS.default)}
          >
            <div className="wb-vfader-rail">
              <span className="wb-vfader-unity" />
              <div className="wb-vfader-fill" style={{ height: `${volPct}%` }} />
              <div className="wb-vfader-cap" style={{ bottom: `${volPct}%` }} />
            </div>
            <input
              type="range"
              data-guide={isSelected ? 'mixer.reset-control' : undefined}
              className="wb-sr-range"
              aria-label={`${track.name} volume`}
              min={0}
              max={1}
              step={0.005}
              value={faderNorm}
              onPointerDown={() => startAutoGesture('volume', vol)}
              onPointerUp={endAutoGesture}
              onPointerCancel={endAutoGesture}
              onChange={(e) => applyVolumeChange(faderNormToVolume(parseFloat(e.target.value)))}
            />
          </div>
          <ChannelMeterCanvas trackId={track.id} stereo segments={16} />
        </div>

        <span className={`wb-m-ch-db ${vol > 1.01 ? 'is-hot' : ''}`}>{dbLabel}</span>

        <div className="wb-m-ch-msr">
          <button
            type="button"
            className={`wb-msr-btn ${muted ? 'm-on' : ''}`}
            aria-pressed={muted}
            aria-label={`Mute ${track.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect();
              updateTrackMixer(track.id, { muted: !muted });
            }}
          >
            M
          </button>
          {isMaster ? (
            <button
              type="button"
              className={`wb-msr-btn ${bus.polarity ? 's-on' : ''}`}
              aria-pressed={bus.polarity}
              aria-label="Invert master polarity"
              onClick={(e) => {
                e.stopPropagation();
                onSelect();
                updateTrackBus(track.id, { polarity: !bus.polarity });
              }}
            >
              Ø
            </button>
          ) : (
            <button
              type="button"
              className={`wb-msr-btn ${solo ? 's-on' : ''}`}
              aria-pressed={solo}
              aria-label={`Solo ${track.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect();
                updateTrackMixer(track.id, { solo: !solo });
              }}
            >
              S
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`wb-ch-strip ${isMaster ? 'is-mst' : ''} ${isSelected ? 'is-selected' : ''}`}
      style={{ '--ch-color': color } as React.CSSProperties}
      data-guide={isSelected ? 'mixer.level-pan' : undefined}
      onClick={onSelect}
    >
      <div className="wb-ch-head">
        <Tooltip title={`Select ${track.name}`} description="Focus channel in the board and FX chain">
          <button type="button" className="wb-stem-badge" onClick={onSelect}>
            {code}
          </button>
        </Tooltip>
        <span className={`wb-ch-pan-lbl ${isMaster ? 'is-green' : ''}`}>
          {isMaster ? 'MAIN' : formatPan(pan)}
        </span>
      </div>

      {/* Pan & HPF remain visible even when ROUTING is open */}
      <div className="wb-ch-sub-ctrl">
        {isMaster ? (
          <div className="wb-ch-mini-row">
            <span>WIDTH</span>
            <Tooltip
              title="Master Stereo Width"
              description="Click to step stereo width · Double-click for 100%"
            >
              <button
                type="button"
                className="wb-ch-mini-val is-cyan"
                data-guide={isSelected ? 'mixer.tone' : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  const next = masterWidthPct >= 140 ? 100 : masterWidthPct + 10;
                  applyScopedTrackParam('master', 'width', next / 100);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  applyScopedTrackParam('master', 'width', 1);
                }}
              >
                {masterWidthPct}%
              </button>
            </Tooltip>
          </div>
        ) : (
          <div className="wb-ch-mini-row">
            <span>HPF</span>
            <Tooltip
              title="High-Pass Filter"
              description="Click to cycle low-cut frequency and clear low-end rumble"
            >
              <button
                type="button"
                className={`wb-ch-mini-val ${bus.hpfHz > 0 ? 'is-active' : ''}`}
                data-guide={isSelected ? 'mixer.tone' : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  handleCycleHpf();
                }}
              >
                {bus.hpfHz > 0 ? `${Math.round(bus.hpfHz)}Hz` : 'OFF'}
              </button>
            </Tooltip>
          </div>
        )}

        <Tooltip
          title={isMaster ? 'Master Stereo Width' : `${track.name} Pan`}
          description={
            isMaster
              ? 'Drag to narrow or widen stereo image · Double-click for 100%'
              : 'Drag left or right in the stereo field · Double-click to center'
          }
        >
          <div
            className="wb-color-slider is-slim"
            style={{ '--band-color': color } as React.CSSProperties}
            onPointerDown={onSelect}
          >
            <input
              type="range"
              aria-label={isMaster ? 'Master stereo width' : `${track.name} pan`}
              min={isMaster ? 0 : -1}
              max={isMaster ? 200 : 1}
              step={isMaster ? 2 : 0.02}
              value={isMaster ? masterWidthPct : pan}
              onPointerDown={() => {
                if (!isMaster) startAutoGesture('pan', pan);
              }}
              onPointerUp={endAutoGesture}
              onPointerCancel={endAutoGesture}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (isMaster) applyScopedTrackParam('master', 'width', v / 100);
                else applyPanChange(v);
              }}
              onDoubleClick={() => {
                if (isMaster) applyScopedTrackParam('master', 'width', 1);
                else applyPanChange(0);
              }}
            />
          </div>
        </Tooltip>

        <Tooltip title={`Open ${track.name} FX Chain`} description="Inspect and add track audio effects">
          <button
            type="button"
            className={`wb-ch-fx-pill ${fxCount > 0 ? 'has-fx' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect();
              onOpenFx();
            }}
          >
            {fxCount > 0 ? `● ${fxCount} FX` : '+ FX'}
          </button>
        </Tooltip>
      </div>

      <div className="wb-ch-fader-stage">
        <Tooltip
          title={`${track.name} Fader`}
          description="Adjust channel level (-∞ to +6 dB) · Double-click for 0.0 dB"
        >
          <div
            ref={railRef}
            className="wb-vfader"
            onPointerDown={handleFaderPointerDown}
            onPointerMove={handleFaderPointerMove}
            onPointerUp={handleFaderPointerUp}
            onPointerCancel={handleFaderPointerUp}
            onDoubleClick={() => applyVolumeChange(VOLUME_BOUNDS.default)}
          >
            <div className="wb-vfader-rail">
              <span className="wb-vfader-unity" />
              <span className="wb-vfader-tick is-m12" />
              <span className="wb-vfader-tick is-m24" />
              <div className="wb-vfader-fill" style={{ height: `${volPct}%` }} />
              <div className="wb-vfader-cap" style={{ bottom: `${volPct}%` }} />
            </div>
            <input
              type="range"
              data-guide={isSelected ? 'mixer.reset-control' : undefined}
              className="wb-sr-range"
              aria-label={`${track.name} volume`}
              min={0}
              max={1}
              step={0.005}
              value={faderNorm}
              onPointerDown={() => startAutoGesture('volume', vol)}
              onPointerUp={endAutoGesture}
              onPointerCancel={endAutoGesture}
              onChange={(e) => applyVolumeChange(faderNormToVolume(parseFloat(e.target.value)))}
              onDoubleClick={() => applyVolumeChange(VOLUME_BOUNDS.default)}
            />
          </div>
        </Tooltip>

        <ChannelMeterCanvas trackId={track.id} stereo segments={22} />
      </div>

      <Tooltip title="Channel Level" description="Double-click to reset to 0.0 dB">
        <div
          className={`wb-ch-db-val ${vol > 1.01 ? 'is-green' : isMaster ? 'is-mint' : ''}`}
          onDoubleClick={() => applyVolumeChange(VOLUME_BOUNDS.default)}
        >
          {dbLabel} dB
        </div>
      </Tooltip>

      <div className={`wb-ch-msr-foot ${isMaster ? 'is-two' : ''}`}>
        <Tooltip title={muted ? `Unmute ${track.name}` : `Mute ${track.name}`}>
          <button
            type="button"
            className={`wb-msr-btn ${muted ? 'm-on' : ''}`}
            aria-pressed={muted}
            aria-label={`Mute ${track.name}`}
            onClick={(e) => {
              e.stopPropagation();
              updateTrackMixer(track.id, { muted: !muted });
            }}
          >
            M
          </button>
        </Tooltip>
        {isMaster ? (
          <Tooltip
            title={bus.dim ? 'Disable Dim' : 'Dim Master (-12 dB)'}
            description="Temporarily lower monitoring output by 12 dB"
          >
            <button
              type="button"
              className={`wb-msr-btn ${bus.dim ? 'm-on' : ''}`}
              aria-pressed={bus.dim}
              aria-label="Dim Master (-12 dB)"
              onClick={(e) => {
                e.stopPropagation();
                updateTrackBus('master', { dim: !bus.dim });
              }}
            >
              DIM
            </button>
          </Tooltip>
        ) : (
          <>
            <Tooltip title={solo ? `Unsolo ${track.name}` : `Solo ${track.name}`}>
              <button
                type="button"
                className={`wb-msr-btn ${solo ? 's-on' : ''}`}
                aria-pressed={solo}
                aria-label={`Solo ${track.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrackMixer(track.id, { solo: !solo });
                }}
              >
                S
              </button>
            </Tooltip>
            <Tooltip
              title={bus.polarity ? 'Normal Polarity' : 'Invert Polarity (Ø)'}
              description="Flip channel phase by 180°"
            >
              <button
                type="button"
                className={`wb-msr-btn ${bus.polarity ? 'r-on' : ''}`}
                aria-pressed={bus.polarity}
                aria-label={`Invert phase ${track.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  updateTrackBus(track.id, { polarity: !bus.polarity });
                }}
              >
                Ø
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  );
};

export const Mixer: React.FC<MixerProps> = ({
  onOpenTrackFx,
  onSelectTrack,
  mobile = false,
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const mixerRoutingOpen = useDawStore((s) => s.mixerRoutingOpen);
  const setMixerRoutingOpen = useDawStore((s) => s.setMixerRoutingOpen);
  const dimSolo = useDawStore((s) => s.dimSolo);
  const setDimSolo = useDawStore((s) => s.setDimSolo);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);

  const selectChannel = (trackId: string) => {
    setSelectedTrackId(trackId);
    onSelectTrack?.(trackId);
  };

  const [bankPage, setBankPage] = useState(0);
  const [inspectAuxId, setInspectAuxId] = useState<AuxReturnId | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const { nonMaster, master } = useMemo(() => {
    const mst = tracks.find((t) => t.id === 'master');
    const others = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    return { nonMaster: others, master: mst };
  }, [tracks]);

  const hasAnySolo = useMemo(
    () => nonMaster.some((t) => Boolean(t.mixer?.solo ?? t.solo)),
    [nonMaster],
  );

  const pageSlots = master ? 4 : 5;
  const pageCount = Math.max(1, Math.ceil(nonMaster.length / pageSlots));
  const safePage = Math.max(0, Math.min(bankPage, pageCount - 1));
  const visibleChannels = useMemo(() => {
    const slice = nonMaster.slice(safePage * pageSlots, (safePage + 1) * pageSlots);
    return master ? [...slice, master] : slice;
  }, [nonMaster, master, safePage, pageSlots]);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? visibleChannels[0];
  const selectedBus = useMemo(
    () => readScopedTrackBus(selectedTrack, automationLanes, selection, duration),
    [selectedTrack, automationLanes, selection, duration],
  );
  const selectedPan = useMemo(
    () => readScopedTrackMixer(selectedTrack, automationLanes, selection, duration).pan,
    [selectedTrack, automationLanes, selection, duration],
  );

  const handleToggleDimSolo = () => {
    const next = !dimSolo;
    setDimSolo(next);
    dawEngine.setDimSolo(next);
  };

  useGuideOwner({
    id: 'mixer',
    scope: `${songId ?? 'loading'}:${selectedTrack?.id ?? 'master'}`,
    handles: (step) => ['X1', 'X2', 'X5'].includes(step.id),
    prepare: ({ bind }) => {
      const targetId = selectedTrack?.id ?? 'master';
      const laneId = bind('mixer-lane', targetId);
      if (laneId !== targetId) {
        return { unavailable: 'The Mixer target changed. Reopen this guide on the lane you want.' };
      }
      return { focus: 'input[type="range"]' };
    },
  });

  if (visibleChannels.length === 0) return null;

  if (mobile) {
    const mobileScCandidates = tracks.filter((t) => t.id !== selectedTrack?.id && t.id !== 'master');
    const selectedFxCount = selectedTrack ? countActiveFx(selectedTrack) : 0;
    const selectedIsMaster = selectedTrack?.id === 'master';
    const showChannelSheet = (mobileDetailOpen || mixerRoutingOpen) && Boolean(selectedTrack);
    const closeChannelSheet = () => {
      setMobileDetailOpen(false);
      if (mixerRoutingOpen) setMixerRoutingOpen(false);
    };
    const cycleSelectedHpf = () => {
      if (!selectedTrack) return;
      const idx = HPF_STEPS.findIndex((hz) => hz >= (selectedBus.hpfHz || 0));
      applyScopedTrackParam(selectedTrack.id, 'hpfHz', HPF_STEPS[(idx + 1) % HPF_STEPS.length]);
    };

    return (
      <div className="wb-mobile-mixer">
        {pageCount > 1 && (
          <div className="wb-bank-bar is-mobile wb-m-pager-slim">
            <button
              type="button"
              className="wb-btn-xs"
              disabled={safePage <= 0}
              onClick={() => setBankPage((p) => Math.max(0, p - 1))}
              aria-label="Previous channel bank"
            >
              <ChevronLeft size={10} />
            </button>
            <span className="wb-bank-label">
              BANK {safePage + 1}/{pageCount}
            </span>
            <button
              type="button"
              className="wb-btn-xs"
              disabled={safePage >= pageCount - 1}
              onClick={() => setBankPage((p) => Math.min(pageCount - 1, p + 1))}
              aria-label="Next channel bank"
            >
              <ChevronRight size={10} />
            </button>
          </div>
        )}

        <div
          className="wb-m-faders-grid"
          style={{ gridTemplateColumns: `repeat(${visibleChannels.length}, minmax(0, 1fr))` }}
        >
          {visibleChannels.map((ch) => (
            <ChannelStrip
              key={ch.id}
              track={ch}
              isSelected={ch.id === (selectedTrack?.id ?? 'master')}
              mobile
              onSelect={() => selectChannel(ch.id)}
              onOpenDetail={() => setMobileDetailOpen(true)}
              onOpenFx={() => onOpenTrackFx?.(ch.id)}
            />
          ))}
        </div>

        {/* Progressive-Discovery Channel Strip, Routing & Aux FX Sheet (tapped via channel code or ⋯) */}
        {selectedTrack && (
          <Modal
            isOpen={showChannelSheet}
            onClose={closeChannelSheet}
            title={`${formatTrackBadgeCode(selectedTrack)} · ${selectedTrack.name.toUpperCase()}`}
            size="sm"
          >
            <div className="wb-m-channel-sheet">
              <div className="wb-m-sheet-row">
                <label className="wb-m-sheet-slider">
                  <span>PAN {formatPan(selectedPan)}</span>
                  <input
                    type="range"
                    aria-label={`${selectedTrack.name} pan`}
                    min={-1}
                    max={1}
                    step={0.02}
                    value={selectedPan}
                    onChange={(e) => applyScopedTrackParam(selectedTrack.id, 'pan', parseFloat(e.target.value))}
                  />
                </label>
                <button
                  type="button"
                  className={`wb-btn-xs ${selectedBus.hpfHz > 0 ? 'is-cyan' : ''}`}
                  data-guide="mixer.tone"
                  onClick={cycleSelectedHpf}
                >
                  HPF {selectedBus.hpfHz > 0 ? `${Math.round(selectedBus.hpfHz)}Hz` : 'OFF'}
                </button>
                <button
                  type="button"
                  className={`wb-btn-xs ${selectedFxCount > 0 ? 'is-green' : ''}`}
                  onClick={() => {
                    closeChannelSheet();
                    onOpenTrackFx?.(selectedTrack.id);
                  }}
                >
                  {selectedFxCount > 0 ? `${selectedFxCount} FX` : '+ FX'}
                </button>
              </div>

              <div className="wb-m-sheet-row">
                {!selectedIsMaster && (
                  <>
                    <select
                      className="wb-route-select"
                      aria-label={`${selectedTrack.name} output bus`}
                      value={selectedBus.outBus || 'master'}
                      onChange={(e) => updateTrackBus(selectedTrack.id, { outBus: e.target.value })}
                    >
                      {OUT_BUS_OPTIONS.filter((opt) => opt.id !== selectedTrack.id).map((opt) => (
                        <option key={opt.id} value={opt.id}>{opt.label}</option>
                      ))}
                    </select>
                    <select
                      className="wb-route-select"
                      aria-label={`${selectedTrack.name} sidechain key`}
                      value={selectedBus.sidechainSource ?? ''}
                      onChange={(e) => updateTrackBus(selectedTrack.id, { sidechainSource: e.target.value || null })}
                    >
                      <option value="">SC: OFF</option>
                      {mobileScCandidates.map((c) => (
                        <option key={c.id} value={c.id}>SC: {formatTrackBadgeCode(c)}</option>
                      ))}
                    </select>
                  </>
                )}
                <button
                  type="button"
                  className={`wb-msr-btn ${selectedBus.polarity ? 'r-on' : ''}`}
                  aria-label="Invert polarity"
                  onClick={() => updateTrackBus(selectedTrack.id, { polarity: !selectedBus.polarity })}
                >
                  Ø
                </button>
                <button
                  type="button"
                  className={`wb-msr-btn ${selectedBus.mono ? 's-on' : ''}`}
                  aria-label="Mono sum"
                  onClick={() => updateTrackBus(selectedTrack.id, { mono: !selectedBus.mono })}
                >
                  Σ
                </button>
                <button
                  type="button"
                  className={`wb-btn-xs ${dimSolo ? (hasAnySolo ? 'is-amber' : 'is-cyan') : ''}`}
                  aria-pressed={dimSolo}
                  onClick={handleToggleDimSolo}
                >
                  DIM SOLO
                </button>
              </div>

              <div className="wb-m-sheet-row">
                <label className="wb-m-sheet-slider">
                  <span>SEND A {Math.round(selectedBus.sendA * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Send A"
                    min={0}
                    max={1}
                    step={0.02}
                    value={selectedBus.sendA}
                    onChange={(e) => applyScopedTrackParam(selectedTrack.id, 'sendA', parseFloat(e.target.value))}
                  />
                </label>
                <label className="wb-m-sheet-slider">
                  <span>SEND B {Math.round(selectedBus.sendB * 100)}%</span>
                  <input
                    type="range"
                    aria-label="Send B"
                    min={0}
                    max={1}
                    step={0.02}
                    value={selectedBus.sendB}
                    onChange={(e) => applyScopedTrackParam(selectedTrack.id, 'sendB', parseFloat(e.target.value))}
                  />
                </label>
              </div>

              <div className="wb-aux-dock is-mobile">
                <AuxReturnMiniStrip
                  auxId="a"
                  compact
                  inspecting={inspectAuxId === 'a'}
                  onToggleInspect={() => setInspectAuxId((cur) => (cur === 'a' ? null : 'a'))}
                />
                <AuxReturnMiniStrip
                  auxId="b"
                  compact
                  inspecting={inspectAuxId === 'b'}
                  onToggleInspect={() => setInspectAuxId((cur) => (cur === 'b' ? null : 'b'))}
                />
              </div>
            </div>
          </Modal>
        )}
      </div>
    );
  }

  return (
    <div className={`wb-mix-master-split ${mixerRoutingOpen ? 'is-routing-open' : ''}`}>
      <div className="wb-console-col">
        {pageCount > 1 && (
          <div className="wb-bank-bar">
            <div className="wb-pager-inline">
              <button
                type="button"
                className="wb-btn-xs"
                disabled={safePage <= 0}
                onClick={() => setBankPage((p) => Math.max(0, p - 1))}
                aria-label="Previous channel bank"
              >
                <ChevronLeft size={10} />
              </button>
              <span className="wb-bank-label">
                {safePage + 1}/{pageCount}
              </span>
              <button
                type="button"
                className="wb-btn-xs"
                disabled={safePage >= pageCount - 1}
                onClick={() => setBankPage((p) => Math.min(pageCount - 1, p + 1))}
                aria-label="Next channel bank"
              >
                <ChevronRight size={10} />
              </button>
            </div>
          </div>
        )}

        <div
          className="wb-ch-strips-row"
          style={{ gridTemplateColumns: `repeat(${visibleChannels.length}, minmax(0, 1fr))` }}
        >
          {visibleChannels.map((ch) => (
            <ChannelStrip
              key={ch.id}
              track={ch}
              isSelected={ch.id === (selectedTrack?.id ?? 'master')}
              mobile={false}
              onSelect={() => selectChannel(ch.id)}
              onOpenFx={() => onOpenTrackFx?.(ch.id)}
            />
          ))}
        </div>
      </div>

      {mixerRoutingOpen ? (
        <RoutingMatrixPane
          channels={visibleChannels.filter((c) => c.id !== 'master')}
          allTracks={tracks}
          selectedTrack={selectedTrack}
          inspectAuxId={inspectAuxId}
          onToggleInspectAux={(id) => setInspectAuxId((cur) => (cur === id ? null : id))}
          onSelectChannel={selectChannel}
          onOpenFx={(trackId) => onOpenTrackFx?.(trackId)}
        />
      ) : (
        <CompactMaster />
      )}
    </div>
  );
};
