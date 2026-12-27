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
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';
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
const AUX_RETURNS_PER_PAGE = 2;
const MAX_VCA_COUNT = 16;
const VCAS_PER_PAGE = 4;
const ALL_VCA_INDICES = Array.from({ length: MAX_VCA_COUNT }, (_, i) => i);
const SEND_TAPS: ReadonlyArray<{ id: NonNullable<SendSlot['tap']>; label: string }> = [
  { id: 'pre-fx', label: 'PRE-FX' },
  { id: 'pre-fader', label: 'PRE' },
  { id: 'post-fader', label: 'POST' },
];

const SidechainDuckCanvas: React.FC<{
  targetTrackId: string;
  keyTrackId: string;
  keyLabel: string;
}> = ({ targetTrackId, keyTrackId, keyLabel }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const keyHistRef = useRef<Float32Array>(new Float32Array(72));
  const grHistRef = useRef<Float32Array>(new Float32Array(72));
  const headRef = useRef<number>(0);

  useEffect(() => {
    keyHistRef.current.fill(0);
    grHistRef.current.fill(0);
    headRef.current = 0;

    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const w = Math.max(120, Math.round(canvas.clientWidth || 220));
      const h = Math.max(30, Math.round(canvas.clientHeight || 36));
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }

      const frame = dspHost.getTelemetry();
      const keyM = frame.trackMeters[keyTrackId];
      const tgtM = frame.trackMeters[targetTrackId];
      const keyLin = Math.max(keyM?.left ?? 0, keyM?.right ?? 0);
      const keyNorm = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(1e-5, keyLin)) + 54) / 54));
      const grDb = Math.max(0, Math.abs(tgtM?.grDb ?? 0));
      const grNorm = Math.max(0, Math.min(1, grDb / 18));

      const histLen = keyHistRef.current.length;
      const head = headRef.current;
      keyHistRef.current[head] = keyNorm;
      grHistRef.current[head] = grNorm;
      headRef.current = (head + 1) % histLen;

      const pal = readPluginPalette();
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = pal.surface0;
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = colorAlpha(pal.ink, 0.08);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h * 0.5);
      ctx.lineTo(w, h * 0.5);
      ctx.stroke();

      // Sidechain key energy trace (bottom-up cyan)
      ctx.fillStyle = colorAlpha(pal.accent, 0.16);
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let i = 0; i < histLen; i++) {
        const idx = (headRef.current + i) % histLen;
        const x = (i / Math.max(1, histLen - 1)) * w;
        const y = h - keyHistRef.current[idx] * (h - 6);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();

      // Target gain-reduction / ducking trace (top-down amber)
      ctx.fillStyle = colorAlpha(pal.amber, 0.24);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      for (let i = 0; i < histLen; i++) {
        const idx = (headRef.current + i) % histLen;
        const x = (i / Math.max(1, histLen - 1)) * w;
        const y = grHistRef.current[idx] * (h - 4);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, 0);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = pal.amber;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < histLen; i++) {
        const idx = (headRef.current + i) % histLen;
        const x = (i / Math.max(1, histLen - 1)) * w;
        const y = grHistRef.current[idx] * (h - 4);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      ctx.font = '700 9px monospace';
      ctx.fillStyle = pal.accent;
      ctx.textAlign = 'left';
      ctx.fillText(`SC ${keyLabel}`, 4, h - 3);
      ctx.fillStyle = grDb > 0.1 ? pal.amber : pal.inkSec;
      ctx.textAlign = 'right';
      ctx.fillText(`DUCK -${grDb.toFixed(1)}dB`, w - 4, 10);
      ctx.restore();
    };

    draw();
    return dspHost.subscribeTelemetry(draw);
  }, [targetTrackId, keyTrackId, keyLabel]);

  return (
    <canvas
      ref={canvasRef}
      width={220}
      height={36}
      aria-label={`Live sidechain ducking trace keyed by ${keyLabel}`}
      style={{
        width: '100%',
        height: '36px',
        display: 'block',
        border: '1px solid var(--border-studio)',
        borderRadius: '3px',
      }}
    />
  );
};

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

type AuxReturnEntry =
  | { kind: 'fixed'; id: AuxReturnId; label: string }
  | { kind: 'dynamic'; id: string; auxIdx: number; label: string; track: DAWTrack };

