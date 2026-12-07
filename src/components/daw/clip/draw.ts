import type { BipolarPeaks } from '@/lib/audio/peaks';
import type { WaveSculptMode, WaveSculptState } from '@/lib/audio/sculpt';
import { getStemColor } from '@/lib/daw/palette';
import { cssVar } from '@/lib/theme';
import {
  drawBaseline,
  drawFadeWedges,
  drawGhostEnvelope,
  drawGrid,
  drawHoverRing,
  drawPlayhead,
  drawSculptCurve,
  drawSelectionOverlay,
  waveColors,
  type WaveColors,
} from '@/components/wave/draw';
import type { RatioRange, Viewport } from '@/components/wave/geometry';
import type { HoverPeak } from '@/components/wave/gestures';

export interface ClipStaticDrawParams {
  w: number;
  h: number;
  viewport: Viewport;
  displayPeaks: BipolarPeaks | null;
  rawPeaks: BipolarPeaks | null;
  rawMagnitudes: ArrayLike<number>;
  isSculpted: boolean;
  color?: string;
  clipName: string;
}

export interface ClipOverlayDrawParams {
  w: number;
  h: number;
  viewport: Viewport;
  displayPeaks: BipolarPeaks | null;
  rawPeaks: BipolarPeaks | null;
  activeMagnitudes: ArrayLike<number>;
  selection: RatioRange | null;
  enableSelection: boolean;
  hasTrack: boolean;
  sculpt: WaveSculptState;
  sculptMode: WaveSculptMode;
  isSculpted: boolean;
  activeNodeId: string | null;
  activeAnchorId: string | null;
  hoverPeak: HoverPeak | null;
  playheadRatio: number | null;
}

