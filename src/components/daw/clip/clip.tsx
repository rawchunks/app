import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { useGuideOwner } from '@/components/guide/owners';
import { visibleRect } from '@/components/guide/registry';
import { useCoarse, useSize } from '@/hooks/use-viewport';
import {
  extractBipolarPeaksFromUrl,
  magnitudes,
  readPeaks,
  type BipolarPeaks,
} from '@/lib/audio/peaks';
import {
  composeWaveSculpts,
  sculptBipolarPeaks,
  type GranularPeakAnchor,
  type WaveSculptState,
} from '@/lib/audio/sculpt';
import { editingClient } from '@/lib/daw/client';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import {
  buildWavePyramid,
  buildWavePyramidFromPeaks,
  getWavePyramid,
  renderWave,
  type WavePyramid,
} from '@/lib/daw/render/wave';
import { snapSeconds } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import { synthesizeTrackLayerPeaks } from '@/lib/daw/strudel/peaks';
import {
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  type AutomationLane,
  type DAWClip,
  type DAWTrack,
  type SpectralMode,
  type WaveSculptMode,
} from '@/lib/daw/types';
import { localXToRatio, type RatioRange, type Viewport } from '@/components/wave/geometry';
import { useWaveGestures, type HoverPeak } from '@/components/wave/gestures';
import { Range } from '@/components/wave/range';
import { drawClipOverlay, drawClipStatic } from './draw';

const BIN_COUNT = 512;

export interface ClipProps {
  clip: DAWClip;
  trackId?: string;
  color?: string;
  className?: string;
  enableSelection?: boolean;
  onSeek?: (targetSec: number) => void;
  onViewportChange?: (viewport: Viewport) => void;
}