function collectActiveAuxReturns(
  tracks: readonly DAWTrack[],
  auxBuses: Readonly<Record<number, string>>,
): AuxReturnEntry[] {
  const entries: AuxReturnEntry[] = [
    { kind: 'fixed', id: 'a', label: 'AUX A' },
    { kind: 'fixed', id: 'b', label: 'AUX B' },
  ];
  const byIdx = new Map<number, DAWTrack>();
  for (const [idxStr, tid] of Object.entries(auxBuses ?? {})) {
    const idx = Number(idxStr);
    if (!Number.isInteger(idx) || idx < 2 || idx > 15 || !tid) continue;
    const tr = tracks.find((t) => t.id === tid);
    if (tr) byIdx.set(idx, tr);
  }
  for (const tr of tracks) {
    if (tr.type !== 'aux') continue;
    let alreadyMapped = false;
    for (const mapped of byIdx.values()) {
      if (mapped.id === tr.id) {
        alreadyMapped = true;
        break;
      }
    }
    if (alreadyMapped) continue;
    if (tr.id.startsWith('aux-')) {
      const idx = Number(tr.id.slice(4));
      if (Number.isInteger(idx) && idx >= 2 && idx <= 15 && !byIdx.has(idx)) {
        byIdx.set(idx, tr);
      }
    }
  }
  const sortedIndices = Array.from(byIdx.keys()).sort((a, b) => a - b);
  for (const auxIdx of sortedIndices) {
    const track = byIdx.get(auxIdx)!;
    entries.push({
      kind: 'dynamic',
      id: track.id,
      auxIdx,
      label: `AUX ${auxIdx + 1}`,
      track,
    });
  }
  return entries;
}

function formatAuxBankRange(visible: readonly AuxReturnEntry[]): string {
  if (visible.length === 0) return 'AUX';
  if (visible.length === 1) return visible[0].label;
  const first = visible[0].label.replace('AUX ', '');
  const last = visible[visible.length - 1].label.replace('AUX ', '');
  return `AUX ${first}–${last}`;
}

interface AuxReturnMiniStripProps {
  entry: AuxReturnEntry;
  compact?: boolean;
  inspecting: boolean;
  onToggleInspect: () => void;
  onOpenFx?: (trackId: string) => void;
}

