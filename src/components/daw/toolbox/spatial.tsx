import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import { dspHost } from '@/lib/daw/host';
import { DEFAULT_SPATIAL, type DAWTrack, type Spatial } from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';

export interface SpatialStageProps {
  compact?: boolean;
  onSelectTrack?: (trackId: string) => void;
}

interface StageNode {
  track: DAWTrack;
  code: string;
  color: string;
  azimuth: number;
  elevation: number;
  distance: number;
  enabled: boolean;
}

const MAX_STAGE_DIST = 6.0;

function defaultFanPosition(index: number, total: number, roleCode: string): { azimuth: number; distance: number; elevation: number } {
  if (roleCode === 'VOC') return { azimuth: 0, distance: 1.4, elevation: 10 };
  if (roleCode === 'BAS') return { azimuth: 0, distance: 2.2, elevation: -15 };
  if (roleCode === 'DRM') return { azimuth: -24, distance: 2.5, elevation: 0 };
  if (roleCode === 'OTH') return { azimuth: 38, distance: 2.6, elevation: 15 };
  if (roleCode === 'KEY') return { azimuth: -52, distance: 2.8, elevation: 12 };
  if (total <= 1) return { azimuth: 0, distance: 1.8, elevation: 0 };
  const frac = total > 1 ? index / (total - 1) : 0.5;
  return {
    azimuth: Math.round(-70 + frac * 140),
    distance: Number((1.8 + (index % 3) * 0.65).toFixed(1)),
    elevation: (index % 2 === 0 ? 1 : -1) * 8,
  };
}

function polarToCanvas(azimuthDeg: number, distance: number, cx: number, cy: number, radius: number): { x: number; y: number } {
  const normDist = Math.max(0.12, Math.min(0.95, distance / MAX_STAGE_DIST));
  const rad = ((azimuthDeg - 90) * Math.PI) / 180;
  return {
    x: cx + Math.cos(rad) * normDist * radius,
    y: cy + Math.sin(rad) * normDist * radius,
  };
}

function canvasToPolar(x: number, y: number, cx: number, cy: number, radius: number): { azimuth: number; distance: number } {
  const dx = x - cx;
  const dy = y - cy;
  const distNorm = Math.max(0.08, Math.min(1, Math.hypot(dx, dy) / Math.max(1, radius)));
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return {
    azimuth: Math.round(Math.max(-180, Math.min(180, deg))),
    distance: Number(Math.max(0.2, Math.min(MAX_STAGE_DIST, distNorm * MAX_STAGE_DIST)).toFixed(2)),
  };
}

