import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  DEFAULT_BUS,
  DEFAULT_WAVE_SCULPT,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  type DeviceKind,
  type EqBand,
  type WaveSculptState,
} from '@/lib/daw/types';
import {
  createSpectrumState,
  hitTestEqBand,
  pointerToEqBand,
  renderPhaseStrip,
  renderSpectrumEq,
  renderStereoBars,
  type SpectrumState,
} from '@/lib/daw/render/meter';
import { Tooltip } from '@/components/ui/tooltip';

export interface MasterProps {
  onQuickInsert?: (kind: DeviceKind) => void;
  mobile?: boolean;
}

export interface CompactMasterProps {
  onOpenFullMaster?: () => void;
}

const LOUDNESS_TARGETS = [
  { id: 'STR', label: '-14 STR', short: '-14 STR', lufs: -14, ceilDb: -1.0 },
  { id: 'CLB', label: '-9 CLB', short: '-9', lufs: -9, ceilDb: -0.3 },
  { id: 'BRC', label: '-23 BRC', short: '-23', lufs: -23, ceilDb: -2.0 },
] as const;

const BAND_COLORS = ['#00ff41', '#00ccff', '#ffb700', '#ff00a0'] as const;

const SCULPT_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  crest: number;
  texture: number;
  drive: number;
  fadeIn: number;
}> = [
  { id: 'punch', label: 'PUNCH', crest: 0.35, texture: 0.1, drive: 0.15, fadeIn: 0 },
  { id: 'warm', label: 'WARM', crest: 0.18, texture: 0.12, drive: 0.08, fadeIn: 0.04 },
  { id: 'crisp', label: 'CRISP', crest: 0.22, texture: 0.28, drive: 0.1, fadeIn: 0 },
  { id: 'grit', label: 'GRIT', crest: 0.3, texture: -0.15, drive: 0.45, fadeIn: 0 },
  { id: 'flat', label: 'FLAT', crest: 0, texture: 0, drive: 0, fadeIn: 0 },
];

const QUICK_INSERTS: ReadonlyArray<{
  kind: DeviceKind;
  title: string;
  sub: string;
  highlight?: boolean;
}> = [
  { kind: 'eq', title: '+ EQ', sub: '8-Band' },
  { kind: 'comp', title: '+ COMP', sub: 'Dynamics' },
  { kind: 'reverb', title: '+ REV', sub: 'Space' },
  { kind: 'delay', title: '+ DLY', sub: 'Echo' },
  { kind: 'saturator', title: '+ SAT', sub: 'Warmth' },
  { kind: 'limiter', title: '+ LIM', sub: 'Ceiling' },
  { kind: 'wclap', title: '+ HUB', sub: 'Plugins', highlight: true },
  { kind: 'custom', title: '+ CODE', sub: 'Custom DSP', highlight: true },
];

