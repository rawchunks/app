import type React from 'react';
import { useCallback, useRef, useState } from 'react';
import type {
  GranularPeakAnchor,
  WaveSculptMode,
  WaveSculptState,
} from '../../lib/audio/sculpt';
import {
  localXToRatio,
  ratioToLocalX,
  type RatioRange,
  type Viewport,
} from './geometry';

export const GESTURE_CONFIG = {
  defaultAnchorRadius: 0.012,
  minAnchorRadius: 0.003,
  maxAnchorRadius: 0.08,
  newAnchorMinRadius: 0.004,
  newAnchorMaxRadius: 0.016,
  wheelRadiusStep: 0.003,
  maxZoom: 6.0,
  wheelZoomStep: 1.18,
  holdDelayMs: 150,
  tapMaxElapsedMs: 180,
  createTapMaxElapsedMs: 240,
  tapMaxMovePx: 5,
  touchMoveThresholdPx: 6,
  maxAnchors: 24,
  fadeHitZonePx: 13,
  fadeTopMaxPx: 16,
  timeShiftFactor: 0.55,
  bendFactor: 0.72,
  gainMinDb: -24,
  gainMaxDb: 18,
  curveGainMaxDb: 12,
  warpBound: 0.35,
  fadeMax: 0.45,
} as const;

export type PolarityMode = 'both' | 'lobe';

export interface HoverPeak {
  ratio: number;
  peakY: number;
  polarity?: 'both' | 'upper' | 'lower';
}

export interface WaveGestureOptions {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  interactive: boolean;
  showSelection: boolean;
  polarityMode: PolarityMode;
  sculptMode: WaveSculptMode;
  sculpt: WaveSculptState;
  activePeaks: ArrayLike<number>;
  viewport: Viewport;
  selection: RatioRange | null;
  onViewportChange: (next: Viewport) => void;
  onSelectionChange: (next: RatioRange) => void;
  onUpdateSculpt: (patch: Partial<WaveSculptState>) => void;
  onResetSculpt: () => void;
  onTap: (clientX: number, clientY: number) => void;
  onEditSection?: () => void;
  onHoverPeakChange: (next: HoverPeak | null) => void;
  onSimpleSeek?: (ratio: number) => void;
}

type DragKind = 'none' | 'pinch' | 'start' | 'end' | 'pan' | 'create' | 'sculpt' | 'anchor' | 'fadeIn' | 'fadeOut';

interface DragState {
  mode: DragKind;
  startX: number;
  startY?: number;
  startRatio: number;
  initialSel: RatioRange;
  sculptNodeId?: string;
  anchorId?: string;
  anchorsSnapshot?: GranularPeakAnchor[];
  pendingAnchor?: GranularPeakAnchor;
  isNewAnchor?: boolean;
  grabSide?: number;
  initialGainDb?: number;
  initialWarpOffset?: number;
  initialTimeShift?: number;
  initialBend?: number;
  initialSmash?: number;
  initialSmooth?: number;
  initialSharpen?: number;
  moved?: boolean;
  held?: boolean;
  downTime?: number;
  alreadySeeked?: boolean;
}

function isTouchInput(pointerType: string): boolean {
  return (
    pointerType === 'touch' ||
    (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches))
  );
}

function selectionEdgeZone(selStartX: number, selEndX: number): number {
  const selWidthPx = Math.max(0, selEndX - selStartX);
  return Math.min(10, Math.max(3, selWidthPx * 0.2));
}

