import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  extractPeaksFromUrl,
  magnitudes as peaksToMagnitudes,
  readPeaks,
} from '../../lib/audio/peaks';
import { localXToRatio, type RatioRange } from './geometry';
import {
  drawBaseline,
  drawEnvelopeStroke,
  drawFilledEnvelope,
  drawGrid,
  drawPlayedEnvelope,
  drawPlayhead,
  drawPreviewWindow,
  waveColors,
} from './draw';

export interface PreviewProps {
  height?: number;
  audioUrl?: string;
  songId?: string;
  timelineDuration?: number;
  peaks?: number[];
  progress?: number;
  previewRange?: RatioRange | null;
  onSeek?: (ratio: number) => void;
  showPlayhead?: boolean;
  className?: string;
  interactive?: false;
  showSelection?: false;
}

function readMagnitudes(url?: string, songId?: string): number[] {
  const peaks = url || songId ? readPeaks(url || '', 256, 0, undefined, songId) : null;
  return peaks ? peaksToMagnitudes(peaks) : [];
}

export const Preview: React.FC<PreviewProps> = ({
  height,
  audioUrl,
  songId,
  peaks: customPeaks,
  progress,
  previewRange,
  onSeek,
  showPlayhead = true,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const staticCacheRef = useRef<{
    w: number;
    h: number;
    dpr: number;
    peaks: number[];
  } | null>(null);

  const [loadedPeaks, setLoadedPeaks] = useState<number[]>(() =>
    customPeaks?.length ? customPeaks : readMagnitudes(audioUrl, songId),
  );

  useEffect(() => {
    if (customPeaks && customPeaks.length > 0) {
      setLoadedPeaks((prev) => (prev === customPeaks ? prev : customPeaks));
      return;
    }
    const syncPeaks = readMagnitudes(audioUrl, songId);
    setLoadedPeaks((prev) =>
      prev === syncPeaks || (prev.length === 0 && syncPeaks.length === 0) ? prev : syncPeaks,
    );
    if (syncPeaks.length > 0 || (!audioUrl && !songId)) {
      return;
    }

    let isMounted = true;
    let externalAbortRetries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();
    const loadPeaks = () => {
      if (!isMounted || controller.signal.aborted) return;
      extractPeaksFromUrl(audioUrl || '', 256, 'normal', songId, controller.signal)
        .then((p) => {
          if (isMounted && !controller.signal.aborted && p.length > 0) {
            setLoadedPeaks(p);
          }
        })
        .catch((err) => {
          if (!isMounted || controller.signal.aborted) return;
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            if (externalAbortRetries < 1) {
              externalAbortRetries++;
              retryTimer = setTimeout(loadPeaks, 250);
            }
            return;
          }
          console.warn('Peak extraction error:', err);
        });
    };
    loadPeaks();
    return () => {
      isMounted = false;
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [customPeaks, audioUrl, songId]);

  const activePeaks = customPeaks && customPeaks.length > 0 ? customPeaks : loadedPeaks;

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
    const barCount = activePeaks.length;
    const midY = h / 2;
    const barWidth = barCount > 1 ? w / (barCount - 1) : w;
    const ampHeight = midY * 0.88;

    const prevStatic = staticCacheRef.current;
    const needsStaticRebuild =
      !prevStatic ||
      !staticCanvasRef.current ||
      prevStatic.w !== targetW ||
      prevStatic.h !== targetH ||
      prevStatic.dpr !== dpr ||
      prevStatic.peaks !== activePeaks;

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

        drawGrid(sCtx, w, h, 1, colors);
        drawBaseline(sCtx, w, midY, barCount > 0, colors);

        if (barCount > 0) {
          drawFilledEnvelope(sCtx, activePeaks, barWidth, midY, ampHeight, h, false, colors);
          drawEnvelopeStroke(sCtx, activePeaks, barWidth, midY, ampHeight, colors);
        }

        staticCacheRef.current = { w: targetW, h: targetH, dpr, peaks: activePeaks };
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

    const currentRatio = progress !== undefined ? Math.max(0, Math.min(1, progress)) : 0;
    const playheadX = currentRatio * w;
    const previewStartX = previewRange ? Math.max(0, Math.min(1, previewRange.start)) * w : 0;
    const previewEndX = previewRange ? Math.max(0, Math.min(1, previewRange.end)) * w : w;

    if (barCount > 0 && playheadX > previewStartX) {
      drawPlayedEnvelope(
        ctx,
        activePeaks,
        barWidth,
        midY,
        ampHeight,
        h,
        previewRange ? Math.min(playheadX, previewEndX) : playheadX,
        colors,
        previewStartX,
      );
    }
    if (previewRange && previewEndX > previewStartX) {
      drawPreviewWindow(ctx, w, h, previewStartX, previewEndX, colors);
    }
    if (showPlayhead) {
      drawPlayhead(ctx, playheadX, h, colors);
    }
  }, [activePeaks, progress, previewRange, showPlayhead]);

  useEffect(() => {
    renderWaveform();
  }, [renderWaveform]);

  const drawRef = useRef(renderWaveform);
  drawRef.current = renderWaveform;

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

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!onSeek || !canvasRef.current) return;
    e.stopPropagation();
    const rect = canvasRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    onSeek(localXToRatio(x, Math.max(1, rect.width)));
  };

  return (
    <div
      className={`waveform-box ${className}`}
      style={height ? ({ '--waveform-h': `${height}px` } as React.CSSProperties) : undefined}
    >
      <canvas
        ref={canvasRef}
        className="waveform-canvas"
        aria-label="Waveform"
        data-peaks={activePeaks.length}
        onPointerDown={handlePointerDown}
      />
    </div>
  );
};