function withAlpha(color: string, alpha: number): string {
  const raw = color.startsWith('#') ? color.slice(1) : '';
  if (raw.length === 3) {
    const r = Number.parseInt(raw[0] + raw[0], 16);
    const g = Number.parseInt(raw[1] + raw[1], 16);
    const b = Number.parseInt(raw[2] + raw[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  } else if (raw.length === 6) {
    const r = Number.parseInt(raw.slice(0, 2), 16);
    const g = Number.parseInt(raw.slice(2, 4), 16);
    const b = Number.parseInt(raw.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return color;
}

export function resolveClipColor(
  color: string | undefined,
  clipName: string,
  fallback: string,
): string {
  let resolved = (color || getStemColor(clipName)).trim();
  if (resolved.startsWith('var(') && resolved.endsWith(')')) {
    const inner = resolved.slice(4, -1).trim();
    const commaIdx = inner.indexOf(',');
    const varName = commaIdx >= 0 ? inner.slice(0, commaIdx).trim() : inner;
    const varFallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : fallback;
    resolved = cssVar(varName, varFallback);
  }
  return resolved.startsWith('#') ? resolved : fallback;
}

export function computeClipAmpHeight(
  displayPeaks: BipolarPeaks,
  rawPeaks: BipolarPeaks | null,
  midY: number,
): number {
  let maxPeak = 0;
  const refPeaks = rawPeaks ?? displayPeaks;
  for (let i = 0; i < refPeaks.bins; i++) {
    const hi = Math.abs(refPeaks.maxs[i]);
    const lo = Math.abs(refPeaks.mins[i]);
    if (hi > maxPeak) maxPeak = hi;
    if (lo > maxPeak) maxPeak = lo;
  }
  const normScale = maxPeak > 0 && maxPeak < 0.25 ? Math.min(4, 0.35 / maxPeak) : 1;
  return midY * 0.64 * normScale;
}

function drawBipolarWaveform(
  ctx: CanvasRenderingContext2D,
  peaks: BipolarPeaks,
  barWidth: number,
  midY: number,
  ampHeight: number,
  h: number,
  stemColor: string,
  colors: WaveColors,
): void {
  const { mins, maxs, bins, low, high } = peaks;

  // Filled continuous bipolar PCM silhouette
  ctx.beginPath();
  ctx.moveTo(0, midY);
  for (let i = 0; i < bins; i++) {
    const x = i * barWidth;
    ctx.lineTo(x, midY - Math.max(0, maxs[i]) * ampHeight);
  }
  for (let i = bins - 1; i >= 0; i--) {
    const x = i * barWidth;
    ctx.lineTo(x, midY - Math.min(0, mins[i]) * ampHeight);
  }
  ctx.closePath();

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, withAlpha(stemColor, 0.15));
  grad.addColorStop(0.5, withAlpha(stemColor, 0.44));
  grad.addColorStop(1, withAlpha(stemColor, 0.15));
  ctx.fillStyle = grad;
  ctx.fill();

  // Sharp bipolar contour line
  ctx.strokeStyle = stemColor;
  ctx.lineWidth = 1.0;
  ctx.beginPath();
  for (let i = 0; i < bins; i++) {
    const x = i * barWidth;
    const topY = midY - Math.max(0, maxs[i]) * ampHeight;
    if (i === 0) ctx.moveTo(x, topY);
    else ctx.lineTo(x, topY);
  }
  for (let i = bins - 1; i >= 0; i--) {
    const x = i * barWidth;
    ctx.lineTo(x, midY - Math.min(0, mins[i]) * ampHeight);
  }
  ctx.closePath();
  ctx.stroke();

  // 3-Band Spectral Transient Strokes (Low=Dense Stem, Mid=Stem, High=Bright Accent)
  if (barWidth >= 1.5) {
    ctx.lineWidth = Math.max(1, barWidth * 0.6);
    const hasSpectral = Boolean(low && high && low.length === bins && high.length === bins);

    if (!hasSpectral) {
      ctx.strokeStyle = withAlpha(stemColor, 0.53);
      ctx.beginPath();
      for (let i = 0; i < bins; i++) {
        const x = i * barWidth + barWidth * 0.5;
        ctx.moveTo(x, midY - Math.max(0, maxs[i]) * ampHeight);
        ctx.lineTo(x, midY - Math.min(0, mins[i]) * ampHeight);
      }
      ctx.stroke();
      return;
    }

    const highColor = withAlpha(colors.waveStroke, 0.72);
    const lowColor = withAlpha(stemColor, 0.8);
    const midColor = withAlpha(stemColor, 0.53);

    const drawBand = (strokeStyle: string, predicate: (idx: number) => boolean) => {
      ctx.strokeStyle = strokeStyle;
      ctx.beginPath();
      for (let i = 0; i < bins; i++) {
        if (!predicate(i)) continue;
        const x = i * barWidth + barWidth * 0.5;
        ctx.moveTo(x, midY - Math.max(0, maxs[i]) * ampHeight);
        ctx.lineTo(x, midY - Math.min(0, mins[i]) * ampHeight);
      }
      ctx.stroke();
    };

    drawBand(highColor, (i) => high![i] > 0.42);
    drawBand(lowColor, (i) => high![i] <= 0.42 && low![i] > 0.58);
    drawBand(midColor, (i) => high![i] <= 0.42 && low![i] <= 0.58);
  }
}

export function drawClipStatic(
  ctx: CanvasRenderingContext2D,
  params: ClipStaticDrawParams,
): void {
  const { w, h, viewport, displayPeaks, rawPeaks, rawMagnitudes, isSculpted, color, clipName } =
    params;
  if (w <= 0 || h <= 0) return;

  const colors = waveColors();
  const midY = h / 2;
  const virtualW = w * viewport.zoomFactor;
  const hasPeaks = Boolean(displayPeaks && displayPeaks.bins > 0);

  ctx.clearRect(0, 0, w, h);

  ctx.save();
  ctx.translate(-viewport.viewOffset * virtualW, 0);

  drawGrid(ctx, virtualW, h, viewport.zoomFactor, colors);
  drawBaseline(ctx, virtualW, midY, hasPeaks, colors);

  if (displayPeaks && displayPeaks.bins > 0) {
    const bins = displayPeaks.bins;
    const barWidth = bins > 1 ? virtualW / (bins - 1) : virtualW;
    const ampHeight = computeClipAmpHeight(displayPeaks, rawPeaks, midY);
    const stemColor = resolveClipColor(color, clipName, colors.waveStroke);

    if (isSculpted && rawMagnitudes.length > 0) {
      const ghostBarW =
        rawMagnitudes.length > 1 ? virtualW / (rawMagnitudes.length - 1) : virtualW;
      drawGhostEnvelope(ctx, rawMagnitudes, ghostBarW, midY, ampHeight, colors);
    }

    drawBipolarWaveform(ctx, displayPeaks, barWidth, midY, ampHeight, h, stemColor, colors);
  }

  ctx.restore();
}

export function drawClipOverlay(
  ctx: CanvasRenderingContext2D,
  params: ClipOverlayDrawParams,
): void {
  const {
    w,
    h,
    viewport,
    displayPeaks,
    rawPeaks,
    activeMagnitudes,
    selection,
    enableSelection,
    hasTrack,
    sculpt,
    sculptMode,
    isSculpted,
    activeNodeId,
    activeAnchorId,
    hoverPeak,
    playheadRatio,
  } = params;
  if (w <= 0 || h <= 0) return;

  const colors = waveColors();
  const midY = h / 2;
  const virtualW = w * viewport.zoomFactor;
  const bins = displayPeaks?.bins ?? activeMagnitudes.length;
  const barWidth = bins > 1 ? virtualW / (bins - 1) : virtualW;
  const ampHeight =
    displayPeaks && displayPeaks.bins > 0
      ? computeClipAmpHeight(displayPeaks, rawPeaks, midY)
      : midY * 0.64;

  ctx.save();
  ctx.translate(-viewport.viewOffset * virtualW, 0);

  if (enableSelection && selection) {
    const selStartX = selection.start * virtualW;
    const selEndX = selection.end * virtualW;
    drawSelectionOverlay(
      ctx,
      activeMagnitudes,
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

  if (hasTrack) {
    ctx.save();
    drawFadeWedges(ctx, sculpt, sculptMode, virtualW, h, colors);
    if (sculptMode === 'curve') {
      drawSculptCurve(ctx, sculpt, isSculpted, activeNodeId, virtualW, midY, h, colors);
    } else if (hoverPeak && !activeAnchorId) {
      let peakY = hoverPeak.peakY;
      if (displayPeaks && displayPeaks.bins > 0) {
        const bin = Math.min(
          displayPeaks.bins - 1,
          Math.max(0, Math.floor(hoverPeak.ratio * displayPeaks.bins)),
        );
        const peakVal =
          hoverPeak.polarity === 'lower'
            ? displayPeaks.mins[bin]
            : hoverPeak.polarity === 'upper'
              ? displayPeaks.maxs[bin]
              : Math.abs(displayPeaks.maxs[bin]) >= Math.abs(displayPeaks.mins[bin])
                ? displayPeaks.maxs[bin]
                : displayPeaks.mins[bin];
        peakY = Math.max(4, Math.min(h - 4, midY - peakVal * ampHeight));
      }
      drawHoverRing(ctx, { ratio: hoverPeak.ratio, peakY }, virtualW, colors);
    }
    ctx.restore();
  }

  if (playheadRatio !== null && playheadRatio >= 0 && playheadRatio <= 1) {
    drawPlayhead(ctx, playheadRatio * virtualW, h, colors);
  }

  ctx.restore();
}