function formatHz(freq: number): string {
  if (freq >= 1000) {
    const k = freq / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}kHz`;
  }
  return `${Math.round(freq)}Hz`;
}

function formatSignedDb(db: number): string {
  const rounded = Math.abs(db) < 0.05 ? 0 : db;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

function formatLufs(val: number): string {
  if (!Number.isFinite(val) || val <= -69.5) return '-∞';
  return val.toFixed(1);
}

function formatPeakDb(val: number): string {
  if (!Number.isFinite(val) || val <= -89) return '-∞';
  return val.toFixed(1);
}

function formatSignedPct(val: number): string {
  const pct = Math.round(val * 100);
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

export interface SpectrumEqCanvasProps {
  bands: readonly EqBand[];
  bypassed?: boolean;
  compact?: boolean;
  activeBandId?: string | null;
  onSelectBand?: (bandId: string | null) => void;
  onChangeBand: (bandId: string, patch: Partial<EqBand>) => void;
  onDragStart?: () => void;
  ariaLabel?: string;
}

export const SpectrumEqCanvas: React.FC<SpectrumEqCanvasProps> = ({
  bands,
  bypassed = false,
  compact = false,
  activeBandId = null,
  onSelectBand,
  onChangeBand,
  onDragStart,
  ariaLabel = 'Interactive spectrum analyzer and EQ curve',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const specStateRef = useRef<SpectrumState | null>(null);
  const draggingBandRef = useRef<string | null>(null);
  const bandsRef = useRef(bands);
  bandsRef.current = bands;
  const bypassedRef = useRef(bypassed);
  bypassedRef.current = bypassed;
  const compactRef = useRef(compact);
  compactRef.current = compact;
  const activeBandRef = useRef(activeBandId);
  activeBandRef.current = activeBandId;

  const drawFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const frame = dspHost.getTelemetry();
    if (!specStateRef.current || specStateRef.current.smoothed.length !== frame.fftBins.length) {
      specStateRef.current = createSpectrumState(frame.fftBins.length || 128);
    }
    renderSpectrumEq(canvas, {
      fftBins: frame.fftBins,
      bands: bandsRef.current,
      sampleRate: frame.sampleRate || 48000,
      state: specStateRef.current,
      bypassed: bypassedRef.current,
      activeBandId: activeBandRef.current ?? draggingBandRef.current,
      compact: compactRef.current,
    });
  }, []);

  useEffect(() => {
    drawFrame();
  }, [bands, bypassed, activeBandId, compact, drawFrame]);

  useEffect(() => {
    const unsub = dspHost.subscribeTelemetry(() => {
      drawFrame();
    });
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => drawFrame());
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [drawFrame]);

  const getLocalCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y, width, height } = getLocalCoords(e);
    const hit = hitTestEqBand(x, y, width, height, bands, 18);
    if (!hit) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingBandRef.current = hit.id;
    onSelectBand?.(hit.id);
    onDragStart?.();
    const { freq, gainDb } = pointerToEqBand(x, y, width, height);
    onChangeBand(hit.id, { freq, gainDb, enabled: true });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const bandId = draggingBandRef.current;
    if (!bandId) return;
    const { x, y, width, height } = getLocalCoords(e);
    const { freq, gainDb } = pointerToEqBand(x, y, width, height);
    onChangeBand(bandId, { freq, gainDb, enabled: true });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!draggingBandRef.current) return;
    draggingBandRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    drawFrame();
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = hitTestEqBand(x, y, Math.max(1, rect.width), Math.max(1, rect.height), bands, 18);
    if (!hit) return;
    onDragStart?.();
    onChangeBand(hit.id, { gainDb: 0 });
  };

  return (
    <canvas
      ref={canvasRef}
      className="wb-spec-canvas"
      role="img"
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleDoubleClick}
    />
  );
};

export interface StereoMeterCanvasProps {
  segments?: number;
  showPeaks?: boolean;
}

export const StereoMeterCanvas: React.FC<StereoMeterCanvasProps> = ({
  segments = 24,
  showPeaks = false,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const peakTextRef = useRef<HTMLSpanElement | null>(null);
  const grTextRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const draw = () => {
      const canvas = canvasRef.current;
      const frame = dspHost.getTelemetry();
      if (canvas) {
        renderStereoBars(canvas, {
          leftPeak: frame.leftPeak,
          rightPeak: frame.rightPeak,
          gainReductionDb: frame.gainReductionDb,
          segments,
        });
      }
      if (showPeaks) {
        if (peakTextRef.current) {
          const peakLin = Math.max(frame.leftPeak, frame.rightPeak);
          const db = peakLin > 1e-5 ? 20 * Math.log10(peakLin) : -96;
          peakTextRef.current.textContent = formatPeakDb(db);
        }
        if (grTextRef.current) {
          const gr = Number.isFinite(frame.gainReductionDb) ? frame.gainReductionDb : 0;
          grTextRef.current.textContent = gr < -0.05 ? gr.toFixed(1) : '0.0';
        }
      }
    };

    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [segments, showPeaks]);

  return (
    <div className="wb-lrgr-inner">
      <canvas ref={canvasRef} className="wb-lrgr-canvas" aria-label="Stereo L R and Gain Reduction meter" />
      {showPeaks && (
        <div className="wb-lrgr-peaks">
          <span ref={peakTextRef}>-∞</span>
          <span ref={grTextRef} className="is-amber">0.0</span>
        </div>
      )}
    </div>
  );
};

export const PhaseStripBar: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const valueRef = useRef<HTMLSpanElement | null>(null);
  const masterBus = useDawStore((s) => s.tracks.find((t) => t.id === 'master')?.bus ?? DEFAULT_BUS);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);

  useEffect(() => {
    const draw = () => {
      const frame = dspHost.getTelemetry();
      if (canvasRef.current) {
        renderPhaseStrip(canvasRef.current, frame.phase);
      }
      if (valueRef.current) {
        const p = Number.isFinite(frame.phase) ? frame.phase : 0;
        valueRef.current.textContent = `${p >= 0 ? '+' : ''}${p.toFixed(2)}`;
        valueRef.current.dataset.state = p >= 0.25 ? 'ok' : p >= 0 ? 'warn' : 'bad';
      }
    };
    draw();
    const unsub = dspHost.subscribeTelemetry(draw);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, []);

  return (
    <div className={`wb-phase-strip ${compact ? 'is-compact' : ''}`}>
      <span className="wb-phase-lbl">PHASE</span>
      {!compact && <span className="wb-phase-bound">-1</span>}
      <div className="wb-phase-canvas-wrap">
        <canvas ref={canvasRef} className="wb-phase-canvas" aria-label="Stereo phase correlation" />
      </div>
      {!compact && <span className="wb-phase-bound">+1</span>}
      <span ref={valueRef} className="wb-phase-val" data-state="ok">+0.00</span>
      {!compact && (
        <>
          <Tooltip title="Invert Master Polarity (Ø)">
            <button
              type="button"
              className={`wb-btn-xs ${masterBus.polarity ? 'is-amber' : ''}`}
              aria-pressed={masterBus.polarity}
              onClick={() => updateTrackBus('master', { polarity: !masterBus.polarity })}
            >
              Ø PHASE
            </button>
          </Tooltip>
          <Tooltip title="Sum Master Bus to Mono (Σ)">
            <button
              type="button"
              className={`wb-btn-xs ${masterBus.mono ? 'is-cyan' : ''}`}
              aria-pressed={masterBus.mono}
              onClick={() => updateTrackBus('master', { mono: !masterBus.mono })}
            >
              Σ MONO
            </button>
          </Tooltip>
        </>
      )}
    </div>
  );
};

export const SculptScope: React.FC<{ sculpt: WaveSculptState; color?: string }> = ({
  sculpt,
  color = '#00ff41',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const w = Math.max(40, canvas.clientWidth || 84);
      const h = Math.max(36, canvas.clientHeight || 62);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#04070a';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      const crest = 1 + sculpt.crest * 0.55;
      const drive = 1 + sculpt.drive * 2.4;
      const texture = sculpt.texture;
      const fadeIn = sculpt.fadeIn;
      const fadeOut = sculpt.fadeOut;

      ctx.beginPath();
      for (let x = 0; x <= w; x++) {
        const t = x / w;
        const envIn = fadeIn > 0.005 ? Math.min(1, t / Math.max(0.05, fadeIn * 1.4)) : 1;
        const envOut = fadeOut > 0.005 ? Math.min(1, (1 - t) / Math.max(0.05, fadeOut * 1.4)) : 1;
        const base =
          Math.sin(t * Math.PI * 5.5) * 0.58 +
          Math.sin(t * Math.PI * 13) * (0.22 + texture * 0.16) +
          Math.cos(t * Math.PI * 2.5) * 0.18;
        const shaped = Math.tanh(base * crest * drive) / Math.tanh(drive);
        const y = h / 2 - shaped * envIn * envOut * (h * 0.4);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.shadowColor = color;
      ctx.shadowBlur = 6;
      ctx.stroke();
      ctx.restore();
    };

    draw();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    return () => observer?.disconnect();
  }, [sculpt.crest, sculpt.texture, sculpt.drive, sculpt.fadeIn, sculpt.fadeOut, color]);

  return <canvas ref={canvasRef} className="wb-sculpt-canvas" aria-label="Wave sculpt contour" />;
};

function useAutoLevelMatch() {
  const matchTargetLufs = useDawStore((s) => s.matchTargetLufs);
  const setMatchTargetLufs = useDawStore((s) => s.setMatchTargetLufs);
  const masterEq = useDawStore((s) => s.masterEq);
  const updateMasterEq = useDawStore((s) => s.updateMasterEq);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const [matching, setMatching] = useState(false);

  const selectTarget = useCallback(
    (lufs: number, ceilDb?: number) => {
      setMatchTargetLufs(lufs);
      if (ceilDb !== undefined) {
        updateMasterEq({ ceilDb });
      }
    },
    [setMatchTargetLufs, updateMasterEq],
  );

  const triggerMatch = useCallback(async () => {
    if (matching) return;
    setMatching(true);
    try {
      await dawEngine.init().catch(() => {});
      const targetSpec = LOUDNESS_TARGETS.find((t) => t.lufs === matchTargetLufs) ?? LOUDNESS_TARGETS[0];
      const res = await dspHost.matchLufs(matchTargetLufs);
      const nextDrive = Math.max(-6, Math.min(12, Number((masterEq.driveDb + res.gainDb).toFixed(1))));
      pushHistory();
      updateMasterEq({
        driveDb: nextDrive,
        ceilDb: targetSpec.ceilDb,
        enabled: true,
        bypassed: false,
      });
      toast.success(`Matched ${res.targetLufs} LUFS (${res.gainDb >= 0 ? '+' : ''}${res.gainDb.toFixed(1)} dB)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Auto-level match failed');
    } finally {
      setMatching(false);
    }
  }, [matching, matchTargetLufs, masterEq.driveDb, pushHistory, updateMasterEq]);

  return { matchTargetLufs, selectTarget, triggerMatch, matching };
}

