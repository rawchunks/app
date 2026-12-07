import { readTheme } from '../../lib/theme';
import { evaluateSculptField, type WaveSculptMode, type WaveSculptState } from '../../lib/audio/sculpt';

export interface WaveColors {
  bg: string;
  void: string;
  grid: string;
  baseline: string;
  emptyLine: string;
  ghost: string;
  silenceHatch: string;
  silenceEdge: string;
  waveEdge: string;
  waveCenter: string;
  waveLayeredEdge: string;
  waveLayeredCenter: string;
  waveStroke: string;
  playedEdge: string;
  playedCenter: string;
  selectionWaveFill: string;
  selectionGlow: string;
  selectionBorder: string;
  selectionTopBottom: string;
  gripLeft: string;
  gripRight: string;
  gripCore: string;
  editFill: string;
  editStroke: string;
  pinnedFill: string;
  pinnedCap: string;
  pinnedEdge: string;
  fadeWedge: string;
  fadeActive: string;
  fadeIdle: string;
  curveActive: string;
  curveIdle: string;
  curveWarpLine: string;
  nodeActive: string;
  nodeIdle: string;
  hoverRing: string;
  playhead: string;
}

function withAlpha(color: string, alpha: number): string {
  const raw = color.startsWith('#') ? color.slice(1) : '';
  if (raw.length === 3) {
    const r = parseInt(raw[0] + raw[0], 16);
    const g = parseInt(raw[1] + raw[1], 16);
    const b = parseInt(raw[2] + raw[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  } else if (raw.length === 6) {
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return color;
}

export function waveColors(): WaveColors {
  const t = readTheme();
  return {
    bg: t.surface,
    void: t.background,
    grid: withAlpha(t.text, 0.05),
    baseline: withAlpha(t.text, 0.08),
    emptyLine: withAlpha(t.accent, 0.2),
    ghost: withAlpha(t.text, 0.22),
    silenceHatch: withAlpha(t.text, 0.08),
    silenceEdge: withAlpha(t.text, 0.24),
    waveEdge: withAlpha(t.accent, 0.28),
    waveCenter: withAlpha(t.accent, 0.68),
    waveLayeredEdge: withAlpha(t.accent, 0.16),
    waveLayeredCenter: withAlpha(t.accent, 0.42),
    waveStroke: t.accent,
    playedEdge: withAlpha(t.primary, 0.5),
    playedCenter: withAlpha(t.primary, 0.9),
    selectionWaveFill: withAlpha(t.text, 0.25),
    selectionGlow: withAlpha(t.accent, 0.14),
    selectionBorder: t.accent,
    selectionTopBottom: withAlpha(t.accent, 0.5),
    gripLeft: t.accent,
    gripRight: t.error,
    gripCore: t.surface,
    editFill: withAlpha(t.accent, 0.12),
    editStroke: t.accent,
    pinnedFill: withAlpha(t.accent, 0.065),
    pinnedCap: withAlpha(t.accent, 0.72),
    pinnedEdge: withAlpha(t.accent, 0.28),
    fadeWedge: withAlpha(t.background, 0.36),
    fadeActive: t.primary,
    fadeIdle: withAlpha(t.accent, 0.55),
    curveActive: t.primary,
    curveIdle: withAlpha(t.accent, 0.42),
    curveWarpLine: withAlpha(t.primary, 0.35),
    nodeActive: t.text,
    nodeIdle: t.surface,
    hoverRing: withAlpha(t.primary, 0.55),
    playhead: t.accent,
  };
}

export function traceEnvelope(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  closed = true,
): void {
  const count = peaks.length;
  ctx.beginPath();
  if (closed) {
    ctx.moveTo(0, midY);
  }
  for (let i = 0; i < count; i++) {
    const x = i * barWidth;
    const peak = Math.max(0, peaks[i]);
    const y = midY - peak * ampHeight;
    if (!closed && i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let i = count - 1; i >= 0; i--) {
    const x = i * barWidth;
    const peak = Math.max(0, peaks[i]);
    ctx.lineTo(x, midY + peak * ampHeight);
  }
  if (closed) {
    ctx.closePath();
  }
}

export function drawGrid(
  ctx: CanvasRenderingContext2D,
  virtualW: number,
  h: number,
  zoomFactor: number,
  colors: WaveColors,
): void {
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 1;
  const gridDivisions = Math.round(16 * zoomFactor);
  for (let i = 0; i <= gridDivisions; i++) {
    const x = (virtualW / gridDivisions) * i;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
}

export function drawBaseline(
  ctx: CanvasRenderingContext2D,
  virtualW: number,
  midY: number,
  hasPeaks: boolean,
  colors: WaveColors,
): void {
  ctx.strokeStyle = colors.baseline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(virtualW, midY);
  ctx.stroke();

  if (!hasPeaks) {
    ctx.strokeStyle = colors.emptyLine;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(virtualW, midY);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

export function drawEditedTake(
  ctx: CanvasRenderingContext2D,
  take: { take_number: number; editing_start?: number | null; editing_end?: number | null },
  duration: number,
  virtualW: number,
  h: number,
  colors: WaveColors,
): void {
  if (
    duration <= 0 ||
    typeof take.editing_start !== 'number' ||
    typeof take.editing_end !== 'number'
  ) {
    return;
  }
  const editStartX = (take.editing_start / duration) * virtualW;
  const editEndX = (take.editing_end / duration) * virtualW;
  const editW = Math.max(2, editEndX - editStartX);

  ctx.fillStyle = colors.editFill;
  ctx.fillRect(editStartX, 0, editW, h);

  ctx.strokeStyle = colors.editStroke;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 4]);
  ctx.strokeRect(editStartX, 1, editW, h - 2);
  ctx.setLineDash([]);

  ctx.fillStyle = colors.editStroke;
  ctx.font = '700 11px monospace';
  const takeLabel = `TAKE ${take.take_number}: EDITED`;
  const labelW = ctx.measureText(takeLabel).width;
  const labelX = Math.max(4, Math.min(virtualW - labelW - 4, editStartX + 4));
  ctx.fillText(takeLabel, labelX, 14);
}

export function drawPinnedOverlays(
  ctx: CanvasRenderingContext2D,
  overlays: Array<{ start: number; end: number }>,
  duration: number,
  virtualW: number,
  h: number,
  colors: WaveColors,
): void {
  if (overlays.length === 0 || duration <= 0) return;
  for (const overlay of overlays) {
    const px0 = (overlay.start / duration) * virtualW;
    const px1 = (overlay.end / duration) * virtualW;
    const pw = Math.max(2, px1 - px0);
    ctx.save();
    ctx.fillStyle = colors.pinnedFill;
    ctx.fillRect(px0, 0, pw, h);
    ctx.fillStyle = colors.pinnedCap;
    ctx.fillRect(px0, 0, pw, 2);
    ctx.fillRect(px0, h - 2, pw, 2);
    ctx.strokeStyle = colors.pinnedEdge;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px0, 0);
    ctx.lineTo(px0, h);
    ctx.moveTo(px1, 0);
    ctx.lineTo(px1, h);
    ctx.stroke();
    ctx.restore();
  }
}

export function drawSilenceGaps(
  ctx: CanvasRenderingContext2D,
  gaps: Array<{ start: number; end: number }>,
  duration: number,
  virtualW: number,
  h: number,
  colors: WaveColors,
): void {
  if (gaps.length === 0 || duration <= 0) return;
  for (const gap of gaps) {
    const gx0 = (gap.start / duration) * virtualW;
    const gx1 = (gap.end / duration) * virtualW;
    const gw = Math.max(1, gx1 - gx0);
    ctx.save();
    ctx.fillStyle = colors.void;
    ctx.fillRect(gx0, 0, gw, h);
    ctx.beginPath();
    ctx.rect(gx0, 0, gw, h);
    ctx.clip();
    ctx.strokeStyle = colors.silenceHatch;
    ctx.lineWidth = 1;
    for (let sx = gx0 - h; sx < gx1 + h; sx += 10) {
      ctx.beginPath();
      ctx.moveTo(sx, h);
      ctx.lineTo(sx + h, 0);
      ctx.stroke();
    }
    ctx.strokeStyle = colors.silenceEdge;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(gx0, 0);
    ctx.lineTo(gx0, h);
    ctx.moveTo(gx1, 0);
    ctx.lineTo(gx1, h);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }
}

export function drawGhostEnvelope(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  colors: WaveColors,
): void {
  ctx.save();
  ctx.strokeStyle = colors.ghost;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  traceEnvelope(ctx, peaks, barWidth, midY, ampHeight, false);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

export function drawFilledEnvelope(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  h: number,
  hasLayers: boolean,
  colors: WaveColors,
): void {
  traceEnvelope(ctx, peaks, barWidth, midY, ampHeight, true);
  const baseGrad = ctx.createLinearGradient(0, 0, 0, h);
  baseGrad.addColorStop(0, hasLayers ? colors.waveLayeredEdge : colors.waveEdge);
  baseGrad.addColorStop(0.5, hasLayers ? colors.waveLayeredCenter : colors.waveCenter);
  baseGrad.addColorStop(1, hasLayers ? colors.waveLayeredEdge : colors.waveEdge);
  ctx.fillStyle = baseGrad;
  ctx.fill();
}

export function drawLayerStack(
  ctx: CanvasRenderingContext2D,
  layers: Array<{ name: string }>,
  boundaries: Array<Array<{ start: number; end: number }>>,
  barCount: number,
  barWidth: number,
  midY: number,
  ampHeight: number,
  resolveColor: (name: string) => string,
): void {
  if (layers.length === 0) return;
  for (let layer = 0; layer < layers.length; layer++) {
    ctx.fillStyle = resolveColor(layers[layer].name);
    ctx.globalAlpha = 0.72;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      for (let bin = 0; bin < barCount; bin++) {
        const x = bin * barWidth;
        const y = midY + side * boundaries[layer][bin].end * ampHeight;
        if (bin === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let bin = barCount - 1; bin >= 0; bin--) {
        ctx.lineTo(bin * barWidth, midY + side * boundaries[layer][bin].start * ampHeight);
      }
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

export function drawEnvelopeStroke(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  colors: WaveColors,
): void {
  ctx.strokeStyle = colors.waveStroke;
  ctx.lineWidth = 1.0;
  traceEnvelope(ctx, peaks, barWidth, midY, ampHeight, false);
  ctx.stroke();
}

export function drawPlayedEnvelope(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  h: number,
  playheadX: number,
  colors: WaveColors,
  startX = 0,
): void {
  const clipStart = Math.max(0, startX);
  const clipW = playheadX - clipStart;
  if (clipW <= 0 || peaks.length === 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(clipStart, 0, clipW, h);
  ctx.clip();

  traceEnvelope(ctx, peaks, barWidth, midY, ampHeight, true);

  const playedGrad = ctx.createLinearGradient(0, 0, 0, h);
  playedGrad.addColorStop(0, colors.playedEdge);
  playedGrad.addColorStop(0.5, colors.playedCenter);
  playedGrad.addColorStop(1, colors.playedEdge);
  ctx.fillStyle = playedGrad;
  ctx.fill();
  ctx.restore();
}

export function drawPreviewWindow(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  startX: number,
  endX: number,
  colors: WaveColors,
): void {
  const s = Math.max(0, Math.min(w, startX));
  const e = Math.max(s, Math.min(w, endX));
  ctx.save();
  ctx.fillStyle = withAlpha(colors.void, 0.58);
  if (s > 0) ctx.fillRect(0, 0, s, h);
  if (e < w) ctx.fillRect(e, 0, w - e, h);

  ctx.fillStyle = colors.pinnedFill;
  ctx.fillRect(s, 0, e - s, h);

  ctx.fillStyle = colors.pinnedCap;
  ctx.fillRect(s, 0, e - s, 2);
  ctx.fillRect(s, h - 2, e - s, 2);

  ctx.strokeStyle = colors.pinnedEdge;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(s, 0);
  ctx.lineTo(s, h);
  ctx.moveTo(e, 0);
  ctx.lineTo(e, h);
  ctx.stroke();
  ctx.restore();
}

export function drawSelectionOverlay(
  ctx: CanvasRenderingContext2D,
  peaks: ArrayLike<number>,
  barWidth: number,
  midY: number,
  ampHeight: number,
  virtualW: number,
  h: number,
  selStartX: number,
  selEndX: number,
  colors: WaveColors,
): void {
  const selW = selEndX - selStartX;
  if (peaks.length > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(selStartX, 0, selW, h);
    ctx.clip();
    traceEnvelope(ctx, peaks, barWidth, midY, ampHeight, true);
    ctx.fillStyle = colors.selectionWaveFill;
    ctx.fill();
    ctx.restore();
  }

  ctx.fillStyle = colors.selectionGlow;
  ctx.fillRect(selStartX, 0, selW, h);

  ctx.strokeStyle = colors.selectionBorder;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(selStartX, 0);
  ctx.lineTo(selStartX, h);
  ctx.moveTo(selEndX, 0);
  ctx.lineTo(selEndX, h);
  ctx.stroke();

  ctx.strokeStyle = colors.selectionTopBottom;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(selStartX, 0);
  ctx.lineTo(selEndX, 0);
  ctx.moveTo(selStartX, h);
  ctx.lineTo(selEndX, h);
  ctx.stroke();

  const leftGripX = Math.max(5, Math.min(virtualW - 5, selStartX));
  ctx.fillStyle = colors.gripLeft;
  ctx.fillRect(leftGripX - 5, h / 2 - 18, 10, 36);
  ctx.fillStyle = colors.gripCore;
  ctx.fillRect(leftGripX - 1, h / 2 - 10, 2, 20);

  const rightGripX = Math.max(5, Math.min(virtualW - 5, selEndX));
  ctx.fillStyle = colors.gripRight;
  ctx.fillRect(rightGripX - 5, h / 2 - 18, 10, 36);
  ctx.fillStyle = colors.gripCore;
  ctx.fillRect(rightGripX - 1, h / 2 - 10, 2, 20);
}

export function drawFadeWedges(
  ctx: CanvasRenderingContext2D,
  sculpt: WaveSculptState,
  sculptMode: WaveSculptMode,
  virtualW: number,
  h: number,
  colors: WaveColors,
): void {
  const fadeInX = Math.max(4, Math.min(virtualW * 0.45, sculpt.fadeIn * virtualW));
  const fadeOutX = Math.max(virtualW * 0.55, Math.min(virtualW - 4, (1 - sculpt.fadeOut) * virtualW));
  if (sculpt.fadeIn > 0.005) {
    ctx.fillStyle = colors.fadeWedge;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(fadeInX, 0);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();
  }
  if (sculpt.fadeOut > 0.005) {
    ctx.fillStyle = colors.fadeWedge;
    ctx.beginPath();
    ctx.moveTo(virtualW, 0);
    ctx.lineTo(fadeOutX, 0);
    ctx.lineTo(virtualW, h);
    ctx.closePath();
    ctx.fill();
  }
  if (sculptMode === 'curve' || sculpt.fadeIn > 0.005) {
    ctx.fillStyle = sculpt.fadeIn > 0.005 ? colors.fadeActive : colors.fadeIdle;
    ctx.fillRect(fadeInX - 3.5, 2, 7, 7);
  }
  if (sculptMode === 'curve' || sculpt.fadeOut > 0.005) {
    ctx.fillStyle = sculpt.fadeOut > 0.005 ? colors.fadeActive : colors.fadeIdle;
    ctx.fillRect(fadeOutX - 3.5, 2, 7, 7);
  }
}

export function drawSculptCurve(
  ctx: CanvasRenderingContext2D,
  sculpt: WaveSculptState,
  hasSculpt: boolean,
  activeNodeId: string | null,
  virtualW: number,
  midY: number,
  h: number,
  colors: WaveColors,
): void {
  if (sculpt.nodes.length === 0) return;
  const ampScale = midY * 0.78;
  const sortedNodes = [...sculpt.nodes].sort((a, b) => a.position - b.position);
  ctx.strokeStyle = hasSculpt ? colors.curveActive : colors.curveIdle;
  ctx.lineWidth = hasSculpt ? 1.75 : 1.1;
  ctx.beginPath();
  const steps = 64;
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const field = evaluateSculptField(sculpt, t);
    const db = 20 * Math.log10(Math.max(0.06, field.gainLinear));
    const sx = t * virtualW;
    const sy = Math.max(5, Math.min(h - 5, midY - (db / 18) * ampScale));
    if (s === 0) ctx.moveTo(sx, sy);
    else ctx.lineTo(sx, sy);
  }
  ctx.stroke();

  sortedNodes.forEach((node) => {
    const effPos = Math.max(0.01, Math.min(0.99, node.position + (node.warpOffset || 0)));
    const nx = effPos * virtualW;
    const ny = Math.max(5, Math.min(h - 5, midY - (node.gainDb / 18) * ampScale));
    const isNodeActive = activeNodeId === node.id;

    if (Math.abs(node.warpOffset) > 0.005) {
      const origX = node.position * virtualW;
      ctx.strokeStyle = colors.curveWarpLine;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(origX, ny);
      ctx.lineTo(nx, ny);
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(nx, ny, isNodeActive ? 5.5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = isNodeActive ? colors.nodeActive : hasSculpt ? colors.curveActive : colors.nodeIdle;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = colors.waveStroke;
    ctx.stroke();
  });
}

export function drawHoverRing(
  ctx: CanvasRenderingContext2D,
  hoverPeak: { ratio: number; peakY: number },
  virtualW: number,
  colors: WaveColors,
): void {
  const hx = hoverPeak.ratio * virtualW;
  ctx.strokeStyle = colors.hoverRing;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(hx, hoverPeak.peakY, 4, 0, Math.PI * 2);
  ctx.stroke();
}

export function drawPlayhead(
  ctx: CanvasRenderingContext2D,
  playheadX: number,
  h: number,
  colors: WaveColors,
): void {
  ctx.strokeStyle = colors.playhead;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(playheadX, 0);
  ctx.lineTo(playheadX, h);
  ctx.stroke();

  ctx.fillStyle = colors.playhead;
  ctx.beginPath();
  ctx.arc(playheadX, 6, 5, 0, Math.PI * 2);
  ctx.fill();
}