export const SpatialStage: React.FC<SpatialStageProps> = ({ compact = false, onSelectTrack }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackSpatial = useDawStore((s) => s.updateTrackSpatial);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingTrackRef = useRef<string | null>(null);

  const stageTracks = useMemo(() => {
    const stems = tracks.filter((t) => t.id !== 'master' && t.mounted !== false);
    if (stems.length > 0) return stems.slice(0, 8);
    return tracks.slice(0, 1);
  }, [tracks]);

  const nodes = useMemo<StageNode[]>(() => {
    return stageTracks.map((t, idx) => {
      const code = formatTrackBadgeCode(t);
      const sp = t.spatial;
      const isCustomized = Boolean(sp && (sp.enabled || Math.abs(sp.azimuth) > 0.5 || Math.abs(sp.distance - 1) > 0.05));
      const fan = defaultFanPosition(idx, stageTracks.length, code);
      return {
        track: t,
        code,
        color: t.id === 'master' ? '#4ef5b8' : t.color || getStemColor(t.name),
        azimuth: isCustomized && sp ? sp.azimuth : fan.azimuth,
        elevation: isCustomized && sp ? sp.elevation : fan.elevation,
        distance: isCustomized && sp ? sp.distance : fan.distance,
        enabled: Boolean(sp?.enabled),
      };
    });
  }, [stageTracks]);

  const selectedTrack =
    stageTracks.find((t) => t.id === selectedTrackId) ?? stageTracks[0] ?? tracks[0];
  const activeNode = nodes.find((n) => n.track.id === selectedTrack?.id) ?? nodes[0];
  const activeSpatial: Spatial = selectedTrack?.spatial ?? DEFAULT_SPATIAL;

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const selectedIdRef = useRef(selectedTrack?.id ?? '');
  selectedIdRef.current = selectedTrack?.id ?? '';

  const drawStage = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1;
    const w = Math.max(120, canvas.clientWidth || 240);
    const h = Math.max(56, canvas.clientHeight || 120);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const cx = w * 0.5;
    const cy = h * 0.52;
    const radius = Math.max(20, Math.min(w, h) * 0.39);
    const frame = dspHost.getTelemetry();

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#04070a';
    ctx.fillRect(0, 0, w, h);

    // Subtle radial hemisphere glow
    const bgGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, radius * 1.15);
    bgGrad.addColorStop(0, 'rgba(0, 204, 255, 0.10)');
    bgGrad.addColorStop(0.65, 'rgba(0, 255, 65, 0.04)');
    bgGrad.addColorStop(1, 'rgba(4, 7, 10, 0)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Concentric distance rings
    for (const frac of [0.33, 0.66, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius * frac, 0, Math.PI * 2);
      ctx.strokeStyle = frac === 1 ? 'rgba(0, 255, 65, 0.24)' : 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Crosshair + diagonals
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx + radius, cy);
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx, cy + radius);
    ctx.stroke();

    // Compass labels
    ctx.font = 'bold 12px "Courier New", monospace';
    ctx.fillStyle = '#6c8075';
    ctx.textAlign = 'center';
    ctx.fillText('0° FRONT', cx, cy - radius - 6);
    ctx.fillText('180°', cx, cy + radius + 12);
    ctx.textAlign = 'left';
    ctx.fillText('L', cx - radius - 14, cy + 4);
    ctx.textAlign = 'right';
    ctx.fillText('R', cx + radius + 14, cy + 4);

    // Listener head center marker
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#0c1419';
    ctx.fill();
    ctx.strokeStyle = '#4ef5b8';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, cy - 11);
    ctx.lineTo(cx - 3.5, cy - 6);
    ctx.lineTo(cx + 3.5, cy - 6);
    ctx.closePath();
    ctx.fillStyle = '#4ef5b8';
    ctx.fill();

    // Stem nodes
    for (const node of nodesRef.current) {
      const pos = polarToCanvas(node.azimuth, node.distance, cx, cy, radius);
      const isSel = node.track.id === selectedIdRef.current;
      const meter = frame.trackMeters[node.track.id];
      const energy = meter ? Math.min(1, Math.max(meter.left, meter.right)) : 0;

      // Vector tether from listener
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(pos.x, pos.y);
      ctx.strokeStyle = isSel ? `${node.color}77` : `${node.color}28`;
      ctx.lineWidth = isSel ? 1.5 : 1;
      ctx.stroke();

      // Elevation & live level halo
      const haloR = 13 + energy * 9 + Math.abs(node.elevation) * 0.05;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, haloR, 0, Math.PI * 2);
      ctx.fillStyle = `${node.color}${isSel ? '24' : '12'}`;
      ctx.fill();

      // Node puck
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, isSel ? 15 : 13, 0, Math.PI * 2);
      ctx.fillStyle = '#070c10';
      ctx.fill();
      ctx.strokeStyle = node.color;
      ctx.lineWidth = isSel ? 2.2 : 1.5;
      ctx.stroke();

      ctx.font = 'bold 12px "Courier New", monospace';
      ctx.fillStyle = node.color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(node.code.slice(0, 3), pos.x, pos.y);
    }

    ctx.restore();
  }, []);

  useEffect(() => {
    drawStage();
  }, [nodes, selectedTrack?.id, drawStage]);

  useEffect(() => {
    const unsub = dspHost.subscribeTelemetry(drawStage);
    const canvas = canvasRef.current;
    let observer: ResizeObserver | null = null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(drawStage);
      observer.observe(canvas);
    }
    return () => {
      unsub();
      observer?.disconnect();
    };
  }, [drawStage]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const cx = rect.width * 0.5;
    const cy = rect.height * 0.52;
    const radius = Math.max(20, Math.min(rect.width, rect.height) * 0.39);

    let hit: StageNode | null = null;
    let bestDist = 24;
    for (const node of nodes) {
      const pos = polarToCanvas(node.azimuth, node.distance, cx, cy, radius);
      const d = Math.hypot(x - pos.x, y - pos.y);
      if (d < bestDist) {
        bestDist = d;
        hit = node;
      }
    }

    const target = hit ?? activeNode;
    if (!target) return;

    e.currentTarget.setPointerCapture(e.pointerId);
    draggingTrackRef.current = target.track.id;
    setSelectedTrackId(target.track.id);
    onSelectTrack?.(target.track.id);
    pushHistory();
    const polar = canvasToPolar(x, y, cx, cy, radius);
    updateTrackSpatial(target.track.id, {
      enabled: true,
      azimuth: polar.azimuth,
      distance: polar.distance,
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const trackId = draggingTrackRef.current;
    if (!trackId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const cx = rect.width * 0.5;
    const cy = rect.height * 0.52;
    const radius = Math.max(20, Math.min(rect.width, rect.height) * 0.39);
    const polar = canvasToPolar(x, y, cx, cy, radius);
    updateTrackSpatial(trackId, {
      enabled: true,
      azimuth: polar.azimuth,
      distance: polar.distance,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!draggingTrackRef.current) return;
    draggingTrackRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };

  const applyPreset = (preset: 'wide' | 'intimate' | 'vocalFront' | 'orbit' | 'reset') => {
    pushHistory();
    stageTracks.forEach((t, idx) => {
      const code = formatTrackBadgeCode(t);
      if (preset === 'reset') {
        updateTrackSpatial(t.id, { ...DEFAULT_SPATIAL, enabled: false });
        return;
      }
      if (preset === 'wide') {
        const az = code === 'VOC' || code === 'BAS' ? 0 : idx % 2 === 0 ? -68 : 68;
        updateTrackSpatial(t.id, { enabled: true, azimuth: az, elevation: 8, distance: 2.2, roomSize: 0.45, spread: 0.85, binaural: true, mode: 'binaural' });
      } else if (preset === 'intimate') {
        const az = Math.round(-25 + (idx / Math.max(1, stageTracks.length - 1)) * 50);
        updateTrackSpatial(t.id, { enabled: true, azimuth: az, elevation: 0, distance: 0.9, roomSize: 0.2, spread: 0.35, binaural: true, mode: 'binaural' });
      } else if (preset === 'vocalFront') {
        const isVoc = code === 'VOC';
        updateTrackSpatial(t.id, {
          enabled: true,
          azimuth: isVoc ? 0 : idx % 2 === 0 ? -50 : 50,
          elevation: isVoc ? 12 : -5,
          distance: isVoc ? 0.8 : 2.8,
          roomSize: isVoc ? 0.22 : 0.55,
          spread: isVoc ? 0.3 : 0.75,
          binaural: true,
          mode: 'binaural',
        });
      } else if (preset === 'orbit') {
        const az = Math.round(-150 + (idx / Math.max(1, stageTracks.length)) * 300);
        updateTrackSpatial(t.id, {
          enabled: true,
          azimuth: az,
          elevation: 20 * (idx % 2 === 0 ? 1 : -1),
          distance: 3.1,
          roomSize: 0.62,
          spread: 0.9,
          binaural: true,
          mode: 'hoa',
        });
      }
    });
    toast.success(`Spatial preset: ${preset === 'vocalFront' ? 'Vocal Front' : preset === 'wide' ? 'Wide Stage' : preset === 'orbit' ? '360° Orbit' : preset.toUpperCase()}`);
  };

  if (!selectedTrack) return null;

  return (
    <div className={`wb-spatial-panel ${compact ? 'is-compact' : ''}`}>
      <div className="wb-micro-title">
        <span className="is-cyan">◎ 3D STAGE · {activeNode?.code || 'MST'}</span>
        <div className="wb-pill-strip">
          <button type="button" className="wb-preset-pill" onClick={() => applyPreset('wide')}>WIDE</button>
          <button type="button" className="wb-preset-pill" onClick={() => applyPreset('intimate')}>INTIMATE</button>
          <button type="button" className="wb-preset-pill" onClick={() => applyPreset('vocalFront')}>VOCAL</button>
          <button type="button" className="wb-preset-pill" onClick={() => applyPreset('orbit')}>ORBIT</button>
          <button type="button" className="wb-preset-pill" onClick={() => applyPreset('reset')}>RESET</button>
        </div>
      </div>

      <div className="wb-spatial-canvas-box">
        <canvas
          ref={canvasRef}
          className="wb-spatial-canvas"
          role="img"
          aria-label="Interactive 3D spatial hemisphere stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
      </div>

      <div className="wb-spatial-controls">
        <label className="wb-sp-ctrl">
          <span>AZIM {Math.round(activeNode?.azimuth ?? activeSpatial.azimuth)}°</span>
          <input
            type="range"
            min={-180}
            max={180}
            step={1}
            value={activeNode?.azimuth ?? activeSpatial.azimuth}
            onChange={(e) => updateTrackSpatial(selectedTrack.id, { enabled: true, azimuth: parseFloat(e.target.value) })}
          />
        </label>
        <label className="wb-sp-ctrl">
          <span>ELEV {Math.round(activeNode?.elevation ?? activeSpatial.elevation)}°</span>
          <input
            type="range"
            min={-90}
            max={90}
            step={1}
            value={activeNode?.elevation ?? activeSpatial.elevation}
            onChange={(e) => updateTrackSpatial(selectedTrack.id, { enabled: true, elevation: parseFloat(e.target.value) })}
          />
        </label>
        <label className="wb-sp-ctrl">
          <span>DIST {(activeNode?.distance ?? activeSpatial.distance).toFixed(1)}m</span>
          <input
            type="range"
            min={0.2}
            max={MAX_STAGE_DIST}
            step={0.1}
            value={activeNode?.distance ?? activeSpatial.distance}
            onChange={(e) => updateTrackSpatial(selectedTrack.id, { enabled: true, distance: parseFloat(e.target.value) })}
          />
        </label>
        <label className="wb-sp-ctrl">
          <span>ROOM {Math.round(activeSpatial.roomSize * 100)}%</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={activeSpatial.roomSize}
            onChange={(e) => updateTrackSpatial(selectedTrack.id, { enabled: true, roomSize: parseFloat(e.target.value) })}
          />
        </label>
        <label className="wb-sp-ctrl">
          <span>SPREAD {Math.round(activeSpatial.spread * 100)}%</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={activeSpatial.spread}
            onChange={(e) => updateTrackSpatial(selectedTrack.id, { enabled: true, spread: parseFloat(e.target.value) })}
          />
        </label>
        <button
          type="button"
          className={`wb-btn-xs ${activeSpatial.binaural ? 'is-green' : ''}`}
          onClick={() =>
            updateTrackSpatial(selectedTrack.id, {
              enabled: true,
              binaural: !activeSpatial.binaural,
              mode: !activeSpatial.binaural ? 'binaural' : 'stereo',
            })
          }
        >
          {activeSpatial.binaural ? 'BINAURAL ON' : 'STEREO'}
        </button>
      </div>
    </div>
  );
};
