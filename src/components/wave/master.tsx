import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGuideOwner } from '../guide/owners';
import { visibleRect } from '../guide/registry';
import { useCoarse, useSize } from '../../hooks/use-viewport';
import { bindWheel } from '../../lib/dom/wheel';
import { useDawStore } from '../../lib/daw/store';
import {
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  isSectionEditModified,
  type DAWTrack,
  type WaveSculptMode,
  type WaveSculptState,
} from '../../lib/daw/types';
import { dawEngine } from '../../lib/daw/engine';
import { composeWaveSculpts, getTrackOwnSculpt } from '../../lib/audio/sculpt';
import { getStemColor } from '../../lib/daw/palette';
import { computeSilenceGaps } from '../../lib/daw/clips';
import { localXToRatio, type RatioRange, type Viewport } from './geometry';
import {
  drawBaseline,
  drawEditedTake,
  drawEnvelopeStroke,
  drawFadeWedges,
  drawFilledEnvelope,
  drawGhostEnvelope,
  drawGrid,
  drawHoverRing,
  drawLayerStack,
  drawPinnedOverlays,
  drawPlayedEnvelope,
  drawPlayhead,
  drawSculptCurve,
  drawSelectionOverlay,
  drawSilenceGaps,
  waveColors,
} from './draw';
import { Range } from './range';
import { useWaveGestures, type HoverPeak } from './gestures';
import { useWaveLayers, type WaveLayer, type WaveSegment } from './layers';

export interface MasterProps {
  height?: number;
  interactive?: boolean;
  showSelection?: boolean;
  audioUrl?: string;
  timelineDuration?: number;
  segments?: WaveSegment[];
  lanes?: DAWTrack[];
  selectedTrackId?: string;
  highlighted?: string[];
  peaks?: number[];
  progress?: number;
  selection?: RatioRange | null;
  onSeek?: (ratio: number) => void;
  onSelectionChange?: (selection: RatioRange) => void;
  onEditSection?: () => void;
  onSelectTrack?: (trackId: string) => void;
  onViewportChange?: (viewport: Viewport) => void;
  className?: string;
}

const TARGET_SCULPT_TRACK_ID = 'master';