export const Clip: React.FC<ClipProps> = ({
  clip,
  trackId,
  color,
  className = '',
  enableSelection = false,
  onSeek,
  onViewportChange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticCacheRef = useRef<{
    w: number;
    h: number;
    dpr: number;
    zoomFactor: number;
    viewOffset: number;
    displayPeaks: BipolarPeaks | null;
    rawPeaks: BipolarPeaks | null;
    isSculpted: boolean;
    color?: string;
    clipName: string;
  } | null>(null);

  const { width: laneW, height: laneH } = useSize(containerRef);
  const isCoarse = useCoarse();

  const [bipolarPeaks, setBipolarPeaks] = useState<BipolarPeaks | null>(() =>
    readPeaks(clip.url, BIN_COUNT, clip.offset, clip.duration),
  );
  const [localViewport, setLocalViewport] = useState<Viewport>({ zoomFactor: 1, viewOffset: 0 });

  const totalDuration = useDawStore((s) => s.duration);
  const selection = useDawStore((s) => s.selection);
  const setSelection = useDawStore((s) => s.setSelection);
  const setPlayhead = useDawStore((s) => s.setPlayhead);

  const trackSculpt = useDawStore((s) =>
    trackId ? s.tracks.find((t) => t.id === trackId)?.sculpt : undefined,
  );
  const masterSculpt = useDawStore((s) =>
    trackId && trackId !== 'master' ? s.tracks.find((t) => t.id === 'master')?.sculpt : undefined,
  );
  const globalSculptMode = useDawStore((s) => s.sculptMode);
  const updateClipSculpt = useDawStore((s) => s.updateClipSculpt);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);

  const interactive = Boolean(trackId || enableSelection);
  const showPlayhead = Boolean(interactive || onSeek);
  const effectiveDuration = totalDuration > 0 ? totalDuration : clip.duration || 30;
  const clipStartSec = clip.startTime || 0;
  const clipDurSec = Math.max(0.01, clip.duration || effectiveDuration);

  const ownSculpt = useMemo(
    () => clip.sculpt ?? trackSculpt ?? createDefaultWaveSculpt(),
    [clip.sculpt, trackSculpt],
  );
  const effectiveSculpt = useMemo(
    () => composeWaveSculpts(masterSculpt, ownSculpt),
    [masterSculpt, ownSculpt],
  );
  const sculptMode: WaveSculptMode = globalSculptMode ?? effectiveSculpt.mode ?? 'granular';
  const isSculpted = useMemo(() => !isIdentityWaveSculpt(effectiveSculpt), [effectiveSculpt]);

  const viewport = useMemo<Viewport>(() => {
    if (!trackId) return localViewport;
    const zoomFactor = Math.max(1, Math.min(8, effectiveSculpt.zoom ?? 1));
    const viewOffset = Math.max(
      0,
      Math.min(Math.max(0, 1 - 1 / zoomFactor), effectiveSculpt.panOffset ?? 0),
    );
    return { zoomFactor, viewOffset };
  }, [trackId, localViewport, effectiveSculpt.zoom, effectiveSculpt.panOffset]);

  useEffect(() => {
    onViewportChange?.(viewport);
  }, [viewport, onViewportChange]);

  const displayPeaks = useMemo(() => {
    if (!bipolarPeaks) return null;
    return isSculpted ? sculptBipolarPeaks(bipolarPeaks, effectiveSculpt) : bipolarPeaks;
  }, [bipolarPeaks, isSculpted, effectiveSculpt]);

  const activeMagnitudes = useMemo(
    () => (displayPeaks ? magnitudes(displayPeaks) : []),
    [displayPeaks],
  );
  const rawMagnitudes = useMemo(
    () => (bipolarPeaks ? magnitudes(bipolarPeaks) : []),
    [bipolarPeaks],
  );

  const clipRatioSelection = useMemo<RatioRange | null>(() => {
    if (!enableSelection || !selection || effectiveDuration <= 0) return null;
    const s = Math.max(0, Math.min(1, (selection.start - clipStartSec) / clipDurSec));
    const e = Math.max(0, Math.min(1, (selection.end - clipStartSec) / clipDurSec));
    if (e <= s + 0.004) return null;
    return { start: s, end: e };
  }, [enableSelection, selection, effectiveDuration, clipStartSec, clipDurSec]);

  // Asynchronously extract and cache canonical 512-bin bipolar peaks
  useEffect(() => {
    let isMounted = true;
    setBipolarPeaks(readPeaks(clip.url, BIN_COUNT, clip.offset, clip.duration));
    if (!clip.url) {
      setBipolarPeaks(null);
      return;
    }

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const loadPeaks = () => {
      extractBipolarPeaksFromUrl(clip.url, BIN_COUNT, clip.offset, clip.duration)
        .then((peaks) => {
          if (isMounted) setBipolarPeaks(peaks);
        })
        .catch((err) => {
          if (!isMounted) return;
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            retryTimer = setTimeout(loadPeaks, 80);
            return;
          }
          console.warn(`[Clip] Peak extraction error for ${clip.name}:`, err);
        });
    };
    loadPeaks();

    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [clip.url, clip.name, clip.offset, clip.duration]);

  // Preserve R5 guide owner for Smooth fade handles
  const guideGeometry = useRef({ sculptMode, effectiveSculpt, viewport });
  guideGeometry.current = { sculptMode, effectiveSculpt, viewport };
  useGuideOwner({
    id: 'waveform',
    scope: `${trackId ?? 'preview'}:${clip.id}`,
    handles: (step) => step.id === 'R5' && enableSelection,
    prepare: () => {
      if (sculptMode !== 'curve') {
        return {
          target: 'board.sculpt-mode',
          description: 'Choose Smooth to use the fade handles.',
          retry: () => guideGeometry.current.sculptMode === 'curve',
        };
      }
      return {
        target: 'board.waveform',
        rect: () => {
          const canvas = canvasRef.current;
          if (!canvas) return null;
          const visible = visibleRect(canvas);
          if (!visible) return null;
          const bounds = canvas.getBoundingClientRect();
          const { effectiveSculpt: sculpt, viewport: vp } = guideGeometry.current;
          const virtualWidth = bounds.width * vp.zoomFactor;
          const translation = vp.viewOffset * virtualWidth;
          const handles = [
            Math.max(4, Math.min(virtualWidth * 0.45, sculpt.fadeIn * virtualWidth)),
            Math.max(virtualWidth * 0.55, Math.min(virtualWidth - 4, (1 - sculpt.fadeOut) * virtualWidth)),
          ]
            .map((x) => bounds.left + x - translation)
            .filter((x) => x >= visible.left && x <= visible.right);
          if (!handles.length) return null;
          const left = Math.max(visible.left, Math.min(...handles) - 7);
          const right = Math.min(visible.right, Math.max(...handles) + 7);
          return new DOMRect(left, visible.top, right - left, Math.min(14, visible.height));
        },
      };
    },
  });

  const playheadRef = useRef<number>(useDawStore.getState().playhead);
  const hoverPeakRef = useRef<HoverPeak | null>(null);
  const drawRef = useRef<() => void>(() => {});

  const setHoverPeak = useCallback((next: HoverPeak | null) => {
    const prev = hoverPeakRef.current;
    if (prev === next) return;
    if (
      prev &&
      next &&
      Math.abs(prev.ratio - next.ratio) < 1e-5 &&
      Math.abs(prev.peakY - next.peakY) < 0.25 &&
      prev.polarity === next.polarity
    ) {
      return;
    }
    hoverPeakRef.current = next;
    drawRef.current();
  }, []);

  const seekAndPlayAtSec = useCallback(
    (targetSec: number) => {
      const clampedSec = Math.max(0, Math.min(effectiveDuration, targetSec));
      setPlayhead(clampedSec, true);
      if (onSeek) {
        onSeek(clampedSec);
        return;
      }
      if (trackId && trackId !== 'master') {
        useDawStore.getState().setSelectedTrackId(trackId);
        dawEngine.auditionTrack(trackId, clampedSec);
        return;
      }
      dawEngine.stopAuditionTake(true);
      dawEngine.seek(clampedSec);
      void dawEngine.startTransport(false);
    },
    [effectiveDuration, onSeek, setPlayhead, trackId],
  );

  const handleTap = useCallback(
    (clientX: number, _clientY: number) => {
      const canvas = canvasRef.current;
      const rect = canvas?.getBoundingClientRect();
      const x = rect ? clientX - rect.left : 0;
      const w = rect ? rect.width : 1;
      const ratio = localXToRatio(x, w, viewport);
      seekAndPlayAtSec(clipStartSec + ratio * clipDurSec);
    },
    [viewport, seekAndPlayAtSec, clipStartSec, clipDurSec],
  );

  const handleViewportChange = useCallback(
    (next: Viewport) => {
      if (trackId) {
        updateClipSculpt(trackId, clip.id, { zoom: next.zoomFactor, panOffset: next.viewOffset });
      } else {
        setLocalViewport(next);
      }
    },
    [trackId, clip.id, updateClipSculpt],
  );

  const handleSelectionChange = useCallback(
    (next: RatioRange) => {
      const clampedStart = Math.max(0, Math.min(next.start, 0.99));
      const clampedEnd = Math.max(clampedStart + 0.01, Math.min(next.end, 1));
      const startSec = Math.max(0, Math.min(effectiveDuration, clipStartSec + clampedStart * clipDurSec));
      const endSec = Math.max(startSec, Math.min(effectiveDuration, clipStartSec + clampedEnd * clipDurSec));
      setSelection({
        start: Number(startSec.toFixed(2)),
        end: Number(endSec.toFixed(2)),
      });
    },
    [effectiveDuration, clipStartSec, clipDurSec, setSelection],
  );

  const handleUpdateSculpt = useCallback(
    (patch: Partial<WaveSculptState>) => {
      if (!trackId) return;
      const hasMasterOverlay =
        trackId !== 'master' && Boolean(masterSculpt && !isIdentityWaveSculpt(masterSculpt));
      if (!hasMasterOverlay || !masterSculpt) {
        updateClipSculpt(trackId, clip.id, patch);
        return;
      }

      const nextPatch: Partial<WaveSculptState> = { ...patch };
      if (patch.nodes) {
        nextPatch.nodes = patch.nodes.map((node, idx) => {
          const masterNode = masterSculpt.nodes?.[idx];
          return {
            ...node,
            gainDb: Math.max(
              -24,
              Math.min(12, Number((node.gainDb - (masterNode?.gainDb ?? 0)).toFixed(2))),
            ),
            warpOffset: Math.max(
              -0.35,
              Math.min(0.35, Number((node.warpOffset - (masterNode?.warpOffset ?? 0)).toFixed(3))),
            ),
          };
        });
      }

      if (patch.anchors) {
        const masterAnchors =
          masterSculpt.anchors && masterSculpt.anchors.length > 0
            ? masterSculpt.anchors
            : (masterSculpt.granularAnchors ?? []);
        const masterById = new Map(masterAnchors.map((a) => [a.id, a]));
        const ownAnchors: GranularPeakAnchor[] = [];
        for (const anchor of patch.anchors) {
          const ma = masterById.get(anchor.id);
          if (!ma) {
            ownAnchors.push(anchor);
            continue;
          }
          const deltaGain = Number((anchor.gainDb - (ma.gainDb || 0)).toFixed(2));
          const deltaShift = Number((anchor.timeShift - (ma.timeShift || 0)).toFixed(3));
          const deltaBend = Number((anchor.bend - (ma.bend || 0)).toFixed(2));
          const unchanged =
            Math.abs(deltaGain) <= 0.05 &&
            Math.abs(deltaShift) <= 0.0005 &&
            Math.abs(deltaBend) <= 0.01 &&
            anchor.radius === ma.radius &&
            anchor.smash === ma.smash &&
            anchor.smooth === ma.smooth &&
            anchor.sharpen === ma.sharpen;
          if (!unchanged) {
            ownAnchors.push({
              ...anchor,
              gainDb: Math.max(-24, Math.min(18, deltaGain)),
              timeShift: Math.max(-0.65, Math.min(0.65, deltaShift)),
              bend: Math.max(-1, Math.min(1, deltaBend)),
            });
          }
        }
        nextPatch.anchors = ownAnchors;
      }

      updateClipSculpt(trackId, clip.id, nextPatch);
    },
    [trackId, clip.id, masterSculpt, updateClipSculpt],
  );

  const handleResetSculpt = useCallback(() => {
    if (!trackId) return;
    if (!isIdentityWaveSculpt(ownSculpt)) {
      resetTrackSculpt(trackId, clip.id);
    } else if (trackId !== 'master' && !isIdentityWaveSculpt(masterSculpt)) {
      resetTrackSculpt('master');
    }
  }, [trackId, clip.id, ownSculpt, masterSculpt, resetTrackSculpt]);

  const handleSimpleSeek = useCallback(
    (ratio: number) => {
      seekAndPlayAtSec(clipStartSec + ratio * clipDurSec);
    },
    [seekAndPlayAtSec, clipStartSec, clipDurSec],
  );

  const {
    activeSculptNodeId,
    activeAnchorId,
    suppressNextClickRef,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleDoubleClick,
  } = useWaveGestures({
    canvasRef,
    interactive,
    showSelection: enableSelection,
    polarityMode: 'lobe',
    sculptMode,
    sculpt: effectiveSculpt,
    activePeaks: activeMagnitudes,
    viewport,
    selection: clipRatioSelection,
    onViewportChange: handleViewportChange,
    onSelectionChange: handleSelectionChange,
    onUpdateSculpt: handleUpdateSculpt,
    onResetSculpt: handleResetSculpt,
    onTap: handleTap,
    onEditSection: handleResetSculpt,
    onHoverPeakChange: setHoverPeak,
    onSimpleSeek: onSeek ? handleSimpleSeek : undefined,
  });

  const renderClip = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const rect = container.getBoundingClientRect();
    const w = Math.floor(rect.width > 0 ? rect.width : laneW);
    const h = Math.floor(rect.height > 0 ? rect.height : laneH);
    if (w <= 0 || h <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prevStatic = staticCacheRef.current;
    const needsStaticRebuild =
      !prevStatic ||
      !staticCanvasRef.current ||
      prevStatic.w !== targetW ||
      prevStatic.h !== targetH ||
      prevStatic.dpr !== dpr ||
      prevStatic.zoomFactor !== viewport.zoomFactor ||
      prevStatic.viewOffset !== viewport.viewOffset ||
      prevStatic.displayPeaks !== displayPeaks ||
      prevStatic.rawPeaks !== bipolarPeaks ||
      prevStatic.isSculpted !== isSculpted ||
      prevStatic.color !== color ||
      prevStatic.clipName !== clip.name;

    if (needsStaticRebuild && typeof document !== 'undefined') {
      if (!staticCanvasRef.current) {
        staticCanvasRef.current = document.createElement('canvas');
      }
      const sCanvas = staticCanvasRef.current;
      if (sCanvas.width !== targetW || sCanvas.height !== targetH) {
        sCanvas.width = targetW;
        sCanvas.height = targetH;
      }
      const sCtx = sCanvas.getContext('2d');
      if (sCtx) {
        sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawClipStatic(sCtx, {
          w,
          h,
          viewport,
          displayPeaks,
          rawPeaks: bipolarPeaks,
          rawMagnitudes,
          isSculpted,
          color,
          clipName: clip.name,
        });
        staticCacheRef.current = {
          w: targetW,
          h: targetH,
          dpr,
          zoomFactor: viewport.zoomFactor,
          viewOffset: viewport.viewOffset,
          displayPeaks,
          rawPeaks: bipolarPeaks,
          isSculpted,
          color,
          clipName: clip.name,
        };
      }
    }

    if (staticCanvasRef.current && staticCanvasRef.current.width > 0 && staticCanvasRef.current.height > 0) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.drawImage(staticCanvasRef.current, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawClipStatic(ctx, {
        w,
        h,
        viewport,
        displayPeaks,
        rawPeaks: bipolarPeaks,
        rawMagnitudes,
        isSculpted,
        color,
        clipName: clip.name,
      });
    }

    const ph = playheadRef.current;
    const playheadRatio =
      showPlayhead && clipDurSec > 0 && ph >= clipStartSec && ph <= clipStartSec + clipDurSec
        ? (ph - clipStartSec) / clipDurSec
        : null;

    drawClipOverlay(ctx, {
      w,
      h,
      viewport,
      displayPeaks,
      rawPeaks: bipolarPeaks,
      activeMagnitudes,
      selection: clipRatioSelection,
      enableSelection,
      hasTrack: Boolean(trackId),
      sculpt: effectiveSculpt,
      sculptMode,
      isSculpted,
      activeNodeId: activeSculptNodeId,
      activeAnchorId,
      hoverPeak: hoverPeakRef.current,
      playheadRatio,
    });
  }, [
    laneW,
    laneH,
    viewport,
    displayPeaks,
    bipolarPeaks,
    rawMagnitudes,
    activeMagnitudes,
    isSculpted,
    color,
    clip.name,
    showPlayhead,
    clipStartSec,
    clipDurSec,
    clipRatioSelection,
    enableSelection,
    trackId,
    effectiveSculpt,
    sculptMode,
    activeSculptNodeId,
    activeAnchorId,
  ]);

  useEffect(() => {
    renderClip();
  }, [renderClip]);
  drawRef.current = renderClip;

  // Transient 60fps playhead subscription without React re-renders
  useEffect(() => {
    if (!showPlayhead) return;
    playheadRef.current = useDawStore.getState().playhead;
    return useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead) {
        playheadRef.current = state.playhead;
        drawRef.current();
      }
    });
  }, [showPlayhead]);

  return (
    <div
      ref={containerRef}
      className={`stem-clip-waveform-container ${className}`.trim()}
      onPointerLeave={() => setHoverPeak(null)}
      onClick={interactive ? (e) => e.stopPropagation() : undefined}
      onClickCapture={(e) => {
        if (suppressNextClickRef.current) {
          suppressNextClickRef.current = false;
          e.stopPropagation();
          e.preventDefault();
        }
      }}
    >
      <canvas
        ref={canvasRef}
        data-guide={enableSelection ? 'board.waveform' : undefined}
        tabIndex={enableSelection ? 0 : undefined}
        aria-label={enableSelection ? 'Lane waveform' : undefined}
        className="stem-clip-waveform-canvas"
        data-peaks={displayPeaks?.bins ?? 0}
        data-sculpted={isSculpted ? 'true' : 'false'}
        data-sculpt-mode={sculptMode}
        onWheel={trackId ? handleWheel : undefined}
        onPointerDown={interactive || onSeek ? handlePointerDown : undefined}
        onPointerMove={interactive ? handlePointerMove : undefined}
        onPointerUp={interactive ? handlePointerUp : undefined}
        onPointerCancel={interactive ? handlePointerUp : undefined}
        onDoubleClick={trackId ? handleDoubleClick : undefined}
      />
      {enableSelection && clipRatioSelection && (
        <Range
          selection={clipRatioSelection}
          viewport={viewport}
          laneWidth={laneW}
          isCoarse={isCoarse}
          containerRef={canvasRef}
          onChange={handleSelectionChange}
          onTap={handleTap}
        />
      )}
    </div>
  );
};

