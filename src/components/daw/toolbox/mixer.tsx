import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, Power, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { automationValueToNorm, dspHost, volumeToAutomationNorm } from '@/lib/daw/host';
import {
  DEFAULT_BUS,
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

  const handleVcaGain = (idx: number, gain: number) => {
    setVcaGain(idx, gain);
  };

  const handleVcaMute = (idx: number) => {
    const cur = vcaState.find((v) => v.index === idx) ?? vcaState[idx];
    setVcaMute(idx, !cur?.muted);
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
              const vca = vcaState.find((v) => v.index === vIdx) ?? vcaState[vIdx] ?? { gain: 1, muted: false };
              const membersCount = tracks.filter((t) => t.bus?.vcaIndex === vIdx).length;
              const pct = Math.max(0, Math.min(100, (vca.gain / 2) * 100));
              return (
                <div key={vIdx} className="wb-vca-item">
                  <span className="wb-vca-label">
                    V{vIdx + 1}
                    {membersCount > 0 ? `(${membersCount})` : ''}
                  </span>
                  <div
                    className="wb-color-slider is-slim wb-vca-slider"
                    style={{ '--band-color': vca.muted ? 'var(--ink-muted)' : 'var(--mint)' } as React.CSSProperties}
                  >
                    <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                    <input
                      type="range"
                      aria-label={`VCA ${vIdx + 1} gain`}
                      min={0}
                      max={2}
                      step={0.02}
                      value={vca.gain}
                      onChange={(e) => handleVcaGain(vIdx, parseFloat(e.target.value))}
                      onDoubleClick={() => handleVcaGain(vIdx, 1)}
                    />
                  </div>
                  <button
                    type="button"
                    className={`wb-msr-btn wb-vca-mute ${vca.muted ? 'm-on' : ''}`}
                    aria-label={`Mute VCA ${vIdx + 1}`}
                    aria-pressed={vca.muted}
                    onClick={() => handleVcaMute(vIdx)}
                  >
                    M
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

interface ChannelStripProps {
  track: DAWTrack;
  isSelected: boolean;
  mobile: boolean;
  onSelect: () => void;
  onOpenFx: () => void;
}

const ChannelStrip: React.FC<ChannelStripProps> = ({
  track,
  isSelected,
  mobile,
  onSelect,
  onOpenFx,
}) => {
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const masterEq = useDawStore((s) => s.masterEq);
  const updateMasterEq = useDawStore((s) => s.updateMasterEq);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const railRef = useRef<HTMLDivElement | null>(null);
  const isMaster = track.id === 'master';
  const color = isMaster ? '#4ef5b8' : track.color || getStemColor(track.name);
  const code = formatTrackBadgeCode(track);
  const vol = track.mixer?.volume ?? track.volume ?? VOLUME_BOUNDS.default;
  const pan = track.mixer?.pan ?? track.pan ?? 0;
  const muted = Boolean(track.mixer?.muted ?? track.muted);
  const solo = Boolean(track.mixer?.solo ?? track.solo);
  const bus = track.bus ?? DEFAULT_BUS;
  const fxCount = countActiveFx(track);
  const volPct = Math.max(0, Math.min(100, (vol / VOLUME_BOUNDS.max) * 100));
  const panPct = Math.max(0, Math.min(100, ((pan + 1) / 2) * 100));

  const updateFaderFromClientY = (clientY: number) => {
    const rail = railRef.current;
    if (!rail) return;
    const rect = rail.getBoundingClientRect();
    const norm = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    const nextVol = Number((norm * VOLUME_BOUNDS.max).toFixed(2));
    updateTrackMixer(track.id, { volume: nextVol });
  };

  const handleFaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    onSelect();
    pushHistory();
    updateFaderFromClientY(e.clientY);
  };

  const handleFaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    updateFaderFromClientY(e.clientY);
  };

  const handleCycleHpf = () => {
    const idx = HPF_STEPS.findIndex((hz) => hz >= (bus.hpfHz || 0));
    const nextHz = HPF_STEPS[(idx + 1) % HPF_STEPS.length];
    updateTrackBus(track.id, { hpfHz: nextHz });
  };

  const dbLabel = formatVolDb(vol);

  if (mobile) {
    return (
      <div
        className={`wb-m-ch ${isMaster ? 'is-mst' : ''} ${isSelected ? 'is-selected' : ''}`}
        style={{ '--ch-color': color } as React.CSSProperties}
        onClick={onSelect}
      >
        <span className="wb-m-ch-code">{code}</span>

        <div className="wb-m-fader-row">
          <div
            ref={railRef}
            className="wb-vfader"
            onPointerDown={handleFaderPointerDown}
            onPointerMove={handleFaderPointerMove}
            onDoubleClick={() => updateTrackMixer(track.id, { volume: VOLUME_BOUNDS.default })}
          >
            <div className="wb-vfader-rail">
              <div className="wb-vfader-fill" style={{ height: `${volPct}%` }} />
              <div className="wb-vfader-cap" style={{ bottom: `${volPct}%` }} />
            </div>
            <input
              type="range"
              className="wb-sr-range"
              aria-label={`${track.name} volume`}
              min={VOLUME_BOUNDS.min}
              max={VOLUME_BOUNDS.max}
              step={VOLUME_BOUNDS.step}
              value={vol}
              onChange={(e) => updateTrackMixer(track.id, { volume: parseFloat(e.target.value) })}
            />
          </div>
          <ChannelMeterCanvas trackId={track.id} stereo={false} segments={16} />
        </div>

        <span className={`wb-m-ch-db ${vol > 1.01 ? 'is-hot' : ''}`}>{dbLabel}</span>

        <div className="wb-m-ch-msr">
          <button
            type="button"
            className={`wb-msr-btn ${muted ? 'm-on' : ''}`}
            aria-pressed={muted}
            onClick={(e) => {
              e.stopPropagation();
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
              onClick={(e) => {
                e.stopPropagation();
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
              onClick={(e) => {
                e.stopPropagation();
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
        <button type="button" className="wb-stem-badge" onClick={onSelect}>
          {code}
        </button>
        <span className={`wb-ch-pan-lbl ${isMaster ? 'is-green' : ''}`}>
          {isMaster ? 'MAIN' : formatPan(pan)}
        </span>
      </div>

      <div className="wb-ch-sub-ctrl">
        {isMaster ? (
          <div className="wb-ch-mini-row">
            <span>WIDTH</span>
            <button
              type="button"
              className="wb-ch-mini-val is-cyan"
              data-guide={isSelected ? 'mixer.tone' : undefined}
              onClick={(e) => {
                e.stopPropagation();
                const next = masterEq.widthPct >= 140 ? 100 : masterEq.widthPct + 10;
                updateMasterEq({ widthPct: next });
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                updateMasterEq({ widthPct: 100 });
              }}
            >
              {Math.round(masterEq.widthPct)}%
            </button>
          </div>
        ) : (
          <div className="wb-ch-mini-row">
            <span>HPF</span>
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
          </div>
        )}

        <div
          className="wb-color-slider is-slim"
          style={{ '--band-color': color } as React.CSSProperties}
          onPointerDown={onSelect}
        >
          <div
            className="wb-color-slider-thumb-dot"
            style={{ left: `${isMaster ? (masterEq.widthPct / 200) * 100 : panPct}%` }}
          />
          <input
            type="range"
            aria-label={isMaster ? 'Master stereo width' : `${track.name} pan`}
            min={isMaster ? 0 : -1}
            max={isMaster ? 200 : 1}
            step={isMaster ? 2 : 0.02}
            value={isMaster ? masterEq.widthPct : pan}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (isMaster) updateMasterEq({ widthPct: v });
              else updateTrackMixer(track.id, { pan: v });
            }}
            onDoubleClick={() => {
              if (isMaster) updateMasterEq({ widthPct: 100 });
              else updateTrackMixer(track.id, { pan: 0 });
            }}
          />
        </div>

        <Tooltip title={`Open ${track.name} FX Chain`}>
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
        <div
          ref={railRef}
          className="wb-vfader"
          title="Drag fader · Double-click for 0.0 dB"
          onPointerDown={handleFaderPointerDown}
          onPointerMove={handleFaderPointerMove}
          onDoubleClick={() => updateTrackMixer(track.id, { volume: VOLUME_BOUNDS.default })}
        >
          <div className="wb-vfader-rail">
            <div className="wb-vfader-fill" style={{ height: `${volPct}%` }} />
            <div className="wb-vfader-cap" style={{ bottom: `${volPct}%` }} />
          </div>
          <input
            type="range"
            data-guide={isSelected ? 'mixer.reset-control' : undefined}
            className="wb-sr-range"
            aria-label={`${track.name} volume`}
            min={VOLUME_BOUNDS.min}
            max={VOLUME_BOUNDS.max}
            step={VOLUME_BOUNDS.step}
            value={vol}
            onChange={(e) => updateTrackMixer(track.id, { volume: parseFloat(e.target.value) })}
            onDoubleClick={() => updateTrackMixer(track.id, { volume: VOLUME_BOUNDS.default })}
          />
        </div>

        <ChannelMeterCanvas trackId={track.id} stereo segments={22} />
      </div>

      <div
        className={`wb-ch-db-val ${vol > 1.01 ? 'is-green' : isMaster ? 'is-mint' : ''}`}
        onDoubleClick={() => updateTrackMixer(track.id, { volume: VOLUME_BOUNDS.default })}
      >
        {dbLabel} dB
      </div>

      <div className={`wb-ch-msr-foot ${isMaster ? 'is-two' : ''}`}>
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
        {isMaster ? (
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
        ) : (
          <>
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
          </>
        )}
      </div>
    </div>
  );
};

export const Mixer: React.FC<MixerProps> = ({ onOpenTrackFx, onSelectTrack, mobile = false }) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);

  const selectChannel = (trackId: string) => {
    setSelectedTrackId(trackId);
    onSelectTrack?.(trackId);
  };

  const [bankPage, setBankPage] = useState(0);

  const { nonMaster, master } = useMemo(() => {
    const mst = tracks.find((t) => t.id === 'master');
    const others = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    return { nonMaster: others, master: mst };
  }, [tracks]);

  const pageSlots = master ? 4 : 5;
  const pageCount = Math.max(1, Math.ceil(nonMaster.length / pageSlots));
  const safePage = Math.max(0, Math.min(bankPage, pageCount - 1));
  const visibleChannels = useMemo(() => {
    const slice = nonMaster.slice(safePage * pageSlots, (safePage + 1) * pageSlots);
    return master ? [...slice, master] : slice;
  }, [nonMaster, master, safePage, pageSlots]);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? visibleChannels[0];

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
    return (
      <div className="wb-mobile-mixer">
        {pageCount > 1 && (
          <div className="wb-bank-bar">
            <button
              type="button"
              className="wb-btn-xs"
              disabled={safePage <= 0}
              onClick={() => setBankPage((p) => Math.max(0, p - 1))}
              aria-label="Previous mixer bank"
            >
              <ChevronLeft size={10} />
            </button>
            <span className="wb-bank-label">
              CH {safePage * pageSlots + 1}–{Math.min(nonMaster.length, (safePage + 1) * pageSlots)} + MST
            </span>
            <button
              type="button"
              className="wb-btn-xs"
              disabled={safePage >= pageCount - 1}
              onClick={() => setBankPage((p) => Math.min(pageCount - 1, p + 1))}
              aria-label="Next mixer bank"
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
              onOpenFx={() => onOpenTrackFx?.(ch.id)}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="wb-mix-master-split">
      <div className="wb-console-col">
        {pageCount > 1 && (
          <div className="wb-bank-bar">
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
              BANK {safePage + 1}/{pageCount} · {safePage * pageSlots + 1}–
              {Math.min(nonMaster.length, (safePage + 1) * pageSlots)} + MST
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

      <CompactMaster />
    </div>
  );
};
