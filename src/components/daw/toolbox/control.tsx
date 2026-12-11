import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Headphones, Mic, Upload, Volume2, VolumeX } from 'lucide-react';
import { dawEngine, measureLoudness } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { useDawStore } from '@/lib/daw/store';
import type { ControlRoomCalBand, ControlRoomState, MonitorCheckMode } from '@/lib/daw/types';
import { Tooltip } from '@/components/ui/tooltip';
import { colorAlpha, readPluginPalette } from '@/components/daw/theme';

interface CalPreset {
  id: string;
  label: string;
  bands: readonly ControlRoomCalBand[];
}

const CAL_PRESETS: readonly CalPreset[] = [
  {
    id: 'flat',
    label: 'Flat',
    bands: [
      { band: 0, freq: 80, gainDb: 0, q: 0.7 },
      { band: 1, freq: 2500, gainDb: 0, q: 1.0 },
      { band: 2, freq: 10000, gainDb: 0, q: 0.8 },
    ],
  },
  {
    id: 'open-back',
    label: 'Open HP',
    bands: [
      { band: 0, freq: 55, gainDb: 2.8, q: 0.75 },
      { band: 1, freq: 3200, gainDb: -1.5, q: 1.4 },
      { band: 2, freq: 9500, gainDb: -1.8, q: 1.1 },
    ],
  },
  {
    id: 'closed-back',
    label: 'Closed HP',
    bands: [
      { band: 0, freq: 120, gainDb: -2.4, q: 1.1 },
      { band: 1, freq: 4200, gainDb: 1.4, q: 1.2 },
      { band: 2, freq: 8500, gainDb: -2.2, q: 1.4 },
    ],
  },
  {
    id: 'nearfield',
    label: 'Nearfield',
    bands: [
      { band: 0, freq: 95, gainDb: -1.6, q: 1.0 },
      { band: 1, freq: 1800, gainDb: 0.8, q: 1.1 },
      { band: 2, freq: 12000, gainDb: 0.6, q: 0.7 },
    ],
  },
  {
    id: 'phone',
    label: 'Phone',
    bands: [
      { band: 0, freq: 280, gainDb: -12, q: 0.7 },
      { band: 1, freq: 2200, gainDb: 3.5, q: 1.0 },
      { band: 2, freq: 7000, gainDb: -9, q: 0.8 },
    ],
  },
];

const CHECK_MODES: ReadonlyArray<{ id: MonitorCheckMode; label: string; desc: string }> = [
  { id: 'stereo', label: 'ST', desc: 'Full stereo monitoring' },
  { id: 'mono', label: 'MONO', desc: 'Sum L+R to check mono compatibility' },
  { id: 'sides', label: 'SIDES', desc: 'Audition stereo difference (L−R) only' },
  { id: 'phone', label: 'PHONE', desc: 'Phone speaker midrange translation check' },
  { id: 'small', label: 'SMALL', desc: 'Compact cube monitor translation check' },
  { id: 'sub', label: 'SUB', desc: 'Low-end sub-bass focus below 120 Hz' },
];

function formatMeterVal(val: number, floor: number): string {
  if (!Number.isFinite(val) || val <= floor) return '--';
  return `${val > 0 ? '+' : ''}${val.toFixed(1)}`;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface Projection {
  silent: boolean;
  points: Array<{ x: number; y: number }>;
}

/**
 * Projects real interleaved stereo `(L, R)` PCM sample pairs onto a 45° Mid-Side goniometer:
 * - Silence (`max(|L|, |R|) < 1e-5`) -> `silent: true`, empty trace (renders centered idle dot).
 * - Pure mono (`L === R`) -> `x === cx`, vertical M-axis trace.
 * - Pure anti-phase (`L === -R`) -> `y === cy`, horizontal S-axis trace.
 * - Stereo -> true L/R Lissajous phase cloud.
 */
export function projectGoniometerPoints(
  xyPairs: Float32Array | readonly number[] | null | undefined,
  cx: number,
  cy: number,
  radius: number,
): Projection {
  if (!xyPairs || xyPairs.length < 2) {
    return { silent: true, points: [] };
  }
  const pairCount = Math.floor(xyPairs.length / 2);
  let maxAbs = 0;
  for (let i = 0; i < pairCount * 2; i++) {
    const v = xyPairs[i];
    if (Number.isFinite(v)) {
      const a = Math.abs(v);
      if (a > maxAbs) maxAbs = a;
    }
  }
  if (maxAbs < 1e-5) {
    return { silent: true, points: [] };
  }
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < pairCount; i++) {
    const rawL = xyPairs[i * 2];
    const rawR = xyPairs[i * 2 + 1];
    const l = Number.isFinite(rawL) ? rawL : 0;
    const r = Number.isFinite(rawR) ? rawR : 0;
    const side = clamp((r - l) * 0.5, -1, 1);
    const mid = clamp((l + r) * 0.5, -1, 1);
    points.push({
      x: cx + side * radius,
      y: cy - mid * radius,
    });
  }
  return { silent: false, points };
}

