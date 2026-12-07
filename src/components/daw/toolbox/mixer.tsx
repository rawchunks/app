import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import { dspHost } from '@/lib/daw/host';
import {
  DEFAULT_BUS,
  VOLUME_BOUNDS,
  type DAWTrack,
} from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useGuideOwner } from '@/components/guide/owners';
import { Tooltip } from '@/components/ui/tooltip';
import { CompactMaster } from './master';

export interface MixerProps {
  onOpenTrackFx?: (trackId: string) => void;
  onSelectTrack?: (trackId: string) => void;
  mobile?: boolean;
}

const HPF_STEPS = [0, 32, 65, 95, 110, 160] as const;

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
  const devCount = (track.devices ?? []).filter((d) => d.enabled && !d.bypassed).length;
  let legacyCount = 0;
  if (track.fx) {
    if (track.fx.eq?.enabled && (Math.abs(track.fx.eq.low) > 0.05 || Math.abs(track.fx.eq.mid) > 0.05 || Math.abs(track.fx.eq.high) > 0.05)) legacyCount += 1;
    if (track.fx.compressor?.enabled) legacyCount += 1;
    if (track.fx.reverb?.enabled) legacyCount += 1;
    if (track.fx.delay?.enabled) legacyCount += 1;
    if (track.fx.distortion?.enabled) legacyCount += 1;
    if (track.fx.chorus?.enabled) legacyCount += 1;
    if (track.fx.filter?.enabled) legacyCount += 1;
    if (track.fx.spatial?.enabled) legacyCount += 1;
  }
  return Math.max(devCount, legacyCount);
}

const ChannelMeterCanvas: React.FC<{ trackId: string; stereo?: boolean; segments?: number }> = ({
  trackId,
  stereo = true,
  segments = 20,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
      const w = Math.max(8, canvas.clientWidth || (stereo ? 16 : 9));
      const h = Math.max(36, canvas.clientHeight || 110);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }

      const frame = dspHost.getTelemetry();
      const tm = frame.trackMeters[trackId];
      const leftLin = trackId === 'master' ? frame.leftPeak : (tm?.left ?? 0);
      const rightLin = trackId === 'master' ? frame.rightPeak : (tm?.right ?? leftLin);

      const toNorm = (lin: number) => {
        const db = 20 * Math.log10(Math.max(1e-5, lin));
        return Math.max(0, Math.min(1, (db + 60) / 60));
      };

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#05080b';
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
              ? '#121a1e'
              : ratio > 0.88
                ? '#ff2a6d'
                : ratio > 0.72
                  ? '#ffb700'
                  : '#00ff41';
          ctx.fillRect(bx, y, colW, segH);
        }
      }
      ctx.restore();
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
  }, [trackId, stereo, segments]);

  return (
    <canvas
      ref={canvasRef}
      className={`wb-ch-meter-canvas ${stereo ? 'is-stereo' : 'is-mono'}`}
      aria-label={`${trackId} level meter`}
    />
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