export interface StageWaveProps {
  songId: string;
  track?: DAWTrack;
  trackId: string;
  clip?: DAWClip;
  audioUrl?: string;
  totalDuration: number;
  viewStart: number;
  viewEnd: number;
  color: string;
  rmsColor?: string;
  stereoSplit?: boolean;
  spectralMode?: SpectralMode;
  showAutomation?: boolean;
  automationLane?: AutomationLane | null;
  interactive?: boolean;
  guideAnchor?: string;
  onSelectTrack?: () => void;
  onSeek?: (sec: number) => void;
  onClearActiveExtracted?: () => void;
  onZoomWheel?: (deltaY: number, anchorRatio: number) => void;
}

interface SpectralBox {
  startSec: number;
  endSec: number;
  lowHz: number;
  highHz: number;
}

const SPEC_MIN_HZ = 60;
const SPEC_MAX_HZ = 16000;

function yRatioToHz(yRatio: number): number {
  const clamped = Math.max(0, Math.min(1, 1 - yRatio));
  const hz = SPEC_MIN_HZ * Math.pow(SPEC_MAX_HZ / SPEC_MIN_HZ, clamped);
  return Math.round(hz);
}

function hzToYRatio(hz: number): number {
  const clamped = Math.max(SPEC_MIN_HZ, Math.min(SPEC_MAX_HZ, hz));
  const norm = Math.log(clamped / SPEC_MIN_HZ) / Math.log(SPEC_MAX_HZ / SPEC_MIN_HZ);
  return Math.max(0, Math.min(1, 1 - norm));
}