export const GoniometerCanvas: React.FC<{ corr: number; xyPairs: Float32Array | null }> = ({
  corr,
  xyPairs,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trailRef = useRef<Array<Array<{ x: number; y: number }>>>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const cssW = Math.max(120, Math.round(canvas.clientWidth || 180));
    const cssH = Math.max(68, Math.round(canvas.clientHeight || 88));
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const pal = readPluginPalette();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = pal.surface0;
    ctx.fillRect(0, 0, cssW, cssH);

    const cx = cssW * 0.5;
    const cy = cssH * 0.52;
    const r = Math.max(18, Math.min(cssW * 0.38, cssH * 0.42));

    // Concentric guide ring + L/R 45° axes
    ctx.strokeStyle = colorAlpha(pal.borderHi, 0.75);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    const diag = r * Math.SQRT1_2;
    ctx.strokeStyle = colorAlpha(pal.inkMuted, 0.35);
    ctx.beginPath();
    ctx.moveTo(cx - diag, cy - diag);
    ctx.lineTo(cx + diag, cy + diag);
    ctx.moveTo(cx + diag, cy - diag);
    ctx.lineTo(cx - diag, cy + diag);
    ctx.moveTo(cx, cy - r);
    ctx.lineTo(cx, cy + r);
    ctx.stroke();

    // Axis labels (L / M / R)
    ctx.font = '700 9px monospace';
    ctx.fillStyle = pal.inkSec;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('M', cx, Math.max(7, cy - r - 6));
    ctx.fillText('L', Math.max(8, cx - r - 8), cy);
    ctx.fillText('R', Math.min(cssW - 8, cx + r + 8), cy);

    // Live stereo XY Lissajous trace driven exclusively by real DSP (L, R) PCM pairs
    const projected = projectGoniometerPoints(xyPairs, cx, cy, r);
    const traceColor = corr < 0 ? pal.amber : pal.primary;

    if (projected.silent || projected.points.length === 0) {
      trailRef.current = [];
      ctx.fillStyle = colorAlpha(pal.inkSec, 0.7);
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    const trail = trailRef.current;
    trail.push(projected.points);
    if (trail.length > 4) trail.shift();

    ctx.lineWidth = 1.25;
    for (let f = 0; f < trail.length; f++) {
      const pts = trail[f];
      const alpha = 0.22 + ((f + 1) / trail.length) * 0.72;
      ctx.strokeStyle = colorAlpha(traceColor, alpha);
      ctx.fillStyle = colorAlpha(traceColor, alpha);
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();
      if (f === trail.length - 1) {
        for (let i = 0; i < pts.length; i++) {
          ctx.fillRect(pts[i].x - 0.75, pts[i].y - 0.75, 1.5, 1.5);
        }
      }
    }
    ctx.restore();
  }, [corr, xyPairs]);

  return (
    <canvas
      ref={canvasRef}
      width={180}
      height={88}
      className="wb-cr-scope-canvas"
      aria-label="Stereo goniometer vectorscope"
    />
  );
};

export interface ControlRoomProps {
  mobile?: boolean;
}