export const Master: React.FC<MasterProps> = ({
  height,
  interactive = true,
  showSelection = true,
  audioUrl,
  timelineDuration,
  segments,
  lanes = [],
  selectedTrackId,
  highlighted,
  peaks: customPeaks,
  progress: customProgress,
  selection: customSelection,
  onSeek,
  onSelectionChange,
  onSelectTrack,
  onEditSection,
  onViewportChange,
  className = '',
}) => {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const { width: laneW } = useSize(boxRef);
  const isCoarse = useCoarse();

  const playheadRef = useRef<number>(useDawStore.getState().playhead);
  const savedDuration = useDawStore((state) => state.duration);
  const duration = timelineDuration ?? savedDuration;
  const setPlayhead = useDawStore((state) => state.setPlayhead);
  const setSelection = useDawStore((state) => state.setSelection);
  const takes = useDawStore((state) => state.takes);
  const tracks = useDawStore((state) => state.tracks);
  const updateTrackSculpt = useDawStore((state) => state.updateTrackSculpt);
  const resetTrackSculpt = useDawStore((state) => state.resetTrackSculpt);
  const globalSculptMode = useDawStore((state) => state.sculptMode);
  const sectionEdits = useDawStore((state) => state.sectionEdits);
  const storeSel = useDawStore((state) => state.selection);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticCacheRef = useRef<{
    w: number;
    h: number;
    dpr: number;
    zoomFactor: number;
    viewOffset: number;
    activePeaks: number[];
    rawActivePeaks: number[];
    hasSculpt: boolean;
    layers: WaveLayer[];
    boundaries: { start: number; end: number }[][];
    editId?: string;
    duration: number;
    silenceGapsKey: string;
    sectionEditsKey: string;
  } | null>(null);

  const [viewport, setViewport] = useState<Viewport>({ zoomFactor: 1.0, viewOffset: 0 });
  const { zoomFactor, viewOffset } = viewport;

  useEffect(() => {
    onViewportChange?.(viewport);
  }, [viewport, onViewportChange]);

  const masterSculpt = useMemo(() => tracks.find((t) => t.id === 'master')?.sculpt, [tracks]);
  const effectiveSculpt = useMemo<WaveSculptState>(
    () => masterSculpt ?? createDefaultWaveSculpt(),
    [masterSculpt],
  );
  const visualMasterSculpt = useMemo<WaveSculptState>(() => {
    let acc: WaveSculptState | undefined = effectiveSculpt;
    for (const edit of sectionEdits) {
      if (edit.sculpt && !isIdentityWaveSculpt(edit.sculpt)) {
        acc = composeWaveSculpts(acc, edit.sculpt);
      }
    }
    return acc ?? effectiveSculpt;
  }, [effectiveSculpt, sectionEdits]);

  const sectionVolumesVisual = useMemo<Array<{ region: [number, number]; volume: number }>>(() => {
    if (!interactive || duration <= 0 || sectionEdits.length === 0) return [];
    return sectionEdits
      .filter((edit) => Math.abs(edit.volume - 1.0) > 0.01 && edit.region.end > edit.region.start + 0.01)
      .map((edit) => ({
        region: [
          Math.max(0, Math.min(1, edit.region.start / duration)),
          Math.max(0, Math.min(1, edit.region.end / duration)),
        ] as [number, number],
        volume: edit.volume,
      }));
  }, [interactive, sectionEdits, duration]);

  const pinnedSectionOverlays = useMemo<Array<{ start: number; end: number }>>(() => {
    if (!interactive || duration <= 0 || sectionEdits.length === 0) return [];
    return sectionEdits
      .filter((edit) => isSectionEditModified(edit) && edit.region.end > edit.region.start + 0.01)
      .map((edit) => ({ start: edit.region.start, end: edit.region.end }));
  }, [interactive, sectionEdits, duration]);

  const sectionEditsKey = useMemo(
    () => pinnedSectionOverlays.map((r) => `${r.start.toFixed(2)}-${r.end.toFixed(2)}`).join(','),
    [pinnedSectionOverlays],
  );

  const activeLaneSculptsKey = useMemo(
    () =>
      JSON.stringify(
        tracks
          .filter((t) => t.id !== 'master' && t.mounted !== false && !t.muted)
          .map((t) => ({ id: t.id, sculpt: getTrackOwnSculpt(t) }))
          .filter((entry) => Boolean(entry.sculpt)),
      ),
    [tracks],
  );

  const composedMasterVisualSculpt = useMemo<WaveSculptState>(() => {
    let acc: WaveSculptState | undefined = visualMasterSculpt;
    const entries = JSON.parse(activeLaneSculptsKey) as Array<{ id: string; sculpt?: WaveSculptState }>;
    for (const entry of entries) {
      if (entry.sculpt) {
        acc = composeWaveSculpts(acc, entry.sculpt);
      }
    }
    return acc ?? visualMasterSculpt;
  }, [visualMasterSculpt, activeLaneSculptsKey]);

  const hasAnyLaneSculpt = activeLaneSculptsKey !== '[]';
  const sculptMode: WaveSculptMode = globalSculptMode ?? effectiveSculpt.mode ?? 'granular';
  const hasSculpt = useMemo(
    () =>
      interactive &&
      (!isIdentityWaveSculpt(composedMasterVisualSculpt) || sectionVolumesVisual.length > 0),
    [interactive, composedMasterVisualSculpt, sectionVolumesVisual],
  );

  const { rawActivePeaks, activePeaks, layers, boundaries } = useWaveLayers({
    audioUrl,
    customPeaks,
    interactive,
    duration,
    savedDuration,
    timelineDuration,
    segments,
    lanes,
    tracks,
    masterSculpt,
    visualMasterSculpt,
    composedMasterVisualSculpt,
    hasAnyLaneSculpt,
    sectionVolumesVisual,
  });

  const silenceGaps = useMemo(() => {
    if (!segments || duration <= 0) return [];
    return computeSilenceGaps(segments, duration);
  }, [segments, duration]);

  const silenceGapsKey = useMemo(
    () => silenceGaps.map((g) => `${g.start.toFixed(2)}-${g.end.toFixed(2)}`).join(','),
    [silenceGaps],
  );

  const effectiveRatioSelection =
    customSelection !== undefined
      ? customSelection
      : storeSel && duration > 0
        ? { start: Math.max(0, storeSel.start / duration), end: Math.min(1, storeSel.end / duration) }
        : null;

  const activeEditedTake = interactive
    ? takes.find(
        (t) =>
          t.is_active &&
          t.provenance?.target === 'master' &&
          t.provenance.region &&
          t.editing_start != null &&
          t.editing_end != null,
      )
    : undefined;

  const guideGeometry = useRef({ sculptMode, effectiveSculpt, zoomFactor, viewOffset });
  guideGeometry.current = { sculptMode, effectiveSculpt, zoomFactor, viewOffset };
  useGuideOwner({
    id: 'waveform',
    scope: 'master-waveform',
    handles: (step) => step.id === 'R5' && interactive && className.includes('board-master-waveform'),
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
          const { effectiveSculpt: sculpt, zoomFactor: zoom, viewOffset: pan } = guideGeometry.current;
          const width = bounds.width * zoom;
          const points = [
            Math.max(4, Math.min(width * 0.45, sculpt.fadeIn * width)),
            Math.max(width * 0.55, Math.min(width - 4, (1 - sculpt.fadeOut) * width)),
          ]
            .map((x) => bounds.left + x - pan * width)
            .filter((x) => x >= visible.left && x <= visible.right);
          if (!points.length) return null;
          const left = Math.max(visible.left, Math.min(...points) - 7);
          const right = Math.min(visible.right, Math.max(...points) + 7);
          return new DOMRect(left, visible.top, right - left, Math.min(14, visible.height));
        },
      };
    },
  });

  const hoverPeakRef = useRef<HoverPeak | null>(null);
  const drawRef = useRef<() => void>(() => {});

  const setHoverPeak = useCallback((next: HoverPeak | null) => {
    const prev = hoverPeakRef.current;
    if (prev === next) return;
    if (
      prev &&
      next &&
      Math.abs(prev.ratio - next.ratio) < 1e-5 &&
      Math.abs(prev.peakY - next.peakY) < 0.25
    ) {
      return;
    }
    hoverPeakRef.current = next;
    drawRef.current();
  }, []);

  const updateSelectionState = useCallback(
    (next: RatioRange) => {
      const clampedStart = Math.max(0, Math.min(next.start, 0.99));
      const clampedEnd = Math.max(clampedStart + 0.01, Math.min(next.end, 1));
      if (onSelectionChange) {
        onSelectionChange({ start: clampedStart, end: clampedEnd });
      }
      const totalDur = duration > 0 ? duration : 60;
      setSelection({
        start: clampedStart * totalDur,
        end: clampedEnd * totalDur,
      });
    },
    [duration, onSelectionChange, setSelection],
  );

  const triggerTapAtClientPos = useCallback(
    (clientX: number, _clientY: number) => {
      const canvas = canvasRef.current;
      const rect = canvas?.getBoundingClientRect();
      const x = rect ? clientX - rect.left : 0;
      const w = rect ? rect.width : 1;
      const ratio = localXToRatio(x, w, viewport);
      onSelectTrack?.('master');
      if (onSeek) {
        onSeek(ratio);
      } else {
        const totalDur = duration > 0 ? duration : 60;
        const targetTime = ratio * totalDur;
        setPlayhead(targetTime, true);
        const storeState = useDawStore.getState();
        storeState.tracks.forEach((t) => {
          if (t.id !== 'master' && t.solo) {
            storeState.updateTrackMixer(t.id, { solo: false });
          }
        });
        dawEngine.stopAuditionTake(true);
        dawEngine.seek(targetTime);
        void dawEngine.startTransport(false);
      }
    },
    [viewport, onSelectTrack, onSeek, duration, setPlayhead],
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
    showSelection,
    polarityMode: 'both',
    sculptMode,
    sculpt: effectiveSculpt,
    activePeaks,
    viewport,
    selection: effectiveRatioSelection,
    onViewportChange: setViewport,
    onSelectionChange: updateSelectionState,
    onUpdateSculpt: (patch) => updateTrackSculpt(TARGET_SCULPT_TRACK_ID, patch),
    onResetSculpt: () => resetTrackSculpt(TARGET_SCULPT_TRACK_ID),
    onTap: triggerTapAtClientPos,
    onEditSection,
    onHoverPeakChange: setHoverPeak,
    onSimpleSeek: onSeek,
  });

  const handleWheelRef = useRef(handleWheel);
  handleWheelRef.current = handleWheel;
  useEffect(() => {
    if (!interactive) return;
    return bindWheel(canvasRef.current, (event) => handleWheelRef.current(event));
  }, [interactive]);

  const renderWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const canvasRect = canvas.getBoundingClientRect();
    const parentRect = canvas.parentElement?.getBoundingClientRect();
    const w = canvasRect.width > 0 ? canvasRect.width : (parentRect?.width ?? 0);
    const h = canvasRect.height > 0 ? canvasRect.height : (parentRect?.height ?? 0);
    if (w <= 0 || h <= 0) return;

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const colors = waveColors();
    const virtualW = w * zoomFactor;
    const barCount = activePeaks.length;
    const midY = h / 2;
    const barWidth = barCount > 1 ? virtualW / (barCount - 1) : virtualW;
    const ampHeight = midY * 0.88;
    const editId = activeEditedTake
      ? `${activeEditedTake.id}:${activeEditedTake.editing_start}:${activeEditedTake.editing_end}`
      : undefined;

    const prevStatic = staticCacheRef.current;
    const needsStaticRebuild =
      !prevStatic ||
      !staticCanvasRef.current ||
      prevStatic.w !== targetW ||
      prevStatic.h !== targetH ||
      prevStatic.dpr !== dpr ||
      prevStatic.zoomFactor !== zoomFactor ||
      prevStatic.viewOffset !== viewOffset ||
      prevStatic.activePeaks !== activePeaks ||
      prevStatic.rawActivePeaks !== rawActivePeaks ||
      prevStatic.hasSculpt !== hasSculpt ||
      prevStatic.layers !== layers ||
      prevStatic.boundaries !== boundaries ||
      prevStatic.editId !== editId ||
      prevStatic.duration !== duration ||
      prevStatic.silenceGapsKey !== silenceGapsKey ||
      prevStatic.sectionEditsKey !== sectionEditsKey;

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
        sCtx.fillStyle = colors.bg;
        sCtx.fillRect(0, 0, w, h);

        sCtx.save();
        sCtx.translate(-viewOffset * zoomFactor * w, 0);

        drawGrid(sCtx, virtualW, h, zoomFactor, colors);
        if (activeEditedTake) {
          drawEditedTake(sCtx, activeEditedTake, duration, virtualW, h, colors);
        }
        drawPinnedOverlays(sCtx, pinnedSectionOverlays, duration, virtualW, h, colors);
        drawSilenceGaps(sCtx, silenceGaps, duration, virtualW, h, colors);
        drawBaseline(sCtx, virtualW, midY, barCount > 0, colors);

        if (barCount > 0) {
          if (hasSculpt && rawActivePeaks.length === barCount) {
            drawGhostEnvelope(sCtx, rawActivePeaks, barWidth, midY, ampHeight, colors);
          }
          drawFilledEnvelope(sCtx, activePeaks, barWidth, midY, ampHeight, h, layers.length > 0, colors);
          drawLayerStack(sCtx, layers, boundaries, barCount, barWidth, midY, ampHeight, getStemColor);
          drawEnvelopeStroke(sCtx, activePeaks, barWidth, midY, ampHeight, colors);
        }

        sCtx.restore();
        staticCacheRef.current = {
          w: targetW,
          h: targetH,
          dpr,
          zoomFactor,
          viewOffset,
          activePeaks,
          rawActivePeaks,
          hasSculpt,
          layers,
          boundaries,
          editId,
          duration,
          silenceGapsKey,
          sectionEditsKey,
        };
      }
    }

    if (staticCanvasRef.current && staticCanvasRef.current.width > 0 && staticCanvasRef.current.height > 0) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(staticCanvasRef.current, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = colors.bg;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.save();
    ctx.translate(-viewOffset * zoomFactor * w, 0);

    const hasSel = showSelection && Boolean(effectiveRatioSelection);
    const selStartX = hasSel && effectiveRatioSelection ? effectiveRatioSelection.start * virtualW : 0;
    const selEndX = hasSel && effectiveRatioSelection ? effectiveRatioSelection.end * virtualW : virtualW;

    const currentRatio =
      customProgress !== undefined
        ? customProgress
        : duration > 0
          ? Math.max(0, Math.min(1, playheadRef.current / duration))
          : 0;
    const playheadX = currentRatio * virtualW;

    if (barCount > 0 && !layers.length && playheadX > 0) {
      drawPlayedEnvelope(ctx, activePeaks, barWidth, midY, ampHeight, h, playheadX, colors);
    }

    if (hasSel) {
      drawSelectionOverlay(
        ctx,
        activePeaks,
        barWidth,
        midY,
        ampHeight,
        virtualW,
        h,
        selStartX,
        selEndX,
        colors,
      );
    }

    if (interactive) {
      ctx.save();
      drawFadeWedges(ctx, effectiveSculpt, sculptMode, virtualW, h, colors);
      if (sculptMode === 'curve') {
        drawSculptCurve(ctx, effectiveSculpt, hasSculpt, activeSculptNodeId, virtualW, midY, h, colors);
      } else if (hoverPeakRef.current && !activeAnchorId) {
        drawHoverRing(ctx, hoverPeakRef.current, virtualW, colors);
      }
      ctx.restore();
    }

    drawPlayhead(ctx, playheadX, h, colors);
    ctx.restore();
  }, [
    activePeaks,
    rawActivePeaks,
    hasSculpt,
    effectiveSculpt,
    sculptMode,
    activeSculptNodeId,
    activeAnchorId,
    interactive,
    customProgress,
    effectiveRatioSelection,
    showSelection,
    activeEditedTake,
    duration,
    layers,
    boundaries,
    zoomFactor,
    viewOffset,
    silenceGaps,
    silenceGapsKey,
    pinnedSectionOverlays,
    sectionEditsKey,
  ]);

  useEffect(() => {
    renderWaveform();
  }, [renderWaveform]);
  drawRef.current = renderWaveform;

  // Transient playhead subscription so 60fps playback redraws canvas without React re-renders
  useEffect(() => {
    if (customProgress !== undefined) return;
    playheadRef.current = useDawStore.getState().playhead;
    return useDawStore.subscribe((state, prev) => {
      if (state.playhead !== prev.playhead) {
        playheadRef.current = state.playhead;
        drawRef.current();
      }
    });
  }, [customProgress]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      requestAnimationFrame(() => drawRef.current());
    });
    ro.observe(canvas);
    if (canvas.parentElement) {
      ro.observe(canvas.parentElement);
    }
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={boxRef}
      className={`waveform-box ${className}`}
      style={height ? ({ '--waveform-h': `${height}px` } as React.CSSProperties) : undefined}
      onPointerLeave={() => setHoverPeak(null)}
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
        data-guide={interactive && className.includes('board-master-waveform') ? 'board.waveform' : undefined}
        tabIndex={interactive ? 0 : undefined}
        className="waveform-canvas"
        aria-label="Master waveform"
        data-lanes={layers.map((layer) => layer.id).join(',')}
        data-selected-lane={selectedTrackId}
        data-highlighted-lanes={(highlighted ?? []).join(',')}
        data-peaks={activePeaks.length}
        data-sculpted={hasSculpt ? 'true' : undefined}
        data-sculpt-mode={sculptMode}
        onDoubleClick={handleDoubleClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      />
      {interactive && zoomFactor > 1.02 && (
        <button
          type="button"
          className="waveform-zoom-reset"
          aria-label="Reset waveform zoom"
          onClick={(e) => {
            e.stopPropagation();
            setViewport({ zoomFactor: 1, viewOffset: 0 });
          }}
        >
          {zoomFactor.toFixed(1)}× ↺
        </button>
      )}
      {interactive && showSelection && effectiveRatioSelection && (
        <Range
          selection={effectiveRatioSelection}
          viewport={viewport}
          laneWidth={laneW}
          isCoarse={isCoarse}
          containerRef={canvasRef}
          className="waveform-selection-master"
          onChange={updateSelectionState}
          onTap={triggerTapAtClientPos}
        />
      )}
    </div>
  );
};