export function useWaveGestures(options: WaveGestureOptions) {
  const {
    canvasRef,
    interactive,
    showSelection,
    polarityMode,
    sculptMode,
    sculpt,
    activePeaks,
    viewport,
    selection,
    onViewportChange,
    onSelectionChange,
    onUpdateSculpt,
    onResetSculpt,
    onTap,
    onEditSection,
    onHoverPeakChange,
    onSimpleSeek,
  } = options;

  const [activeSculptNodeId, setActiveSculptNodeId] = useState<string | null>(null);
  const [activeAnchorId, setActiveAnchorId] = useState<string | null>(null);

  const activePointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartDist = useRef<number>(0);
  const pinchStartZoom = useRef<number>(1.0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextClickRef = useRef<boolean>(false);

  const dragRef = useRef<DragState>({
    mode: 'none',
    startX: 0,
    startRatio: 0,
    initialSel: { start: 0, end: 1 },
  });

  const clearHoldTimer = () => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const findNearestSculptNode = useCallback(
    (localX: number, localY: number, width: number, heightPx: number, maxPixelDist: number) => {
      const midY = heightPx / 2;
      const ampScale = midY * 0.78;
      let bestNode = sculpt.nodes[0];
      let bestDist = Infinity;
      for (const node of sculpt.nodes) {
        const effPos = Math.max(0.01, Math.min(0.99, node.position + (node.warpOffset || 0)));
        const nx = ratioToLocalX(effPos, width, viewport);
        const ny = Math.max(5, Math.min(heightPx - 5, midY - (node.gainDb / 18) * ampScale));
        const dist = Math.hypot(localX - nx, localY - ny);
        if (dist < bestDist) {
          bestDist = dist;
          bestNode = node;
        }
      }
      return bestDist <= maxPixelDist ? bestNode : null;
    },
    [sculpt.nodes, viewport],
  );

  const findNearestAnchor = useCallback(
    (xRatio: number, maxRatioDist: number): GranularPeakAnchor | null => {
      const anchors = sculpt.anchors ?? [];
      let best: GranularPeakAnchor | null = null;
      let bestDist = Infinity;
      for (const a of anchors) {
        const effPos = Math.max(
          0,
          Math.min(
            1,
            a.position +
              (a.timeShift ?? 0) * Math.max(0.002, a.radius ?? GESTURE_CONFIG.defaultAnchorRadius) * GESTURE_CONFIG.timeShiftFactor,
          ),
        );
        const d = Math.abs(effPos - xRatio);
        if (d < bestDist) {
          bestDist = d;
          best = a;
        }
      }
      return bestDist <= maxRatioDist ? best : null;
    },
    [sculpt.anchors],
  );

  const isPointOutsideWaveform = useCallback(
    (ratio: number, localY: number, h: number, isTouch = false): boolean => {
      if (h <= 0) return false;
      const midY = h / 2;
      const distFromCenter = Math.abs(localY - midY);
      const outerCap = isTouch ? midY * 0.72 : midY * 0.64;
      if (distFromCenter >= outerCap) return true;
      if (activePeaks.length === 0) {
        return isTouch ? distFromCenter > midY * 0.62 : true;
      }
      const centerBin = Math.min(
        activePeaks.length - 1,
        Math.max(0, Math.floor(ratio * activePeaks.length)),
      );
      const radiusBins = isTouch
        ? Math.max(4, Math.round(activePeaks.length * 0.03))
        : Math.max(1, Math.round(activePeaks.length * 0.008));
      let localMaxPeak = 0.05;
      for (
        let b = Math.max(0, centerBin - radiusBins);
        b <= Math.min(activePeaks.length - 1, centerBin + radiusBins);
        b++
      ) {
        localMaxPeak = Math.max(localMaxPeak, activePeaks[b] ?? 0.15);
      }
      const waveHalfHeight = Math.min(outerCap, localMaxPeak * (midY * 0.88));
      if (isTouch) {
        const touchBand = Math.max(
          midY * 0.62,
          Math.min(outerCap, waveHalfHeight + Math.max(14, midY * 0.36)),
        );
        return distFromCenter > touchBand;
      }
      return distFromCenter > Math.min(outerCap, waveHalfHeight + 5);
    },
    [activePeaks],
  );

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cursorRatio = localXToRatio(e.clientX - rect.left, rect.width, viewport);

    if (e.altKey && sculptMode === 'granular') {
      const hitAnchor = findNearestAnchor(cursorRatio, 0.02 / viewport.zoomFactor);
      if (hitAnchor) {
        e.preventDefault();
        const deltaR = e.deltaY < 0 ? GESTURE_CONFIG.wheelRadiusStep : -GESTURE_CONFIG.wheelRadiusStep;
        const nextRadius = Math.max(
          GESTURE_CONFIG.minAnchorRadius,
          Math.min(
            GESTURE_CONFIG.maxAnchorRadius,
            Number(((hitAnchor.radius || GESTURE_CONFIG.defaultAnchorRadius) + deltaR).toFixed(4)),
          ),
        );
        const nextAnchors = (sculpt.anchors ?? []).map((a) =>
          a.id === hitAnchor.id ? { ...a, radius: nextRadius } : a,
        );
        onUpdateSculpt({ anchors: nextAnchors });
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? GESTURE_CONFIG.wheelZoomStep : 1 / GESTURE_CONFIG.wheelZoomStep;
      const nextZoom = Math.max(
        1.0,
        Math.min(GESTURE_CONFIG.maxZoom, Number((viewport.zoomFactor * factor).toFixed(2))),
      );
      const nextSpan = 1 / nextZoom;
      const nextOffset = Math.max(
        0,
        Math.min(
          1 - nextSpan,
          cursorRatio - ((e.clientX - rect.left) / Math.max(1, rect.width)) * nextSpan,
        ),
      );
      onViewportChange({ zoomFactor: nextZoom, viewOffset: nextZoom <= 1.01 ? 0 : nextOffset });
    } else if (viewport.zoomFactor > 1.01 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      e.preventDefault();
      const maxOffset = Math.max(0, 1 - 1 / viewport.zoomFactor);
      const nextOffset = Math.max(
        0,
        Math.min(maxOffset, viewport.viewOffset + e.deltaX / 600 / viewport.zoomFactor),
      );
      onViewportChange({ zoomFactor: viewport.zoomFactor, viewOffset: nextOffset });
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive) {
      if (onSimpleSeek && canvasRef.current) {
        e.stopPropagation();
        const rect = canvasRef.current.getBoundingClientRect();
        const x = e.clientX - rect.left;
        onSimpleSeek(localXToRatio(x, Math.max(1, rect.width), viewport));
      }
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    e.stopPropagation();

    try {
      canvas.setPointerCapture(e.pointerId);
    } catch { /* ignore */ }
    activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const w = rect.width;
    const h = rect.height;
    const ratio = localXToRatio(x, w, viewport);
    const touch = isTouchInput(e.pointerType);

    if (activePointers.current.size === 2) {
      const pts = Array.from(activePointers.current.values());
      pinchStartDist.current = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom.current = viewport.zoomFactor;
      dragRef.current.mode = 'pinch';
      return;
    }

    if (y <= Math.min(GESTURE_CONFIG.fadeTopMaxPx, h * 0.32)) {
      const fadeInLocalX = ratioToLocalX(sculpt.fadeIn, w, viewport);
      const fadeOutLocalX = ratioToLocalX(1 - sculpt.fadeOut, w, viewport);
      if (Math.abs(x - fadeInLocalX) <= GESTURE_CONFIG.fadeHitZonePx) {
        dragRef.current = {
          mode: 'fadeIn',
          startX: e.clientX,
          startY: e.clientY,
          startRatio: ratio,
          initialSel: selection ? { ...selection } : { start: 0, end: 1 },
        };
        return;
      }
      if (Math.abs(x - fadeOutLocalX) <= GESTURE_CONFIG.fadeHitZonePx) {
        dragRef.current = {
          mode: 'fadeOut',
          startX: e.clientX,
          startY: e.clientY,
          startRatio: ratio,
          initialSel: selection ? { ...selection } : { start: 0, end: 1 },
        };
        return;
      }
    }

    const outsideWave = isPointOutsideWaveform(ratio, y, h, touch);

    if (selection && showSelection) {
      const selStartX = ratioToLocalX(selection.start, w, viewport);
      const selEndX = ratioToLocalX(selection.end, w, viewport);
      const edgeZonePx = selectionEdgeZone(selStartX, selEndX);

      if (Math.abs(x - selStartX) <= edgeZonePx) {
        dragRef.current = {
          mode: 'start',
          startX: x,
          startRatio: ratio,
          initialSel: { ...selection },
          moved: false,
          downTime: performance.now(),
        };
        canvas.style.cursor = 'ew-resize';
        return;
      }

      if (Math.abs(x - selEndX) <= edgeZonePx) {
        dragRef.current = {
          mode: 'end',
          startX: x,
          startRatio: ratio,
          initialSel: { ...selection },
          moved: false,
          downTime: performance.now(),
        };
        canvas.style.cursor = 'ew-resize';
        return;
      }

      if (x > selStartX + edgeZonePx && x < selEndX - edgeZonePx) {
        clearHoldTimer();
        dragRef.current = {
          mode: 'pan',
          startX: x,
          startY: e.clientY,
          startRatio: ratio,
          initialSel: { ...selection },
          moved: false,
          downTime: performance.now(),
        };
        canvas.style.cursor = 'grabbing';
        return;
      }
    }

    if (outsideWave) {
      clearHoldTimer();
      onTap(e.clientX, e.clientY);
      dragRef.current = {
        mode: 'create',
        startX: x,
        startY: e.clientY,
        startRatio: ratio,
        initialSel: { start: ratio, end: ratio },
        moved: false,
        alreadySeeked: true,
        downTime: performance.now(),
      };
      return;
    }

    if (sculptMode === 'curve') {
      const curveHitTol = e.altKey || e.shiftKey || touch ? w : 14;
      const hitSculptNode = findNearestSculptNode(x, y, w, h, curveHitTol);
      if (hitSculptNode) {
        setActiveSculptNodeId(hitSculptNode.id);
        dragRef.current = {
          mode: 'sculpt',
          startX: e.clientX,
          startY: e.clientY,
          startRatio: ratio,
          initialSel: selection ? { ...selection } : { start: 0, end: 1 },
          sculptNodeId: hitSculptNode.id,
          initialGainDb: hitSculptNode.gainDb,
          initialWarpOffset: hitSculptNode.warpOffset,
        };
        return;
      }
    } else {
      const hitDistRatio = Math.max(0.007, 12 / Math.max(60, w * viewport.zoomFactor));
      const existingAnchor = findNearestAnchor(ratio, hitDistRatio);
      const midY = h / 2;

      clearHoldTimer();
      const nextAnchors = [...(sculpt.anchors ?? [])];
      const isNewAnchor = !existingAnchor;
      let targetAnchor: GranularPeakAnchor;
      if (existingAnchor) {
        targetAnchor = existingAnchor;
      } else {
        let snappedRatio = ratio;
        if (activePeaks.length > 0) {
          const centerBin = Math.min(
            activePeaks.length - 1,
            Math.max(0, Math.floor(ratio * activePeaks.length)),
          );
          let bestBin = centerBin;
          let bestMag = -1;
          for (
            let b = Math.max(0, centerBin - 2);
            b <= Math.min(activePeaks.length - 1, centerBin + 2);
            b++
          ) {
            const mag = activePeaks[b] ?? 0;
            if (mag > bestMag) {
              bestMag = mag;
              bestBin = b;
            }
          }
          snappedRatio = (bestBin + 0.5) / activePeaks.length;
        }

        const polarity: 'both' | 'upper' | 'lower' =
          polarityMode === 'lobe'
            ? e.shiftKey || Math.abs(y - midY) <= h * 0.14
              ? 'both'
              : y < midY
                ? 'upper'
                : 'lower'
            : 'both';

        targetAnchor = {
          id: `pk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          position: Number(snappedRatio.toFixed(4)),
          radius: Number(
            Math.max(
              GESTURE_CONFIG.newAnchorMinRadius,
              Math.min(
                GESTURE_CONFIG.newAnchorMaxRadius,
                GESTURE_CONFIG.defaultAnchorRadius / Math.sqrt(viewport.zoomFactor),
              ),
            ).toFixed(4),
          ),
          polarity,
          gainDb: 0,
          timeShift: 0,
          bend: 0,
          smash: 0,
          smooth: 0,
          sharpen: 0,
        };
      }

      dragRef.current = {
        mode: 'anchor',
        startX: e.clientX,
        startY: e.clientY,
        startRatio: ratio,
        initialSel: selection ? { ...selection } : { start: 0, end: 1 },
        anchorId: targetAnchor.id,
        anchorsSnapshot: nextAnchors,
        pendingAnchor: targetAnchor,
        isNewAnchor,
        grabSide: y >= midY ? -1 : 1,
        initialGainDb: targetAnchor.gainDb,
        initialTimeShift: targetAnchor.timeShift,
        initialBend: targetAnchor.bend,
        initialSmash: targetAnchor.smash,
        initialSmooth: targetAnchor.smooth,
        initialSharpen: targetAnchor.sharpen,
        moved: false,
        held: false,
        downTime: performance.now(),
      };
      holdTimerRef.current = setTimeout(() => {
        if (dragRef.current.mode === 'anchor' && dragRef.current.anchorId === targetAnchor.id) {
          dragRef.current.held = true;
          setActiveAnchorId(targetAnchor.id);
        }
      }, GESTURE_CONFIG.holdDelayMs);
      return;
    }

    dragRef.current = {
      mode: 'create',
      startX: x,
      startRatio: ratio,
      initialSel: { start: ratio, end: ratio },
      moved: false,
      downTime: performance.now(),
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const w = rect.width;
    const h = rect.height;
    const ratio = localXToRatio(x, w, viewport);

    if (dragRef.current.mode === 'none') {
      if (y <= Math.min(GESTURE_CONFIG.fadeTopMaxPx, h * 0.32)) {
        const fadeInLocalX = ratioToLocalX(sculpt.fadeIn, w, viewport);
        const fadeOutLocalX = ratioToLocalX(1 - sculpt.fadeOut, w, viewport);
        if (
          Math.abs(x - fadeInLocalX) <= GESTURE_CONFIG.fadeHitZonePx ||
          Math.abs(x - fadeOutLocalX) <= GESTURE_CONFIG.fadeHitZonePx
        ) {
          canvas.style.cursor = 'ew-resize';
          return;
        }
      }
      if (selection && showSelection) {
        const selStartX = ratioToLocalX(selection.start, w, viewport);
        const selEndX = ratioToLocalX(selection.end, w, viewport);
        const edgeZonePx = selectionEdgeZone(selStartX, selEndX);
        if (Math.abs(x - selStartX) <= edgeZonePx || Math.abs(x - selEndX) <= edgeZonePx) {
          onHoverPeakChange(null);
          canvas.style.cursor = 'ew-resize';
          return;
        }
        if (x > selStartX + edgeZonePx && x < selEndX - edgeZonePx) {
          onHoverPeakChange(null);
          canvas.style.cursor = 'grab';
          return;
        }
      }
      if (isPointOutsideWaveform(ratio, y, h)) {
        onHoverPeakChange(null);
        canvas.style.cursor = 'pointer';
        return;
      }
      if (sculptMode === 'curve') {
        if (findNearestSculptNode(x, y, w, h, 13)) {
          canvas.style.cursor = 'move';
          return;
        }
      } else if (activePeaks.length > 0) {
        const bin = Math.min(
          activePeaks.length - 1,
          Math.max(0, Math.floor(ratio * activePeaks.length)),
        );
        const midY = h / 2;
        const sign = y >= midY ? 1 : -1;
        const peakY = Math.max(
          5,
          Math.min(h - 5, midY + sign * Math.max(0.06, activePeaks[bin] ?? 0.2) * (midY * 0.88)),
        );
        const polarity =
          polarityMode === 'lobe'
            ? y < midY - h * 0.12
              ? 'upper'
              : y > midY + h * 0.12
                ? 'lower'
                : 'both'
            : 'both';
        onHoverPeakChange({ ratio: (bin + 0.5) / activePeaks.length, peakY, polarity });
        canvas.style.cursor = 'grab';
        return;
      }
      canvas.style.cursor = 'crosshair';
      return;
    }

    if (dragRef.current.mode === 'pinch' && activePointers.current.size === 2) {
      const pts = Array.from(activePointers.current.values());
      const currentDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinchStartDist.current > 0) {
        const scale = currentDist / pinchStartDist.current;
        const newZoom = Math.max(1.0, Math.min(GESTURE_CONFIG.maxZoom, pinchStartZoom.current * scale));
        onViewportChange({
          zoomFactor: newZoom,
          viewOffset: newZoom <= 1.01 ? 0 : viewport.viewOffset,
        });
      }
      return;
    }

    const {
      mode,
      startRatio,
      startX,
      startY,
      initialSel,
      sculptNodeId,
      anchorId,
      initialGainDb,
      initialWarpOffset,
      initialTimeShift,
      initialBend,
      initialSmash,
      initialSmooth,
      initialSharpen,
    } = dragRef.current;

    if (mode === 'fadeIn') {
      const nextFadeIn = Math.max(0, Math.min(GESTURE_CONFIG.fadeMax, Number(ratio.toFixed(3))));
      onUpdateSculpt({ fadeIn: nextFadeIn });
      canvas.style.cursor = 'ew-resize';
      return;
    }

    if (mode === 'fadeOut') {
      const nextFadeOut = Math.max(0, Math.min(GESTURE_CONFIG.fadeMax, Number((1 - ratio).toFixed(3))));
      onUpdateSculpt({ fadeOut: nextFadeOut });
      canvas.style.cursor = 'ew-resize';
      return;
    }

    if (mode === 'sculpt' && sculptNodeId) {
      const deltaY = e.clientY - (startY ?? e.clientY);
      const deltaX = e.clientX - startX;
      const gainDeltaDb = (-deltaY / Math.max(24, h * 0.42)) * 15;
      const nextGainDb = Math.max(
        GESTURE_CONFIG.gainMinDb,
        Math.min(GESTURE_CONFIG.curveGainMaxDb, (initialGainDb ?? 0) + gainDeltaDb),
      );
      const warpDelta = (deltaX / Math.max(80, w * viewport.zoomFactor)) * 0.6;
      const nextWarp = Math.max(
        -GESTURE_CONFIG.warpBound,
        Math.min(GESTURE_CONFIG.warpBound, (initialWarpOffset ?? 0) + warpDelta),
      );

      const nextNodes = sculpt.nodes.map((node) =>
        node.id === sculptNodeId
          ? {
              ...node,
              gainDb: Number(nextGainDb.toFixed(2)),
              warpOffset: Number(nextWarp.toFixed(3)),
            }
          : node,
      );

      onUpdateSculpt({ mode: 'curve', nodes: nextNodes });
      canvas.style.cursor = 'move';
      return;
    }

    if (mode === 'anchor' && anchorId) {
      const deltaY = e.clientY - (startY ?? e.clientY);
      const deltaX = e.clientX - startX;
      const touch = isTouchInput(e.pointerType);
      const moveThreshold = touch ? GESTURE_CONFIG.touchMoveThresholdPx : GESTURE_CONFIG.tapMaxMovePx;
      if (!dragRef.current.moved && Math.hypot(deltaX, deltaY) < moveThreshold) return;

      if (!dragRef.current.moved) {
        dragRef.current.moved = true;
        clearHoldTimer();
        const shouldCreateRegion = Boolean(
          !touch &&
            !dragRef.current.held &&
            dragRef.current.isNewAnchor &&
            showSelection &&
            Math.abs(deltaX) >= Math.abs(deltaY) * 0.85,
        );
        if (shouldCreateRegion) {
          dragRef.current.mode = 'create';
          setActiveAnchorId(null);
          const minR = Math.min(startRatio, ratio);
          const maxR = Math.max(startRatio, ratio);
          if (maxR - minR >= 0.008) {
            onSelectionChange({ start: minR, end: maxR });
          }
          canvas.style.cursor = 'crosshair';
          return;
        }
        setActiveAnchorId(anchorId);
        if (dragRef.current.isNewAnchor && dragRef.current.pendingAnchor) {
          let snap = [...(dragRef.current.anchorsSnapshot ?? sculpt.anchors ?? [])];
          if (snap.length >= GESTURE_CONFIG.maxAnchors) {
            snap = snap.slice(snap.length - (GESTURE_CONFIG.maxAnchors - 1));
          }
          snap.push(dragRef.current.pendingAnchor);
          dragRef.current.anchorsSnapshot = snap;
          dragRef.current.isNewAnchor = false;
        }
      }

      const normDy = -deltaY / Math.max(18, h * 0.36);
      const baseAnchors = dragRef.current.anchorsSnapshot ?? sculpt.anchors ?? [];
      const grabSide = dragRef.current.grabSide ?? 1;
      const nextAnchors = baseAnchors.map((anchor) => {
        if (anchor.id !== anchorId) return anchor;
        const verticalSign =
          polarityMode === 'lobe' ? (anchor.polarity === 'lower' ? -1 : 1) : grabSide;
        const signedVertical = normDy * verticalSign;
        const anchorPxSpan = Math.max(
          22,
          (anchor.radius || GESTURE_CONFIG.defaultAnchorRadius) * w * viewport.zoomFactor * 2.5,
        );
        const localNormDx = deltaX / anchorPxSpan;

        const nextGainDb = Math.max(
          GESTURE_CONFIG.gainMinDb,
          Math.min(GESTURE_CONFIG.gainMaxDb, Number(((initialGainDb ?? 0) + signedVertical * 16).toFixed(1))),
        );
        const nextTimeShift = Math.max(
          -0.65,
          Math.min(0.65, Number(((initialTimeShift ?? 0) + localNormDx * 0.48).toFixed(3))),
        );
        const nextBend = Math.max(
          -1,
          Math.min(1, Number(((initialBend ?? 0) + localNormDx * GESTURE_CONFIG.bendFactor).toFixed(2))),
        );
        const nextSharpen =
          signedVertical > 0
            ? Math.max(0, Math.min(1, Number(((initialSharpen ?? 0) + signedVertical * 0.65).toFixed(2))))
            : Math.max(0, Number(((initialSharpen ?? 0) * Math.max(0, 1 + signedVertical * 0.6)).toFixed(2)));
        const nextSmooth =
          signedVertical < 0
            ? Math.max(0, Math.min(1, Number(((initialSmooth ?? 0) + Math.abs(signedVertical) * 0.65).toFixed(2))))
            : Math.max(0, Number(((initialSmooth ?? 0) * Math.max(0, 1 - signedVertical * 0.6)).toFixed(2)));
        const nextSmash = e.altKey
          ? Math.max(0, Math.min(1, Number(((initialSmash ?? 0) + Math.abs(normDy) * 0.9).toFixed(2))))
          : (initialSmash ?? 0);

        return {
          ...anchor,
          gainDb: nextGainDb,
          timeShift: nextTimeShift,
          bend: nextBend,
          sharpen: nextSharpen,
          smooth: nextSmooth,
          smash: nextSmash,
        };
      });
      dragRef.current.anchorsSnapshot = nextAnchors;

      onUpdateSculpt({ mode: 'granular', anchors: nextAnchors });
      canvas.style.cursor = 'grabbing';
      return;
    }

    if (mode === 'create') {
      const minR = Math.min(startRatio, ratio);
      const maxR = Math.max(startRatio, ratio);
      if (maxR - minR >= 0.008) {
        dragRef.current.moved = true;
        onSelectionChange({ start: minR, end: maxR });
      }
    } else if (mode === 'start') {
      onSelectionChange({ start: ratio, end: initialSel.end });
      canvas.style.cursor = 'ew-resize';
    } else if (mode === 'end') {
      onSelectionChange({ start: initialSel.start, end: ratio });
      canvas.style.cursor = 'ew-resize';
    } else if (mode === 'pan') {
      if (Math.abs(x - startX) >= 3) {
        dragRef.current.moved = true;
      }
      if (dragRef.current.moved) {
        const deltaRatio = (x - startX) / w / viewport.zoomFactor;
        const span = initialSel.end - initialSel.start;
        const newStart = Math.max(0, Math.min(1 - span, initialSel.start + deltaRatio));
        onSelectionChange({ start: newStart, end: newStart + span });
      }
      canvas.style.cursor = 'grabbing';
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    clearHoldTimer();
    const canvas = canvasRef.current;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }

    activePointers.current.delete(e.pointerId);

    const rect = canvas?.getBoundingClientRect();
    const x = rect ? e.clientX - rect.left : 0;
    const elapsed = performance.now() - (dragRef.current.downTime ?? performance.now());
    const didHoldOrDrag = Boolean(
      dragRef.current.moved || dragRef.current.held || elapsed >= GESTURE_CONFIG.tapMaxElapsedMs,
    );

    if (dragRef.current.mode === 'anchor') {
      if (!didHoldOrDrag) {
        onTap(e.clientX, e.clientY);
      } else {
        suppressNextClickRef.current = true;
      }
    } else if (
      dragRef.current.mode === 'sculpt' ||
      dragRef.current.mode === 'fadeIn' ||
      dragRef.current.mode === 'fadeOut'
    ) {
      suppressNextClickRef.current = true;
    } else if (dragRef.current.mode === 'pan') {
      const dist = Math.abs(x - dragRef.current.startX);
      if (!dragRef.current.moved && dist < GESTURE_CONFIG.tapMaxMovePx) {
        onTap(e.clientX, e.clientY);
      } else {
        suppressNextClickRef.current = true;
      }
    } else if (dragRef.current.mode === 'create') {
      const dist = Math.abs(x - dragRef.current.startX);
      if (
        !dragRef.current.moved &&
        !dragRef.current.alreadySeeked &&
        dist < GESTURE_CONFIG.tapMaxMovePx &&
        elapsed < GESTURE_CONFIG.createTapMaxElapsedMs
      ) {
        onTap(e.clientX, e.clientY);
      } else {
        suppressNextClickRef.current = true;
      }
    }

    dragRef.current.mode = 'none';
    setActiveSculptNodeId(null);
    setActiveAnchorId(null);
    if (canvas) canvas.style.cursor = 'default';
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (canvas && interactive) {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (sculptMode === 'granular') {
        const ratio = localXToRatio(x, rect.width, viewport);
        const hitAnchor = findNearestAnchor(ratio, 0.016 / viewport.zoomFactor);
        if (hitAnchor) {
          e.stopPropagation();
          const remaining = (sculpt.anchors ?? []).filter((a) => a.id !== hitAnchor.id);
          onUpdateSculpt({ anchors: remaining });
          return;
        }
      } else {
        const hitNode = findNearestSculptNode(x, y, rect.width, rect.height, 16);
        if (hitNode || e.altKey) {
          e.stopPropagation();
          onResetSculpt();
          return;
        }
      }
    }
    onEditSection?.();
  };

  return {
    activeSculptNodeId,
    activeAnchorId,
    suppressNextClickRef,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleDoubleClick,
  };
}