export const ControlRoom: React.FC<ControlRoomProps> = ({ mobile = false }) => {
  const tracks = useDawStore((s) => s.tracks);
  const monitor = useDawStore((s) => s.controlRoom);
  const setControlRoom = useDawStore((s) => s.setControlRoom);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const calId = monitor.calId ?? 'flat';
  const refLabel = monitor.refLabel ?? '';
  const refLufsNote = monitor.refLufsNote ?? '';
  const [loadingRef, setLoadingRef] = useState<boolean>(false);
  const [meter, setMeter] = useState<{
    mom: number;
    short: number;
    int: number;
    lra: number;
    tp: number;
    corr: number;
    xyPairs: Float32Array | null;
  }>({
    mom: -70,
    short: -70,
    int: -70,
    lra: 0,
    tp: -96,
    corr: 1,
    xyPairs: null,
  });

  useEffect(() => {
    let lastTs = 0;
    const unsub = dawEngine.subscribeTelemetry((frame) => {
      const now = performance.now();
      if (now - lastTs < 50) return;
      lastTs = now;
      setMeter({
        mom: frame.lufsMomentary,
        short: frame.lufsShortTerm,
        int: frame.lufsIntegrated,
        lra: frame.lra,
        tp: frame.truePeakMax,
        corr:
          typeof frame.correlation === 'number' && Number.isFinite(frame.correlation)
            ? frame.correlation
            : Number.isFinite(frame.phase)
              ? frame.phase
              : 1,
        xyPairs: frame.xyPairs && frame.xyPairs.length >= 2 ? new Float32Array(frame.xyPairs) : null,
      });
    });
    return unsub;
  }, []);

  const loadedTrackClips = useMemo(() => {
    const out: Array<{ key: string; trackId: string; clipId: string; name: string }> = [];
    for (const t of tracks) {
      if (t.id === 'master') continue;
      for (const c of t.clips) {
        if (c.url) {
          out.push({ key: `${t.id}:${c.id}`, trackId: t.id, clipId: c.id, name: `${t.name} · ${c.name}` });
        }
      }
    }
    return out;
  }, [tracks]);

  const commitMonitor = useCallback(
    (patch: Partial<ControlRoomState>) => {
      setControlRoom(patch);
    },
    [setControlRoom],
  );

  const computeAutoMatchGainDb = useCallback(
    async (buf: AudioBuffer): Promise<{ gainDb: number; refLufs: number } | null> => {
      try {
        const ch0 = buf.getChannelData(0);
        const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
        const measured = await measureLoudness([ch0, ch1], buf.sampleRate || 48000);
        if (!Number.isFinite(measured.lufsIntegrated) || measured.lufsIntegrated <= -65) {
          return null;
        }
        const liveTarget = meter.int > -65 ? meter.int : -14;
        const deltaDb = clamp(Number((liveTarget - measured.lufsIntegrated).toFixed(1)), -24, 6);
        return { gainDb: deltaDb, refLufs: measured.lufsIntegrated };
      } catch (err) {
        console.warn('[ControlRoom] auto-LUFS measurement failed:', err);
        return null;
      }
    },
    [meter.int],
  );

  const handleSelectCheckMode = useCallback(
    (mode: MonitorCheckMode) => {
      commitMonitor({ checkMode: mode });
    },
    [commitMonitor],
  );

  const handleDimToggle = useCallback(() => {
    setControlRoom({ dim: !useDawStore.getState().controlRoom.dim });
  }, [setControlRoom]);

  const handleCalPreset = useCallback(
    (preset: CalPreset) => {
      setControlRoom({
        calId: preset.id,
        calBands: preset.bands.map((b) => ({ ...b })),
      });
    },
    [setControlRoom],
  );

  const handleTalkbackToggle = useCallback(() => {
    setControlRoom({ talkbackDim: !useDawStore.getState().controlRoom.talkbackDim });
  }, [setControlRoom]);

  const handleMuteToggle = useCallback(() => {
    setControlRoom({ muted: !useDawStore.getState().controlRoom.muted });
  }, [setControlRoom]);

  const handleRefFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      setLoadingRef(true);
      try {
        const ab = await file.arrayBuffer();
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        try {
          const decoded = await ctx.decodeAudioData(ab.slice(0));
          const meta = dspHost.uploadClip('control-room:ref', file.name, decoded);
          const matched = await computeAutoMatchGainDb(decoded);
          commitMonitor({
            refClipId: meta.clipId,
            refActive: true,
            refLabel: file.name,
            refLufsNote: matched ? `${matched.refLufs.toFixed(1)} LUFS` : '',
            ...(matched ? { refGainDb: matched.gainDb } : {}),
          });
        } finally {
          await ctx.close().catch((err) => console.warn('[ControlRoom] decode context close failed:', err));
        }
      } catch (err) {
        console.warn('[ControlRoom] reference audio load failed:', err);
      } finally {
        setLoadingRef(false);
      }
    },
    [commitMonitor, computeAutoMatchGainDb],
  );

  const handleRefTrackSelect = useCallback(
    async (clipKey: string) => {
      if (!clipKey) {
        commitMonitor({
          refClipId: -1,
          refActive: false,
          refGainDb: 0,
          refLabel: '',
          refLufsNote: '',
        });
        return;
      }
      const found = loadedTrackClips.find((c) => c.key === clipKey);
      const clipBuf = found ? dawEngine.getClipAudioBuffer(found.trackId, found.clipId) : null;
      if (clipBuf && found) {
        const meta = dspHost.uploadClip('control-room:ref', found.name, clipBuf);
        const matched = await computeAutoMatchGainDb(clipBuf);
        commitMonitor({
          refClipId: meta.clipId,
          refActive: true,
          refLabel: found.name,
          refLufsNote: matched ? `${matched.refLufs.toFixed(1)} LUFS` : '',
          ...(matched ? { refGainDb: matched.gainDb } : {}),
        });
      }
    },
    [commitMonitor, computeAutoMatchGainDb, loadedTrackClips],
  );

  const corrNorm = clamp((meter.corr + 1) * 0.5, 0, 1);
  const corrLeftPct = meter.corr >= 0 ? 50 : corrNorm * 100;
  const corrWidthPct = Math.abs(meter.corr) * 50;

  return (
    <div className={`wb-cr-panel ${mobile ? 'is-mobile' : ''}`} role="region" aria-label="Control Room">
      <input
        ref={fileRef}
        type="file"
        accept="audio/*"
        className="wb-hidden-input"
        aria-label="Load reference track"
        onChange={handleRefFileChange}
      />

      <div className="wb-cr-grid">
        {/* Left Column: Live Goniometer + Phase Correlation + Bypass on Bounce Badge */}
        {!mobile && (
          <div className="wb-cr-scope-card">
            <div className="wb-cr-scope-head">
              <span>STEREO FIELD</span>
              <span className="wb-cr-bypass-pill" title="Monitor checks and calibration are bypassed on export">
                BYPASS ON BOUNCE
              </span>
            </div>
            <GoniometerCanvas corr={meter.corr} xyPairs={meter.xyPairs} />
            <div className="wb-cr-corr-row" aria-label="Stereo phase correlation">
              <span>−1</span>
              <div className="wb-cr-corr-track">
                <span
                  className="wb-cr-corr-fill"
                  style={{ left: `${corrLeftPct}%`, width: `${Math.max(4, corrWidthPct)}%` }}
                />
              </div>
              <span>+1 ({meter.corr >= 0 ? '+' : ''}{meter.corr.toFixed(2)})</span>
            </div>
          </div>
        )}

        {/* Right Column: Structured 5-Card ITU-R Readout + 6 Check Modes + DIM/TB/MUTE + Ref A/B + HP Cal */}
        <div className="wb-cr-right">
          {/* Structured ITU-R Loudness & True-Peak Cards */}
          <div className="wb-cr-meters-grid" aria-label="Loudness meters">
            <div className="wb-cr-meter-card">
              <span className="wb-cr-meter-lbl">MOM</span>
              <span className="wb-cr-meter-val">{formatMeterVal(meter.mom, -68)} LUFS</span>
            </div>
            <div className="wb-cr-meter-card">
              <span className="wb-cr-meter-lbl">SHORT</span>
              <span className="wb-cr-meter-val">{formatMeterVal(meter.short, -68)} LUFS</span>
            </div>
            <div className="wb-cr-meter-card">
              <span className="wb-cr-meter-lbl">INT</span>
              <span className="wb-cr-meter-val">{formatMeterVal(meter.int, -68)} LUFS</span>
            </div>
            <div className="wb-cr-meter-card">
              <span className="wb-cr-meter-lbl">LRA</span>
              <span className="wb-cr-meter-val">{meter.lra.toFixed(1)} LU</span>
            </div>
            <div className="wb-cr-meter-card">
              <span className="wb-cr-meter-lbl">TP</span>
              <span
                className={`wb-cr-meter-val ${
                  meter.tp > -0.1 ? 'is-clip' : meter.tp > -1.0 ? 'is-hot' : ''
                }`}
              >
                {formatMeterVal(meter.tp, -90)} dBTP
              </span>
            </div>
          </div>

          {/* Row 1: All 6 Monitor Check Modes + Dedicated -12 dB DIM + Talkback + Mute */}
          <div className="wb-cr-row">
            <span className="wb-mst-meta">MON</span>
            {CHECK_MODES.map((m) => (
              <Tooltip key={m.id} title={m.label} description={m.desc}>
                <button
                  type="button"
                  className={`wb-cr-btn ${monitor.checkMode === m.id ? 'active' : ''}`}
                  aria-pressed={monitor.checkMode === m.id}
                  onClick={() => handleSelectCheckMode(m.id)}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}

            <Tooltip title="Monitor Dim (−12 dB)" description="Attenuate monitor output by -12 dB without affecting mix bounce">
              <button
                type="button"
                className={`wb-cr-btn is-amber ${monitor.dim ? 'active' : ''}`}
                aria-pressed={monitor.dim}
                onClick={handleDimToggle}
              >
                DIM
              </button>
            </Tooltip>

            <Tooltip title="Talkback Dim" description="Dim monitor bus while speaking to performers">
              <button
                type="button"
                className={`wb-cr-btn is-amber ${monitor.talkbackDim ? 'active' : ''}`}
                aria-label="Talkback Dim"
                aria-pressed={monitor.talkbackDim}
                onClick={handleTalkbackToggle}
              >
                <Mic size={11} aria-hidden="true" />
                <span>TB</span>
              </button>
            </Tooltip>

            <Tooltip title="Monitor Mute" description="Mute speakers without affecting mix bounce">
              <button
                type="button"
                className={`wb-cr-btn is-danger ${monitor.muted ? 'active' : ''}`}
                aria-pressed={monitor.muted}
                aria-label="Monitor mute"
                onClick={handleMuteToggle}
              >
                {monitor.muted ? <VolumeX size={11} aria-hidden="true" /> : <Volume2 size={11} aria-hidden="true" />}
                <span>MUTE</span>
              </button>
            </Tooltip>
          </div>

          {/* Row 2: Loudness-Matched Reference Track A/B */}
          <div className="wb-cr-row">
            <span className="wb-mst-meta">REF A/B</span>
            <Tooltip title="Load Reference Audio" description="Upload a reference master to auto-LUFS match and A/B against your mix">
              <button
                type="button"
                className="wb-cr-btn"
                disabled={loadingRef}
                onClick={() => fileRef.current?.click()}
              >
                <Upload size={11} aria-hidden="true" />
                <span>{loadingRef ? 'MATCHING...' : refLabel ? refLabel.slice(0, 14) : 'LOAD REF'}</span>
              </button>
            </Tooltip>

            {!mobile && loadedTrackClips.length > 0 && (
              <select
                className="wb-mini-select"
                aria-label="Reference track source"
                defaultValue=""
                onChange={(e) => void handleRefTrackSelect(e.target.value)}
              >
                <option value="">Stem Ref...</option>
                {loadedTrackClips.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}

            <Tooltip title="Switch Mix / Reference" description="Toggle live monitoring between your mix and loudness-matched reference">
              <button
                type="button"
                className={`wb-cr-btn ${monitor.refActive ? 'active' : ''}`}
                disabled={monitor.refClipId < 0}
                aria-pressed={monitor.refActive}
                onClick={() => commitMonitor({ refActive: !monitor.refActive })}
              >
                {monitor.refActive ? 'REF ON' : 'MIX'}
              </button>
            </Tooltip>

            {refLufsNote && !mobile && <span className="wb-mst-meta">{refLufsNote}</span>}

            <label className="wb-zone-ctrl">
              <span>TRIM {monitor.refGainDb > 0 ? '+' : ''}{monitor.refGainDb.toFixed(1)}dB</span>
              <input
                type="range"
                aria-label="Reference trim dB"
                min={-24}
                max={6}
                step={0.5}
                value={monitor.refGainDb}
                onChange={(e) => commitMonitor({ refGainDb: Number(e.target.value) })}
              />
            </label>
          </div>

          {/* Row 3: Headphone Calibration & Crossfeed */}
          <div className="wb-cr-row">
            <span className="wb-mst-meta">
              <Headphones size={11} aria-hidden="true" /> CAL
            </span>
            {CAL_PRESETS.slice(0, mobile ? 3 : CAL_PRESETS.length).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`wb-cr-btn ${calId === preset.id ? 'active' : ''}`}
                aria-pressed={calId === preset.id}
                onClick={() => handleCalPreset(preset)}
              >
                {preset.label}
              </button>
            ))}

            <label className="wb-zone-ctrl">
              <span>XFEED {Math.round(monitor.crossfeed * 100)}%</span>
              <input
                type="range"
                aria-label="Headphone crossfeed"
                min={0}
                max={1}
                step={0.05}
                value={monitor.crossfeed}
                onChange={(e) => commitMonitor({ crossfeed: Number(e.target.value) })}
              />
            </label>
          </div>
        </div>
      </div>
    </div>
  );
};