const AuxReturnMiniStrip: React.FC<AuxReturnMiniStripProps> = ({
  entry,
  compact = false,
  inspecting,
  onToggleInspect,
  onOpenFx,
}) => {
  const fixedId: AuxReturnId = entry.kind === 'fixed' ? entry.id : 'a';
  const fixedAux = useDawStore((s) => s.auxReturns[fixedId]);
  const updateAuxReturn = useDawStore((s) => s.updateAuxReturn);
  const addAuxReturnDevice = useDawStore((s) => s.addAuxReturnDevice);
  const updateAuxReturnDevice = useDawStore((s) => s.updateAuxReturnDevice);
  const removeAuxReturnDevice = useDawStore((s) => s.removeAuxReturnDevice);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const removeTrackDevice = useDawStore((s) => s.removeTrackDevice);

  const isFixed = entry.kind === 'fixed';
  const dynTrack = entry.kind === 'dynamic' ? entry.track : null;
  const label = entry.label;
  const color = isFixed
    ? entry.id === 'a'
      ? 'var(--accent)'
      : 'var(--violet)'
    : dynTrack?.color || 'var(--cyan)';
  const defaultFxKind: 'reverb' | 'delay' = isFixed
    ? entry.id === 'a'
      ? 'reverb'
      : 'delay'
    : entry.auxIdx % 2 === 0
      ? 'reverb'
      : 'delay';
  const defaultFxShort = defaultFxKind === 'reverb' ? 'REV' : 'DLY';

  const dynVol = dynTrack ? (dynTrack.mixer?.volume ?? dynTrack.volume ?? 1) : 1;
  const dynFaderNorm = volumeToFaderNorm(dynVol);
  const gainPct = isFixed
    ? Math.max(0, Math.min(100, ((fixedAux.gainDb + 48) / 60) * 100))
    : Math.max(0, Math.min(100, dynFaderNorm * 100));
  const dbLabel = isFixed
    ? fixedAux.gainDb <= -47.5
      ? '-∞'
      : `${fixedAux.gainDb > 0 ? '+' : ''}${fixedAux.gainDb.toFixed(0)}dB`
    : `${formatVolDb(dynVol)}dB`;
  const isMuted = isFixed ? fixedAux.mute : Boolean(dynTrack?.mixer?.muted ?? dynTrack?.muted);
  const isSolo = isFixed ? fixedAux.solo : Boolean(dynTrack?.mixer?.solo ?? dynTrack?.solo);
  const panVal = isFixed ? (fixedAux.pan ?? 0) : (dynTrack?.mixer?.pan ?? dynTrack?.pan ?? 0);
  const devices: readonly Device[] = isFixed ? fixedAux.devices : (dynTrack?.devices ?? []);
  const activeCount = devices.filter((d) => d.enabled && !d.bypassed).length;

  const syncFixedAux = () => {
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
            min={isFixed ? -48 : 0}
            max={isFixed ? 12 : 1}
            step={isFixed ? 0.5 : 0.005}
            value={isFixed ? fixedAux.gainDb : dynFaderNorm}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (isFixed) {
                updateAuxReturn(entry.id, { gainDb: v });
                syncFixedAux();
              } else if (dynTrack) {
                updateTrackMixer(dynTrack.id, { volume: faderNormToVolume(v) });
              }
            }}
            onDoubleClick={() => {
              if (isFixed) {
                updateAuxReturn(entry.id, { gainDb: 0 });
                syncFixedAux();
              } else if (dynTrack) {
                updateTrackMixer(dynTrack.id, { volume: VOLUME_BOUNDS.default });
              }
            }}
          />
        </div>
      </Tooltip>

      <span className="wb-aux-db">{dbLabel}</span>

      <Tooltip title={isMuted ? `Unmute ${label}` : `Mute ${label}`}>
        <button
          type="button"
          className={`wb-msr-btn wb-aux-ms ${isMuted ? 'm-on' : ''}`}
          aria-pressed={isMuted}
          aria-label={`Mute ${label}`}
          onClick={() => {
            if (isFixed) {
              updateAuxReturn(entry.id, { mute: !isMuted });
              syncFixedAux();
            } else if (dynTrack) {
              updateTrackMixer(dynTrack.id, { muted: !isMuted });
            }
          }}
        >
          M
        </button>
      </Tooltip>

      <Tooltip title={isSolo ? `Unsolo ${label}` : `Solo ${label}`}>
        <button
          type="button"
          className={`wb-msr-btn wb-aux-ms ${isSolo ? 's-on' : ''}`}
          aria-pressed={isSolo}
          aria-label={`Solo ${label}`}
          onClick={() => {
            if (isFixed) {
              updateAuxReturn(entry.id, { solo: !isSolo });
              syncFixedAux();
            } else if (dynTrack) {
              updateTrackMixer(dynTrack.id, { solo: !isSolo });
            }
          }}
        >
          S
        </button>
      </Tooltip>

      <Tooltip
        title={devices.length > 0 ? `Inspect ${label} FX` : `Add ${defaultFxKind === 'reverb' ? 'Reverb' : 'Delay'} to ${label}`}
        description={
          devices.length > 0
            ? `Inspect, edit, bypass, or delete ${devices.length} FX on ${label}`
            : `Insert a ${defaultFxKind === 'reverb' ? 'Hall Reverb' : 'Tempo Delay'} on ${label} return`
        }
      >
        <button
          type="button"
          className={`wb-btn-xs ${inspecting || devices.length > 0 ? 'is-cyan' : ''}`}
          aria-expanded={inspecting}
          onClick={() => {
            if (devices.length === 0) {
              if (isFixed) {
                addAuxReturnDevice(entry.id, defaultFxKind);
                syncFixedAux();
              } else if (dynTrack) {
                addTrackDevice(dynTrack.id, defaultFxKind);
              }
            }
            onToggleInspect();
          }}
        >
          {devices.length > 0 ? (
            <>
              <SlidersHorizontal size={9} />
              <span>{activeCount}/{devices.length}FX</span>
            </>
          ) : (
            <>
              <Plus size={9} />
              <span>{defaultFxShort}</span>
            </>
          )}
        </button>
      </Tooltip>

      {inspecting && (
        <div className="wb-aux-inspector" onClick={(e) => e.stopPropagation()}>
          <div className="wb-aux-slot-row">
            <span className="wb-aux-slot-name">PAN {formatPan(panVal)}</span>
            <div
              className="wb-color-slider is-slim wb-aux-slider"
              style={{ '--band-color': color } as React.CSSProperties}
            >
              <div
                className="wb-color-slider-fill"
                style={{ width: `${Math.max(0, Math.min(100, ((panVal + 1) / 2) * 100))}%` }}
              />
              <input
                type="range"
                aria-label={`${label} return pan`}
                min={-1}
                max={1}
                step={0.02}
                value={panVal}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (isFixed) {
                    updateAuxReturn(entry.id, { pan: v });
                    syncFixedAux();
                  } else if (dynTrack) {
                    updateTrackMixer(dynTrack.id, { pan: v });
                  }
                }}
                onDoubleClick={() => {
                  if (isFixed) {
                    updateAuxReturn(entry.id, { pan: 0 });
                    syncFixedAux();
                  } else if (dynTrack) {
                    updateTrackMixer(dynTrack.id, { pan: 0 });
                  }
                }}
              />
            </div>
            <div className="wb-aux-slot-actions">
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => {
                  if (isFixed) {
                    addAuxReturnDevice(entry.id, 'reverb');
                    syncFixedAux();
                  } else if (dynTrack) {
                    addTrackDevice(dynTrack.id, 'reverb');
                  }
                }}
              >
                +REV
              </button>
              <button
                type="button"
                className="wb-btn-xs"
                onClick={() => {
                  if (isFixed) {
                    addAuxReturnDevice(entry.id, 'delay');
                    syncFixedAux();
                  } else if (dynTrack) {
                    addTrackDevice(dynTrack.id, 'delay');
                  }
                }}
              >
                +DLY
              </button>
              {!isFixed && dynTrack && onOpenFx && (
                <button
                  type="button"
                  className="wb-btn-xs is-cyan"
                  aria-label={`Open ${label} FX rack`}
                  onClick={() => onOpenFx(dynTrack.id)}
                >
                  RACK
                </button>
              )}
            </div>
          </div>

          {devices.map((dev) => {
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
                    if (isFixed) {
                      updateAuxReturnDevice(entry.id, dev.id, { enabled: true, bypassed: isOn });
                      syncFixedAux();
                    } else if (dynTrack) {
                      updateTrackDevice(dynTrack.id, dev.id, { enabled: true, bypassed: isOn });
                    }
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
                      const val = parseFloat(e.target.value);
                      if (isFixed) {
                        updateAuxReturnDevice(entry.id, dev.id, {
                          enabled: true,
                          bypassed: false,
                          params: { [spec.key]: val },
                        });
                        syncFixedAux();
                      } else if (dynTrack) {
                        updateTrackDevice(dynTrack.id, dev.id, {
                          enabled: true,
                          bypassed: false,
                          params: { ...(dev.params ?? {}), [spec.key]: val },
                        });
                      }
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
                      if (isFixed) {
                        removeAuxReturnDevice(entry.id, dev.id);
                        syncFixedAux();
                      } else if (dynTrack) {
                        removeTrackDevice(dynTrack.id, dev.id);
                      }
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
  inspectAuxId: string | null;
  onToggleInspectAux: (auxId: string) => void;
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
  const auxBuses = useDawStore((s) => s.auxBuses);
  const vcaState = useDawStore((s) => s.vcaGroups);
  const setVcaGroups = useDawStore((s) => s.setVcaGroups);
  const setVcaGain = useDawStore((s) => s.setVcaGain);
  const setVcaMute = useDawStore((s) => s.setVcaMute);
  const setVcaSolo = useDawStore((s) => s.setVcaSolo);
  const [vcaPage, setVcaPage] = useState(0);
  const [auxPage, setAuxPage] = useState(0);

  const auxEntries = useMemo(
    () => collectActiveAuxReturns(tracks, auxBuses),
    [tracks, auxBuses],
  );
  const inspectedEntry = useMemo(
    () => (inspectAuxId ? auxEntries.find((e) => e.id === inspectAuxId) ?? null : null),
    [auxEntries, inspectAuxId],
  );
  const auxPageCount = Math.max(1, Math.ceil(auxEntries.length / AUX_RETURNS_PER_PAGE));
  const safeAuxPage = Math.max(0, Math.min(auxPage, auxPageCount - 1));
  const visibleAuxEntries = useMemo(
    () =>
      inspectedEntry
        ? [inspectedEntry]
        : auxEntries.slice(
            safeAuxPage * AUX_RETURNS_PER_PAGE,
            (safeAuxPage + 1) * AUX_RETURNS_PER_PAGE,
          ),
    [auxEntries, inspectedEntry, safeAuxPage],
  );

  const activeVcaCount = Math.max(4, Math.min(MAX_VCA_COUNT, vcaState.length));
  const vcaPageCount = Math.max(1, Math.ceil(activeVcaCount / VCAS_PER_PAGE));
  const safeVcaPage = Math.max(0, Math.min(vcaPage, vcaPageCount - 1));
  const visibleVcaIndices = useMemo(() => {
    const start = safeVcaPage * VCAS_PER_PAGE;
    const end = Math.min(activeVcaCount, start + VCAS_PER_PAGE);
    const out: number[] = [];
    for (let i = start; i < end; i++) out.push(i);
    return out;
  }, [safeVcaPage, activeVcaCount]);

  const handleAddVca = () => {
    if (activeVcaCount >= MAX_VCA_COUNT) return;
    const base = Array.from({ length: activeVcaCount }, (_, idx) => {
      const found = vcaState.find((v) => v.index === idx) ?? vcaState[idx];
      return found
        ? { ...found, index: idx }
        : { index: idx, name: `VCA ${idx + 1}`, gain: 1, muted: false, solo: false };
    });
    const nextIdx = base.length;
    setVcaGroups([
      ...base,
      { index: nextIdx, name: `VCA ${nextIdx + 1}`, gain: 1, muted: false, solo: false },
    ]);
    setVcaPage(Math.floor(nextIdx / VCAS_PER_PAGE));
  };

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
      {!inspectedEntry &&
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

      {!inspectedEntry && auxPageCount > 1 && (
        <div className="wb-aux-bank-bar" aria-label="Aux return bank selector">
          <span className="wb-aux-badge">{formatAuxBankRange(visibleAuxEntries)}</span>
          <div className="wb-aux-slot-actions">
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Previous aux returns page"
              disabled={safeAuxPage <= 0}
              onClick={() => setAuxPage((p) => Math.max(0, p - 1))}
            >
              <ChevronLeft size={9} />
            </button>
            <span className="wb-aux-db">
              {safeAuxPage + 1}/{auxPageCount}
            </span>
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Next aux returns page"
              disabled={safeAuxPage >= auxPageCount - 1}
              onClick={() => setAuxPage((p) => Math.min(auxPageCount - 1, p + 1))}
            >
              <ChevronRight size={9} />
            </button>
          </div>
        </div>
      )}

      {visibleAuxEntries.map((entry) => (
        <AuxReturnMiniStrip
          key={entry.id}
          entry={entry}
          inspecting={inspectedEntry?.id === entry.id}
          onToggleInspect={() => onToggleInspectAux(entry.id)}
          onOpenFx={onOpenFx}
        />
      ))}

      {!inspectedEntry && (
        <div className="wb-group-strip wb-vca-strip" aria-label={`VCA Masters 1 to ${activeVcaCount}`}>
          <div className="wb-group-strip-head wb-vca-head">
            <span className="wb-aux-badge">
              VCA {safeVcaPage * VCAS_PER_PAGE + 1}–{Math.min(activeVcaCount, (safeVcaPage + 1) * VCAS_PER_PAGE)}
            </span>
            <div className="wb-aux-slot-actions">
              {vcaPageCount > 1 && (
                <>
                  <button
                    type="button"
                    className="wb-btn-xs"
                    aria-label="Previous VCA page"
                    disabled={safeVcaPage <= 0}
                    onClick={() => setVcaPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={9} />
                  </button>
                  <span className="wb-aux-db">
                    {safeVcaPage + 1}/{vcaPageCount}
                  </span>
                  <button
                    type="button"
                    className="wb-btn-xs"
                    aria-label="Next VCA page"
                    disabled={safeVcaPage >= vcaPageCount - 1}
                    onClick={() => setVcaPage((p) => Math.min(vcaPageCount - 1, p + 1))}
                  >
                    <ChevronRight size={9} />
                  </button>
                </>
              )}
              {activeVcaCount < MAX_VCA_COUNT && (
                <Tooltip title={`Add VCA ${activeVcaCount + 1}`} description="Expand VCA masters up to 16 groups">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    aria-label="Add VCA group"
                    onClick={handleAddVca}
                  >
                    <Plus size={9} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
          <div className="wb-vca-grid">
            {visibleVcaIndices.map((vIdx) => {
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
              const pct = Math.max(0, Math.min(100, (vca.gain / 2.5) * 100));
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
                      max={2.5}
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
  inspectAuxId: string | null;
  onToggleInspectAux: (auxId: string) => void;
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
  const dimSolo = useDawStore((s) => s.dimSolo);
  const setDimSolo = useDawStore((s) => s.setDimSolo);
  const setVcaGain = useDawStore((s) => s.setVcaGain);
  const auxBuses = useDawStore((s) => s.auxBuses);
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
  const getSendTapForAux = (auxIdx: number): NonNullable<SendSlot['tap']> =>
    extraSends.find((s) => s.auxIdx === auxIdx)?.tap ?? 'post-fader';

  const sendATap = getSendTapForAux(0);
  const sendBTap = getSendTapForAux(1);
  const scKeyTrack = useMemo(
    () => (targetBus.sidechainSource ? allTracks.find((t) => t.id === targetBus.sidechainSource) ?? null : null),
    [allTracks, targetBus.sidechainSource],
  );

  const handleAssignVca = (rawVal: string) => {
    if (!targetTrack) return;
    const vcaIndex = rawVal === '' ? null : Number(rawVal);
    if (vcaIndex !== null && vcaIndex >= vcaGroups.length) {
      setVcaGain(vcaIndex, 1);
    }
    updateTrackBus(targetTrack.id, { vcaIndex });
    dawEngine.setTrackVca(targetTrack.id, vcaIndex);
  };

  const handleToggleSoloSafe = () => {
    if (!targetTrack) return;
    const next = !targetBus.soloSafe;
    updateTrackBus(targetTrack.id, { soloSafe: next });
    dawEngine.setTrackSoloSafe(targetTrack.id, next);
  };

  const handleToggleSmartSolo = () => {
    const next = !dimSolo;
    setDimSolo(next);
    dawEngine.setDimSolo(next);
    if (next && targetTrack) {
      const outBus = targetBus.outBus || 'master';
      if (outBus !== 'master') {
        const grpTrack = allTracks.find((t) => t.id === outBus);
        if (grpTrack && !grpTrack.bus?.soloSafe) {
          updateTrackBus(grpTrack.id, { soloSafe: true });
          dawEngine.setTrackSoloSafe(grpTrack.id, true);
        }
      }
    }
  };

  const handleCycleSlotTap = (auxIdx: number) => {
    if (!targetTrack) return;
    const curTap = getSendTapForAux(auxIdx);
    const idx = SEND_TAPS.findIndex((t) => t.id === curTap);
    const nextTap = SEND_TAPS[(idx + 1) % SEND_TAPS.length].id;
    const baseSends: SendSlot[] = extraSends.map((s) => ({
      ...s,
      gain: s.auxIdx === 0 ? targetBus.sendA : s.auxIdx === 1 ? targetBus.sendB : s.gain,
    }));
    if (!baseSends.some((s) => s.auxIdx === 0)) {
      baseSends.push({ auxIdx: 0, gain: targetBus.sendA, tap: sendATap });
    }
    if (!baseSends.some((s) => s.auxIdx === 1)) {
      baseSends.push({ auxIdx: 1, gain: targetBus.sendB, tap: sendBTap });
    }
    const exists = baseSends.some((s) => s.auxIdx === auxIdx);
    const nextSends: SendSlot[] = exists
      ? baseSends.map((s) => (s.auxIdx === auxIdx ? { ...s, tap: nextTap } : s))
      : [...baseSends, { auxIdx, gain: 0.25, tap: nextTap }];
    updateTrackBus(targetTrack.id, { sends: nextSends });
    const changed = nextSends.find((s) => s.auxIdx === auxIdx);
    if (changed) dawEngine.setTrackSend(targetTrack.id, changed);
  };

  const handleUpdatePrimarySend = (auxIdx: 0 | 1, gain: number) => {
    if (!targetTrack) return;
    const key = auxIdx === 0 ? 'sendA' : 'sendB';
    if (targetAutoMode === 'read' && getActiveSectionSelection(selection, duration)) {
      applyScopedTrackParam(targetTrack.id, key, gain);
      return;
    }
    const existingSlot = extraSends.find((s) => s.auxIdx === auxIdx);
    const nextSlot: SendSlot = existingSlot
      ? { ...existingSlot, gain }
      : { auxIdx, gain, tap: 'post-fader' };
    const nextSends = existingSlot
      ? extraSends.map((s) => (s.auxIdx === auxIdx ? nextSlot : s))
      : [...extraSends, nextSlot];
    updateTrackBus(targetTrack.id, {
      [key]: gain,
      sends: nextSends,
    });
    dawEngine.setTrackSend(targetTrack.id, nextSlot);
    recordBusAuto(key, gain);
  };

  const handleAddDynamicAux = (explicitIdx?: number) => {
    if (!targetTrack) return;
    const used = new Set(extraSends.map((s) => s.auxIdx));
    let nextIdx = explicitIdx !== undefined ? explicitIdx : 2;
    if (explicitIdx === undefined) {
      while (used.has(nextIdx) && nextIdx < 16) nextIdx += 1;
    }
    if (nextIdx < 2 || nextIdx >= 16 || used.has(nextIdx)) return;
    const auxTrack = ensureDynamicAuxTrack(nextIdx);
    if (auxTrack.id === targetTrack.id) return;
    const slot: SendSlot = { auxIdx: nextIdx, gain: 0.25, tap: 'post-fader', followPan: true };
    const updatedSends = [...extraSends, slot];
    updateTrackBus(targetTrack.id, { sends: updatedSends });
    dawEngine.setAuxBus(nextIdx, auxTrack.id);
    dawEngine.setTrackSend(targetTrack.id, slot);
    const sortedDyn = updatedSends.filter((s) => s.auxIdx >= 2).sort((a, b) => a.auxIdx - b.auxIdx);
    const pos = sortedDyn.findIndex((s) => s.auxIdx === nextIdx);
    if (pos >= 0) setAuxBankPage(Math.floor(pos / AUX_SENDS_PER_BANK));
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

              <Tooltip title="VCA Group" description="Assign channel to VCA Master 1–16">
                <select
                  className="wb-route-select"
                  aria-label={`${targetTrack.name} VCA group`}
                  value={targetBus.vcaIndex === null || targetBus.vcaIndex === undefined ? '' : String(targetBus.vcaIndex)}
                  onChange={(e) => handleAssignVca(e.target.value)}
                >
                  <option value="">VCA: OFF</option>
                  {ALL_VCA_INDICES.map((vIdx) => {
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
                <Tooltip
                  title="Smart Solo"
                  description="Dim non-soloed tracks (-12 dB) while preserving routed group buses and aux returns"
                >
                  <button
                    type="button"
                    className={`wb-btn-xs ${dimSolo ? 'is-cyan' : ''}`}
                    aria-pressed={dimSolo}
                    aria-label="Smart Solo"
                    onClick={handleToggleSmartSolo}
                  >
                    SMART SOLO
                  </button>
                </Tooltip>
                <Tooltip title="Add Aux Send (up to 16)" description="Add next dynamic Aux bus (Aux 3–16) on this channel">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    disabled={dynamicSends.length >= 14}
                    onClick={() => handleAddDynamicAux()}
                  >
                    +AUX
                  </button>
                </Tooltip>
                {dynamicSends.length < 14 && (
                  <Tooltip title="Pick Specific Aux Bus (Aux 3–16)" description="Route directly to any specific Aux bus 3 through 16">
                    <select
                      className="wb-mini-select"
                      aria-label="Pick Aux bus 3 to 16"
                      value=""
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isInteger(val) && val >= 2 && val < 16) {
                          handleAddDynamicAux(val);
                        }
                      }}
                    >
                      <option value="">AUX {dynamicSends.length + 2}/16</option>
                      {Array.from({ length: 14 }, (_, i) => i + 2)
                        .filter((idx) => !extraSends.some((s) => s.auxIdx === idx))
                        .map((idx) => (
                          <option key={idx} value={idx}>
                            Aux {idx + 1}
                          </option>
                        ))}
                    </select>
                  </Tooltip>
                )}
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
                title={`Send A / Aux 1 (${Math.round(targetBus.sendA * 100)}%)`}
                description="Send signal to Aux 1 return · Double-click to zero"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>AUX 1</span>
                    <button
                      type="button"
                      className="wb-preset-pill"
                      aria-label={`${targetTrack.name} Aux 1 send tap`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCycleSlotTap(0);
                      }}
                    >
                      {SEND_TAPS.find((t) => t.id === sendATap)?.label ?? 'POST'}
                    </button>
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
                title={`Send B / Aux 2 (${Math.round(targetBus.sendB * 100)}%)`}
                description="Send signal to Aux 2 return · Double-click to zero"
              >
                <div className="wb-routing-slider">
                  <div className="wb-routing-slider-head">
                    <span>AUX 2</span>
                    <button
                      type="button"
                      className="wb-preset-pill"
                      aria-label={`${targetTrack.name} Aux 2 send tap`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCycleSlotTap(1);
                      }}
                    >
                      {SEND_TAPS.find((t) => t.id === sendBTap)?.label ?? 'POST'}
                    </button>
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
                    const slotTap = slot.tap ?? 'post-fader';
                    const auxTrackId = auxBuses[slot.auxIdx] ?? `aux-${slot.auxIdx}`;
                    return (
                      <div key={slot.auxIdx} className="wb-routing-extra-item">
                        <span className="wb-routing-extra-lbl">AUX {slot.auxIdx + 1}</span>
                        <button
                          type="button"
                          className="wb-preset-pill"
                          aria-label={`${targetTrack.name} Aux ${slot.auxIdx + 1} tap`}
                          onClick={() => handleCycleSlotTap(slot.auxIdx)}
                        >
                          {SEND_TAPS.find((t) => t.id === slotTap)?.label ?? 'POST'}
                        </button>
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
                        <button
                          type="button"
                          className="wb-btn-xs"
                          aria-label={`Open Aux ${slot.auxIdx + 1} FX`}
                          onClick={() => onOpenFx(auxTrackId)}
                        >
                          FX
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {scKeyTrack && (
              <SidechainDuckCanvas
                targetTrackId={targetTrack.id}
                keyTrackId={scKeyTrack.id}
                keyLabel={formatTrackBadgeCode(scKeyTrack)}
              />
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
  const controlRoom = useDawStore((s) => s.controlRoom);
  const setControlRoom = useDawStore((s) => s.setControlRoom);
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
            title={controlRoom.dim ? 'Disable Dim' : 'Dim Master (-12 dB)'}
            description="Temporarily lower monitoring output by 12 dB"
          >
            <button
              type="button"
              className={`wb-msr-btn ${controlRoom.dim ? 'm-on' : ''}`}
              aria-pressed={Boolean(controlRoom.dim)}
              aria-label="Dim Master (-12 dB)"
              onClick={(e) => {
                e.stopPropagation();
                setControlRoom({ dim: !controlRoom.dim });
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
  const auxBuses = useDawStore((s) => s.auxBuses);

  const selectChannel = (trackId: string) => {
    setSelectedTrackId(trackId);
    onSelectTrack?.(trackId);
  };

  const [bankPage, setBankPage] = useState(0);
  const [inspectAuxId, setInspectAuxId] = useState<string | null>(null);
  const [mobileAuxPage, setMobileAuxPage] = useState(0);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const mobileAuxEntries = useMemo(
    () => collectActiveAuxReturns(tracks, auxBuses),
    [tracks, auxBuses],
  );
  const mobileInspectedAux = useMemo(
    () => (inspectAuxId ? mobileAuxEntries.find((e) => e.id === inspectAuxId) ?? null : null),
    [mobileAuxEntries, inspectAuxId],
  );
  const mobileAuxPageCount = Math.max(1, Math.ceil(mobileAuxEntries.length / AUX_RETURNS_PER_PAGE));
  const safeMobileAuxPage = Math.max(0, Math.min(mobileAuxPage, mobileAuxPageCount - 1));
  const visibleMobileAuxEntries = useMemo(
    () =>
      mobileInspectedAux
        ? [mobileInspectedAux]
        : mobileAuxEntries.slice(
            safeMobileAuxPage * AUX_RETURNS_PER_PAGE,
            (safeMobileAuxPage + 1) * AUX_RETURNS_PER_PAGE,
          ),
    [mobileAuxEntries, mobileInspectedAux, safeMobileAuxPage],
  );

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
                {!mobileInspectedAux && mobileAuxPageCount > 1 && (
                  <div className="wb-aux-bank-bar" aria-label="Aux return bank selector">
                    <span className="wb-aux-badge">{formatAuxBankRange(visibleMobileAuxEntries)}</span>
                    <div className="wb-aux-slot-actions">
                      <button
                        type="button"
                        className="wb-btn-xs"
                        aria-label="Previous aux returns page"
                        disabled={safeMobileAuxPage <= 0}
                        onClick={() => setMobileAuxPage((p) => Math.max(0, p - 1))}
                      >
                        <ChevronLeft size={10} />
                      </button>
                      <span className="wb-aux-db">
                        {safeMobileAuxPage + 1}/{mobileAuxPageCount}
                      </span>
                      <button
                        type="button"
                        className="wb-btn-xs"
                        aria-label="Next aux returns page"
                        disabled={safeMobileAuxPage >= mobileAuxPageCount - 1}
                        onClick={() => setMobileAuxPage((p) => Math.min(mobileAuxPageCount - 1, p + 1))}
                      >
                        <ChevronRight size={10} />
                      </button>
                    </div>
                  </div>
                )}
                {visibleMobileAuxEntries.map((entry) => (
                  <AuxReturnMiniStrip
                    key={entry.id}
                    entry={entry}
                    compact
                    inspecting={mobileInspectedAux?.id === entry.id}
                    onToggleInspect={() => setInspectAuxId((cur) => (cur === entry.id ? null : entry.id))}
                    onOpenFx={(tid) => {
                      closeChannelSheet();
                      onOpenTrackFx?.(tid);
                    }}
                  />
                ))}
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