function matchSculptPreset(sculpt: WaveSculptState): string | null {
  for (const p of SCULPT_PRESETS) {
    if (
      Math.abs(sculpt.crest - p.crest) < 0.03 &&
      Math.abs(sculpt.texture - p.texture) < 0.03 &&
      Math.abs(sculpt.drive - p.drive) < 0.03
    ) {
      return p.id;
    }
  }
  return null;
}

export const Master: React.FC<MasterProps> = ({ onQuickInsert, mobile = false }) => {
  const masterEq = useDawStore((s) => s.masterEq);
  const updateMasterEq = useDawStore((s) => s.updateMasterEq);
  const updateMasterEqBand = useDawStore((s) => s.updateMasterEqBand);
  const resetMasterEq = useDawStore((s) => s.resetMasterEq);
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const toggleAbCompare = useDawStore((s) => s.toggleAbCompare);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const masterTrack = useDawStore((s) => s.tracks.find((t) => t.id === 'master'));
  const updateTrackSculpt = useDawStore((s) => s.updateTrackSculpt);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);

  const { matchTargetLufs, selectTarget, triggerMatch, matching } = useAutoLevelMatch();
  const [selectedBandId, setSelectedBandId] = useState<string | null>(null);

  const momRef = useRef<HTMLSpanElement | null>(null);
  const shortRef = useRef<HTMLSpanElement | null>(null);
  const intRef = useRef<HTMLSpanElement | null>(null);
  const tpRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const updateDom = () => {
      const f = dspHost.getTelemetry();
      if (momRef.current) momRef.current.textContent = formatLufs(f.lufsMomentary);
      if (shortRef.current) shortRef.current.textContent = formatLufs(f.lufsShortTerm);
      if (intRef.current) intRef.current.textContent = formatLufs(f.lufsIntegrated);
      if (tpRef.current) tpRef.current.textContent = formatPeakDb(f.truePeakMax);
    };
    updateDom();
    return dspHost.subscribeTelemetry(updateDom);
  }, []);

  const sculpt = masterTrack?.sculpt ?? DEFAULT_WAVE_SCULPT;
  const activeSculptPreset = matchSculptPreset(sculpt);
  const isSculptActive = !isIdentityWaveSculpt(sculpt);

  const activeChainSummary = useMemo(() => {
    const parts: string[] = [];
    if (masterEq.enabled && !masterEq.bypassed) parts.push('EQ-4');
    if (isSculptActive) parts.push('SCULPT');
    parts.push('LIMITER');
    for (const d of masterTrack?.devices ?? []) {
      if (d.enabled && !d.bypassed) parts.push(d.kind.toUpperCase());
    }
    return parts.slice(0, 5).join(' · ');
  }, [masterEq.enabled, masterEq.bypassed, isSculptActive, masterTrack?.devices]);

  const handleFlatBands = () => {
    pushHistory();
    updateMasterEq({
      bands: masterEq.bands.map((b) => ({ ...b, gainDb: 0 })),
    });
  };

  const handleResetAllMaster = () => {
    pushHistory();
    resetMasterEq();
  };

  if (mobile) {
    return (
      <div className="wb-mobile-master">
        <div className="wb-mobile-spec-row">
          <div className="wb-spec-box">
            <SpectrumEqCanvas
              bands={masterEq.bands}
              bypassed={masterEq.bypassed || abCompareOriginal}
              compact
              activeBandId={selectedBandId}
              onSelectBand={setSelectedBandId}
              onDragStart={pushHistory}
              onChangeBand={updateMasterEqBand}
            />
          </div>
          <div className="wb-mobile-lrgr">
            <StereoMeterCanvas segments={16} />
          </div>
        </div>

        <div className="wb-mobile-eq4-row">
          {masterEq.bands.slice(0, 4).map((band, idx) => {
            const color = BAND_COLORS[idx % BAND_COLORS.length];
            const pct = Math.max(0, Math.min(100, ((band.gainDb + 12) / 24) * 100));
            return (
              <div
                key={band.id}
                className="wb-mobile-eq-card"
                style={{ '--band-color': color } as React.CSSProperties}
              >
                <div className="wb-mobile-eq-head">
                  <span className="wb-mobile-eq-lbl">{band.label}</span>
                  <span className="wb-mobile-eq-val">
                    {band.gainDb > 0 ? `+${band.gainDb.toFixed(1)}` : band.gainDb.toFixed(1)}
                  </span>
                </div>
                <div className="wb-color-slider is-slim">
                  <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                  <input
                    type="range"
                    aria-label={`${band.label} gain`}
                    min={-12}
                    max={12}
                    step={0.5}
                    value={band.gainDb}
                    onChange={(e) => updateMasterEqBand(band.id, { gainDb: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateMasterEqBand(band.id, { gainDb: 0 })}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const ceilPct = Math.max(0, Math.min(100, ((masterEq.ceilDb + 6) / 6) * 100));
  const drivePct = Math.max(0, Math.min(100, ((masterEq.driveDb + 6) / 18) * 100));
  const widthPct = Math.max(0, Math.min(100, (masterEq.widthPct / 200) * 100));

  return (
    <div className="wb-master-layout">
      {/* TOP ROW: SPECTRUM + DRAGGABLE 4-BAND EQ | L/R/GR | LOUDNESS & BUS */}
      <div className="wb-master-top">
        <div className="wb-spec-col">
          <div className="wb-spec-box">
            <SpectrumEqCanvas
              bands={masterEq.bands}
              bypassed={masterEq.bypassed || abCompareOriginal}
              activeBandId={selectedBandId}
              onSelectBand={setSelectedBandId}
              onDragStart={pushHistory}
              onChangeBand={updateMasterEqBand}
            />
          </div>
          <PhaseStripBar />
        </div>

        <div className="wb-lrgr-box">
          <StereoMeterCanvas segments={26} showPeaks />
        </div>

        <div className="wb-lufs-box">
          <div className="wb-target-row" role="group" aria-label="Target loudness">
            {LOUDNESS_TARGETS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`wb-target-pill ${matchTargetLufs === t.lufs ? 'active' : ''}`}
                aria-pressed={matchTargetLufs === t.lufs}
                onClick={() => selectTarget(t.lufs, t.ceilDb)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="wb-match-row">
            <button
              type="button"
              className="wb-btn-green wb-match-btn"
              disabled={matching}
              onClick={() => void triggerMatch()}
            >
              <Zap size={11} />
              <span>{matching ? 'MATCHING...' : 'MATCH AUTO-LEVEL'}</span>
            </button>
            <Tooltip title="Reset Master EQ & Limiter">
              <button
                type="button"
                className="wb-btn-xs wb-icon-btn"
                aria-label="Reset master controls"
                onClick={handleResetAllMaster}
              >
                <RotateCcw size={11} />
              </button>
            </Tooltip>
          </div>

          <div className="wb-lufs-grid">
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">MOMENTARY</span>
              <span ref={momRef} className="wb-lufs-v">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">SHORT-TERM</span>
              <span ref={shortRef} className="wb-lufs-v">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">INTEGRATED</span>
              <span ref={intRef} className="wb-lufs-v is-green">-∞</span>
            </div>
            <div className="wb-lufs-cell">
              <span className="wb-lufs-k">4× TRUE PK</span>
              <span ref={tpRef} className="wb-lufs-v is-amber">-∞</span>
            </div>
          </div>

          <div className="wb-bus-sliders">
            <div className="wb-bus-row" style={{ '--band-color': '#ffb700' } as React.CSSProperties}>
              <span className="wb-bus-lbl">CEIL</span>
              <div className="wb-color-slider">
                <div className="wb-color-slider-fill" style={{ width: `${ceilPct}%` }} />
                <input
                  type="range"
                  aria-label="Limiter Ceiling"
                  min={-6}
                  max={0}
                  step={0.1}
                  value={masterEq.ceilDb}
                  onChange={(e) => updateMasterEq({ ceilDb: parseFloat(e.target.value) })}
                  onDoubleClick={() => updateMasterEq({ ceilDb: -1.0 })}
                />
              </div>
              <span className="wb-bus-val">{masterEq.ceilDb.toFixed(1)}dB</span>
            </div>

            <div className="wb-bus-row" style={{ '--band-color': '#ff00a0' } as React.CSSProperties}>
              <span className="wb-bus-lbl">DRIVE</span>
              <div className="wb-color-slider">
                <div className="wb-color-slider-fill" style={{ width: `${drivePct}%` }} />
                <input
                  type="range"
                  aria-label="Master Drive"
                  min={-6}
                  max={12}
                  step={0.2}
                  value={masterEq.driveDb}
                  onChange={(e) => updateMasterEq({ driveDb: parseFloat(e.target.value) })}
                  onDoubleClick={() => updateMasterEq({ driveDb: 0 })}
                />
              </div>
              <span className="wb-bus-val">
                {masterEq.driveDb > 0 ? `+${masterEq.driveDb.toFixed(1)}` : masterEq.driveDb.toFixed(1)}dB
              </span>
            </div>

            <div className="wb-bus-row" style={{ '--band-color': '#00ccff' } as React.CSSProperties}>
              <span className="wb-bus-lbl">WIDTH</span>
              <div className="wb-color-slider">
                <div className="wb-color-slider-fill" style={{ width: `${widthPct}%` }} />
                <input
                  type="range"
                  aria-label="Stereo Width"
                  min={0}
                  max={200}
                  step={2}
                  value={masterEq.widthPct}
                  onChange={(e) => updateMasterEq({ widthPct: parseFloat(e.target.value) })}
                  onDoubleClick={() => updateMasterEq({ widthPct: 100 })}
                />
              </div>
              <span className="wb-bus-val">{Math.round(masterEq.widthPct)}%</span>
            </div>
          </div>
        </div>
      </div>

      {/* MIDDLE ROW: MASTER 4-BAND EQ + COMPACT WAVE SCULPT */}
      <div className="wb-master-mid">
        <div className="wb-micro-box">
          <div className="wb-micro-title">
            <span>MASTER 4-BAND EQ</span>
            <div className="wb-micro-actions">
              <button
                type="button"
                className={`wb-preset-pill ${abCompareOriginal ? 'active' : ''}`}
                aria-pressed={abCompareOriginal}
                onClick={toggleAbCompare}
              >
                A/B
              </button>
              <button type="button" className="wb-preset-pill" onClick={handleFlatBands}>
                FLAT
              </button>
            </div>
          </div>

          <div className="wb-eq4-grid">
            {masterEq.bands.slice(0, 4).map((band, idx) => {
              const color = BAND_COLORS[idx % BAND_COLORS.length];
              const pct = Math.max(0, Math.min(100, ((band.gainDb + 12) / 24) * 100));
              return (
                <div
                  key={band.id}
                  className="wb-eq4-item"
                  style={{ '--band-color': color } as React.CSSProperties}
                >
                  <div className="wb-eq4-head">
                    <span className="wb-eq4-name">
                      {band.label} {formatHz(band.freq)}
                    </span>
                    <span className="wb-eq4-db">{formatSignedDb(band.gainDb)}</span>
                  </div>
                  <div className="wb-color-slider">
                    <div className="wb-color-slider-fill" style={{ width: `${pct}%` }} />
                    <input
                      type="range"
                      aria-label={`${band.label} EQ gain`}
                      min={-12}
                      max={12}
                      step={0.2}
                      value={band.gainDb}
                      onFocus={() => setSelectedBandId(band.id)}
                      onChange={(e) => updateMasterEqBand(band.id, { gainDb: parseFloat(e.target.value) })}
                      onDoubleClick={() => updateMasterEqBand(band.id, { gainDb: 0 })}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="wb-micro-box">
          <div className="wb-micro-title">
            <span>WAVE SCULPT</span>
            <div className="wb-micro-actions">
              {SCULPT_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`wb-preset-pill ${activeSculptPreset === preset.id ? 'active' : ''}`}
                  onClick={() => {
                    if (preset.id === 'flat') {
                      resetTrackSculpt('master');
                    } else {
                      updateTrackSculpt('master', {
                        ...createDefaultWaveSculpt(),
                        crest: preset.crest,
                        texture: preset.texture,
                        drive: preset.drive,
                        fadeIn: preset.fadeIn,
                      });
                    }
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="wb-sculpt-body">
            <div className="wb-sculpt-scope">
              <SculptScope sculpt={sculpt} />
            </div>
            <div className="wb-sculpt-sliders">
              <div className="wb-eq4-item" style={{ '--band-color': '#00ff41' } as React.CSSProperties}>
                <div className="wb-eq4-head">
                  <span className="wb-sculpt-k">CREST</span>
                  <span className="wb-eq4-db">{formatSignedPct(sculpt.crest)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((sculpt.crest + 1) / 2) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Wave Sculpt Crest"
                    min={-1}
                    max={1}
                    step={0.02}
                    value={sculpt.crest}
                    onChange={(e) => updateTrackSculpt('master', { crest: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateTrackSculpt('master', { crest: 0 })}
                  />
                </div>
              </div>

              <div className="wb-eq4-item" style={{ '--band-color': '#00ff41' } as React.CSSProperties}>
                <div className="wb-eq4-head">
                  <span className="wb-sculpt-k">TEXTURE</span>
                  <span className="wb-eq4-db">{formatSignedPct(sculpt.texture)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${((sculpt.texture + 1) / 2) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Wave Sculpt Texture"
                    min={-1}
                    max={1}
                    step={0.02}
                    value={sculpt.texture}
                    onChange={(e) => updateTrackSculpt('master', { texture: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateTrackSculpt('master', { texture: 0 })}
                  />
                </div>
              </div>

              <div className="wb-eq4-item" style={{ '--band-color': '#ffb700' } as React.CSSProperties}>
                <div className="wb-eq4-head">
                  <span className="wb-sculpt-k">DRIVE</span>
                  <span className="wb-eq4-db">{formatSignedPct(sculpt.drive)}</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div className="wb-color-slider-fill" style={{ width: `${sculpt.drive * 100}%` }} />
                  <input
                    type="range"
                    aria-label="Wave Sculpt Drive"
                    min={0}
                    max={1}
                    step={0.02}
                    value={sculpt.drive}
                    onChange={(e) => updateTrackSculpt('master', { drive: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateTrackSculpt('master', { drive: 0 })}
                  />
                </div>
              </div>

              <div className="wb-eq4-item" style={{ '--band-color': '#00ccff' } as React.CSSProperties}>
                <div className="wb-eq4-head">
                  <span className="wb-sculpt-k">FADE</span>
                  <span className="wb-eq4-db">{(sculpt.fadeIn * 10).toFixed(1)}s</span>
                </div>
                <div className="wb-color-slider is-sq">
                  <div
                    className="wb-color-slider-fill"
                    style={{ width: `${(sculpt.fadeIn / 0.45) * 100}%` }}
                  />
                  <input
                    type="range"
                    aria-label="Wave Sculpt Fade"
                    min={0}
                    max={0.45}
                    step={0.01}
                    value={sculpt.fadeIn}
                    onChange={(e) => updateTrackSculpt('master', { fadeIn: parseFloat(e.target.value) })}
                    onDoubleClick={() => updateTrackSculpt('master', { fadeIn: 0 })}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* BOTTOM ROW: 1-CLICK FX INSERTS · MASTER CHAIN */}
      <div className="wb-fx-inserts">
        <div className="wb-micro-title">
          <span>1-CLICK FX INSERTS · MASTER CHAIN</span>
          <span className="wb-chain-active-lbl">ACTIVE: {activeChainSummary} ●</span>
        </div>
        <div className="wb-fx-btn-row">
          {QUICK_INSERTS.map((item) => (
            <button
              key={item.kind}
              type="button"
              className={`wb-fx-add-btn ${item.highlight ? 'is-hi' : ''}`}
              onClick={() => onQuickInsert?.(item.kind)}
            >
              <span className="wb-fx-t1">{item.title}</span>
              <span className="wb-fx-t2">{item.sub}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

export const CompactMaster: React.FC<CompactMasterProps> = () => {
  const masterEq = useDawStore((s) => s.masterEq);
  const updateMasterEqBand = useDawStore((s) => s.updateMasterEqBand);
  const abCompareOriginal = useDawStore((s) => s.abCompareOriginal);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const { matchTargetLufs, selectTarget, triggerMatch, matching } = useAutoLevelMatch();

  const intRef = useRef<HTMLElement | null>(null);
  const shortRef = useRef<HTMLElement | null>(null);
  const tpRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const sync = () => {
      const f = dspHost.getTelemetry();
      if (intRef.current) intRef.current.textContent = formatLufs(f.lufsIntegrated);
      if (shortRef.current) shortRef.current.textContent = formatLufs(f.lufsShortTerm);
      if (tpRef.current) tpRef.current.textContent = formatPeakDb(f.truePeakMax);
    };
    sync();
    return dspHost.subscribeTelemetry(sync);
  }, []);

  return (
    <div className="wb-compact-master">
      <div className="wb-cm-head">
        <div className="wb-cm-targets">
          {LOUDNESS_TARGETS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`wb-btn-xs ${matchTargetLufs === t.lufs ? 'is-green' : ''}`}
              aria-pressed={matchTargetLufs === t.lufs}
              onClick={() => selectTarget(t.lufs, t.ceilDb)}
            >
              {t.short}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="wb-btn-xs is-cyan"
          disabled={matching}
          onClick={() => void triggerMatch()}
        >
          <Zap size={10} />
          <span>MATCH {matchTargetLufs}</span>
        </button>
      </div>

      <div className="wb-cm-spec-row">
        <div className="wb-spec-box">
          <SpectrumEqCanvas
            bands={masterEq.bands}
            bypassed={masterEq.bypassed || abCompareOriginal}
            compact
            onDragStart={pushHistory}
            onChangeBand={updateMasterEqBand}
          />
        </div>
        <div className="wb-cm-meter-box">
          <StereoMeterCanvas segments={20} />
        </div>
      </div>

      <PhaseStripBar compact />

      <div className="wb-cm-eq-pills">
        {masterEq.bands.slice(0, 4).map((band, idx) => {
          const color = BAND_COLORS[idx % BAND_COLORS.length];
          return (
            <button
              key={band.id}
              type="button"
              className="wb-cm-eq-pill"
              title={`${band.label} (${formatHz(band.freq)}): click +0.5 dB, Shift-click -0.5 dB, double-click flat`}
              onClick={(e) => {
                const delta = e.shiftKey ? -0.5 : 0.5;
                const next = Math.max(-12, Math.min(12, Number((band.gainDb + delta).toFixed(1))));
                updateMasterEqBand(band.id, { gainDb: next });
              }}
              onWheel={(e) => {
                e.preventDefault();
                const delta = e.deltaY < 0 ? 0.5 : -0.5;
                const next = Math.max(-12, Math.min(12, Number((band.gainDb + delta).toFixed(1))));
                updateMasterEqBand(band.id, { gainDb: next });
              }}
              onDoubleClick={() => updateMasterEqBand(band.id, { gainDb: 0 })}
            >
              <span className="wb-cm-eq-k" style={{ color }}>
                {band.label}
              </span>
              <span className="wb-cm-eq-v">
                {band.gainDb > 0 ? `+${band.gainDb.toFixed(1)}` : band.gainDb.toFixed(1)}
              </span>
            </button>
          );
        })}
      </div>

      <div className="wb-cm-lufs-bar">
        <span>
          INT <strong ref={intRef} className="is-green">-∞</strong>
        </span>
        <span>
          SHORT <strong ref={shortRef} className="is-cyan">-∞</strong>
        </span>
        <span>
          TP <strong ref={tpRef} className="is-amber">-∞</strong>
        </span>
      </div>
    </div>
  );
};