function formatHzLabel(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)}k` : `${Math.round(hz)}`;
}

function peaksToPyramid(id: string, peaks: BipolarPeaks, duration: number): WavePyramid {
  const n = peaks.bins;
  const mins = new Float32Array(n);
  const maxs = new Float32Array(n);
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mins[i] = peaks.mins[i];
    maxs[i] = peaks.maxs[i];
    rms[i] = Math.max(Math.abs(peaks.mins[i]), Math.abs(peaks.maxs[i])) * 0.62;
  }
  return buildWavePyramidFromPeaks(id, mins, maxs, rms, duration);
}

export const StageWave: React.FC<StageWaveProps> = ({
  songId,
  track,
  trackId,
  clip,
  audioUrl,
  totalDuration,
  viewStart,
  viewEnd,
  color,
  rmsColor,
  stereoSplit = false,
  spectralMode = 'wave',
  showAutomation = false,
  automationLane = null,
  interactive = true,
  guideAnchor,
  onSelectTrack,
  onSeek,
  onClearActiveExtracted,
  onZoomWheel,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { width: cssW, height: cssH } = useSize(wrapRef);

  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const snapToGrid = useDawStore((s) => s.snapToGrid);
  const gridSnap = useDawStore((s) => s.gridSnap);
  const setSelection = useDawStore((s) => s.setSelection);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const removeAutomationPoint = useDawStore((s) => s.removeAutomationPoint);

  const safeDur = Math.max(totalDuration, 1);
  const resolvedUrl = audioUrl || clip?.url || track?.originalUrl || '';
  const clipId = clip?.id || `clip-${trackId}`;
  const clipOffset = clip?.offset ?? 0;
  const clipDuration = clip?.duration ?? safeDur;
  const cacheKey = `${trackId}:${resolvedUrl}:${clipOffset.toFixed(2)}:${clipDuration.toFixed(2)}:${stereoSplit ? 'st' : 'mo'}`;

  const [pyramid, setPyramid] = useState<WavePyramid | null>(() => {
    const cached = getWavePyramid(cacheKey);
    if (cached) return cached;
    if (resolvedUrl) {
      const mem = readPeaks(resolvedUrl, 512, clipOffset, clipDuration);
      if (mem) return peaksToPyramid(cacheKey, mem, safeDur);
    }
    return null;
  });

  const [spectralBox, setSpectralBox] = useState<SpectralBox | null>(null);
  const [unmasking, setUnmasking] = useState(false);

  // Hydrate real stereo/mono WavePyramid from decoded AudioBuffer or bipolar peaks (ZERO fake waveforms)
  useEffect(() => {
    let cancelled = false;
    const hit = getWavePyramid(cacheKey);
    if (hit && (!stereoSplit || hit.stereo)) {
      setPyramid(hit);
      return;
    }

    const decoded = dawEngine.getClipAudioBuffer(trackId, clipId);
    if (decoded && decoded.length > 0) {
      const left = decoded.getChannelData(0);
      const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : undefined;
      const built = buildWavePyramid(cacheKey, left, right, decoded.duration || safeDur);
      setPyramid(built);
      return;
    }

    if (resolvedUrl) {
      void extractBipolarPeaksFromUrl(resolvedUrl, 1024, clipOffset, clipDuration)
        .then((peaks) => {
          if (cancelled || !peaks || peaks.bins <= 0) return;
          const postBuf = dawEngine.getClipAudioBuffer(trackId, clipId);
          if (postBuf && postBuf.length > 0 && stereoSplit && postBuf.numberOfChannels > 1) {
            setPyramid(
              buildWavePyramid(
                cacheKey,
                postBuf.getChannelData(0),
                postBuf.getChannelData(1),
                postBuf.duration || safeDur,
              ),
            );
          } else {
            setPyramid(peaksToPyramid(cacheKey, peaks, safeDur));
          }
        })
        .catch(() => {});
    } else if (
      track &&
      (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel')
    ) {
      const synthVals = synthesizeTrackLayerPeaks(track, 256);
      if (synthVals.length > 0) {
        const n = synthVals.length;
        const mins = new Float32Array(n);
        const maxs = new Float32Array(n);
        const rms = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const v = synthVals[i] || 0;
          maxs[i] = v;
          mins[i] = -v;
          rms[i] = v * 0.62;
        }
        setPyramid(buildWavePyramidFromPeaks(cacheKey, mins, maxs, rms, safeDur));
      }
    }

    return () => {
      cancelled = true;
    };
  }, [cacheKey, resolvedUrl, trackId, clipId, clipOffset, clipDuration, safeDur, stereoSplit, track, bpm]);

  // Paint waveform + spectral overlay + automation curve via renderWave
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || cssW <= 0 || cssH <= 0) return;
    renderWave(canvas, {
      pyramid,
      duration: safeDur,
      viewStart,
      viewEnd,
      color,
      rmsColor: rmsColor || 'rgba(220, 255, 240, 0.72)',
      background: '#05080c',
      stereoSplit,
      spectralMode,
      automationLane: showAutomation ? automationLane : null,
      showAutomationLabels: showAutomation && cssH >= 64,
    });
  }, [
    pyramid,
    safeDur,
    viewStart,
    viewEnd,
    color,
    rmsColor,
    stereoSplit,
    spectralMode,
    showAutomation,
    automationLane,
    cssW,
    cssH,
  ]);

  const dragRef = useRef<
    | { kind: 'auto'; pointId: string; rect: DOMRect }
    | { kind: 'spectral'; originSec: number; originHz: number; rect: DOMRect; moved: boolean }
    | { kind: 'select'; originSec: number; startX: number; rect: DOMRect; moved: boolean }
    | null
  >(null);

  const clientToSec = useCallback(
    (clientX: number, rect: DOMRect, applySnap = false): number => {
      const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
      const raw = viewStart + ratio * Math.max(0.01, viewEnd - viewStart);
      const clamped = Math.max(0, Math.min(safeDur, raw));
      return applySnap
        ? snapSeconds(clamped, bpm, gridSnap, { enabled: snapToGrid, timeSignature })
        : clamped;
    },
    [viewStart, viewEnd, safeDur, bpm, gridSnap, snapToGrid, timeSignature],
  );

  const hitTestAutomationPoint = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      if (!showAutomation || !automationLane?.points.length || rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const span = Math.max(0.001, viewEnd - viewStart);
      const trim = automationLane.trimOffset || 0;
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      for (const pt of automationLane.points) {
        const px = ((pt.time - viewStart) / span) * rect.width;
        const eff = Math.max(0, Math.min(1, pt.value + trim));
        const py = rect.height - 10 - eff * (rect.height - 20);
        if (Math.hypot(localX - px, localY - py) <= 12) {
          return pt;
        }
      }
      return null;
    },
    [showAutomation, automationLane, viewStart, viewEnd],
  );

  const selectTrack = useCallback(() => {
    useDawStore.getState().setSelectedTrackId(trackId);
    onSelectTrack?.();
  }, [trackId, onSelectTrack]);

  const pointerHandledClickRef = useRef(false);

  const safeSetCapture = (canvas: HTMLCanvasElement, pointerId: number) => {
    if (typeof canvas.setPointerCapture === 'function') {
      try {
        canvas.setPointerCapture(pointerId);
      } catch {}
    }
  };

  const safeReleaseCapture = (canvas: HTMLCanvasElement, pointerId: number) => {
    if (
      typeof canvas.hasPointerCapture === 'function' &&
      canvas.hasPointerCapture(pointerId)
    ) {
      try {
        canvas.releasePointerCapture(pointerId);
      } catch {}
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || e.button !== 0) return;
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    selectTrack();

    // 1. Interactive Automation Curve Mode
    if (showAutomation) {
      const hit = hitTestAutomationPoint(e.clientX, e.clientY, rect);
      const sec = clientToSec(e.clientX, rect, false);
      const yRatio = Math.max(0, Math.min(1, (e.clientY - rect.top - 10) / Math.max(1, rect.height - 20)));
      const val = Number(Math.max(0, Math.min(1, 1 - yRatio)).toFixed(3));
      const pointId = hit?.id ?? `pt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      setAutomationPoint(trackId, 'volume', { id: pointId, time: Number(sec.toFixed(3)), value: hit ? hit.value : val });
      dragRef.current = { kind: 'auto', pointId, rect };
      safeSetCapture(canvas, e.pointerId);
      return;
    }

    // 2. Interactive Spectral Unmasking Brush Mode
    if (spectralMode !== 'wave') {
      const originSec = clientToSec(e.clientX, rect, false);
      const originHz = yRatioToHz((e.clientY - rect.top) / rect.height);
      dragRef.current = { kind: 'spectral', originSec, originHz, rect, moved: false };
      safeSetCapture(canvas, e.pointerId);
      return;
    }

    // 3. Direct Drag-to-Select Region / Click-to-Seek
    const originSec = clientToSec(e.clientX, rect, snapToGrid);
    dragRef.current = { kind: 'select', originSec, startX: e.clientX, rect, moved: false };
    safeSetCapture(canvas, e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const active = dragRef.current;
    if (!active) return;

    if (active.kind === 'auto') {
      const sec = clientToSec(e.clientX, active.rect, false);
      const yRatio = Math.max(
        0,
        Math.min(1, (e.clientY - active.rect.top - 10) / Math.max(1, active.rect.height - 20)),
      );
      const val = Number(Math.max(0, Math.min(1, 1 - yRatio)).toFixed(3));
      setAutomationPoint(trackId, 'volume', {
        id: active.pointId,
        time: Number(sec.toFixed(3)),
        value: val,
      });
      return;
    }

    if (active.kind === 'spectral') {
      const curSec = clientToSec(e.clientX, active.rect, false);
      const curHz = yRatioToHz((e.clientY - active.rect.top) / active.rect.height);
      const startSec = Math.min(active.originSec, curSec);
      const endSec = Math.max(active.originSec, curSec);
      const lowHz = Math.min(active.originHz, curHz);
      const highHz = Math.max(active.originHz, curHz);
      if (endSec - startSec >= 0.2 && highHz - lowHz >= 40) {
        active.moved = true;
        setSpectralBox({ startSec, endSec, lowHz, highHz });
      }
      return;
    }

    if (active.kind === 'select') {
      if (!active.moved && Math.abs(e.clientX - active.startX) < 5) return;
      active.moved = true;
      const curSec = clientToSec(e.clientX, active.rect, snapToGrid);
      const start = Math.min(active.originSec, curSec);
      const end = Math.max(active.originSec, curSec);
      if (end - start >= 0.2) {
        onClearActiveExtracted?.();
        setSelection({
          start: Number(start.toFixed(2)),
          end: Number(end.toFixed(2)),
        });
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    safeReleaseCapture(e.currentTarget, e.pointerId);

    pointerHandledClickRef.current = true;
    if ((active.kind === 'select' || active.kind === 'spectral') && !active.moved) {
      selectTrack();
      const targetSec = clientToSec(e.clientX, active.rect, false);
      if (onSeek) {
        onSeek(targetSec);
      } else {
        dawEngine.seek(targetSec);
        setPlayhead(targetSec, true);
      }
    }
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    if (pointerHandledClickRef.current) {
      pointerHandledClickRef.current = false;
      return;
    }
    selectTrack();
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0) {
      const targetSec = clientToSec(e.clientX, rect, false);
      if (onSeek) {
        onSeek(targetSec);
      } else {
        dawEngine.seek(targetSec);
        setPlayhead(targetSec, true);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!showAutomation) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestAutomationPoint(e.clientX, e.clientY, rect);
    if (hit) {
      removeAutomationPoint(trackId, 'volume', hit.id);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!onZoomWheel || (!e.ctrlKey && !e.metaKey)) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
    onZoomWheel(e.deltaY, ratio);
  };

  const handleRunUnmask = async () => {
    if (!spectralBox || unmasking) return;
    setUnmasking(true);
    try {
      const res = await editingClient.unmask({
        songId,
        audioUrl: resolvedUrl || undefined,
        mode: 'unmask',
        startSec: Number(spectralBox.startSec.toFixed(2)),
        endSec: Number(spectralBox.endSec.toFixed(2)),
        lowHz: spectralBox.lowHz,
        highHz: spectralBox.highHz,
        gainDb: -18,
        persist: false,
      });

      let nextUrl: string | null =
        typeof res.targetAudioUrl === 'string' && res.targetAudioUrl ? res.targetAudioUrl : null;
      if (!nextUrl && typeof res.targetWavBase64 === 'string' && res.targetWavBase64) {
        const binary = atob(res.targetWavBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        nextUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      }

      if (nextUrl) {
        const store = useDawStore.getState();
        store.pushHistory();
        const existingClip = track?.clips[0];
        if (existingClip) {
          store.updateClip(trackId, existingClip.id, { url: nextUrl });
          void dawEngine.loadClip(
            trackId,
            existingClip.id,
            nextUrl,
            existingClip.startTime,
            existingClip.offset,
            existingClip.duration,
          );
        }
      }

      toast.success(
        `Unmasked ${formatHzLabel(spectralBox.lowHz)}–${formatHzLabel(spectralBox.highHz)}Hz`,
      );
      setSpectralBox(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Spectral unmasking failed');
    } finally {
      setUnmasking(false);
    }
  };

  const span = Math.max(0.01, viewEnd - viewStart);
  const specStyle = spectralBox
    ? {
        left: `${Math.max(0, Math.min(100, ((spectralBox.startSec - viewStart) / span) * 100))}%`,
        width: `${Math.max(1, Math.min(100, ((spectralBox.endSec - spectralBox.startSec) / span) * 100))}%`,
        top: `${hzToYRatio(spectralBox.highHz) * 100}%`,
        height: `${Math.max(8, (hzToYRatio(spectralBox.lowHz) - hzToYRatio(spectralBox.highHz)) * 100)}%`,
      }
    : null;

  // Keep dspHost referenced cleanly so 120Hz consumers share single clock source
  void dspHost;

  return (
    <div ref={wrapRef} className="c1-stage-wave">
      <canvas
        ref={canvasRef}
        data-guide={guideAnchor}
        className={`c1-stage-wave-canvas ${showAutomation ? 'is-auto' : spectralMode !== 'wave' ? 'is-spec' : ''}`}
        onClick={handleCanvasClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
      />

      {spectralMode !== 'wave' && spectralBox && specStyle && (
        <div
          className="c1-spectral-box"
          style={specStyle}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="c1-spectral-box-bar">
            <button
              type="button"
              className="c1-btn c1-btn-xs c1-btn-cyan"
              disabled={unmasking}
              onClick={() => void handleRunUnmask()}
            >
              {unmasking ? <Loader2 size={10} className="song-spin" /> : <Sparkles size={10} />}
              <span>
                UNMASK {formatHzLabel(spectralBox.lowHz)}–{formatHzLabel(spectralBox.highHz)}Hz
              </span>
            </button>
            <button
              type="button"
              className="c1-btn c1-btn-xs"
              onClick={() => setSpectralBox(null)}
              aria-label="Clear spectral selection"
            >
              <X size={10} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
