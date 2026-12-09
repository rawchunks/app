export interface Viewport {
  zoomFactor: number;
  viewOffset: number;
}

export interface RatioRange {
  start: number;
  end: number;
}

export interface RangeLayout {
  startLeft: number;
  startWidth: number;
  startLineOffset: number;
  endLeft: number;
  endWidth: number;
  endLineOffset: number;
  panLeft: number;
  panWidth: number;
  flippedOutward: boolean;
}

export interface HudPosition {
  leftPx: number;
  visible: boolean;
  centerPx: number;
}

export type HudPlacement = 'below' | 'above' | 'inside-bottom';

export interface NeighborHudInput {
  startRatio: number;
  endRatio: number;
  waveWidth: number;
  stackHeight: number;
  laneTop: number;
  laneBottom: number;
  hudWidth: number;
  hudHeight: number;
  gap?: number;
  pad?: number;
  viewport?: Viewport;
}

export interface NeighborHudPosition extends HudPosition {
  topPx: number;
  placement: HudPlacement;
}

export interface RulerTick {
  sec: number;
  posPct: number;
  isEnd: boolean;
}

export function ratioToLocalX(ratio: number, width: number, viewport?: Viewport): number {
  const zoom = viewport?.zoomFactor ?? 1;
  const offset = viewport?.viewOffset ?? 0;
  return (ratio - offset) * zoom * width;
}

export function localXToRatio(localX: number, width: number, viewport?: Viewport): number {
  const zoom = Math.max(1e-6, viewport?.zoomFactor ?? 1);
  const offset = viewport?.viewOffset ?? 0;
  return Math.max(0, Math.min(1, offset + localX / Math.max(1, width) / zoom));
}

export function computeLayout(
  startPx: number,
  endPx: number,
  laneW: number,
  handleW: number,
): RangeLayout {
  const safeLaneW = Math.max(0, laneW);
  const sPx = Math.max(0, Math.min(safeLaneW, startPx));
  const ePx = Math.max(sPx, Math.min(safeLaneW, endPx));
  const spanPx = ePx - sPx;
  const panLeft = sPx;
  const panWidth = spanPx;

  const effW = Math.max(0, Math.min(handleW, safeLaneW * 0.5));
  const maxLeft = Math.max(0, safeLaneW - effW);
  const flippedOutward = spanPx < effW;

  let startLeft: number;
  let endLeft: number;

  if (flippedOutward) {
    startLeft = sPx - effW;
    endLeft = ePx;
    if (startLeft < 0) {
      startLeft = 0;
      endLeft = Math.min(maxLeft, Math.max(endLeft, startLeft + effW));
    } else if (endLeft > maxLeft) {
      endLeft = maxLeft;
      startLeft = Math.max(0, Math.min(startLeft, endLeft - effW));
    }
  } else {
    startLeft = Math.max(0, Math.min(maxLeft, sPx - effW * 0.5));
    endLeft = Math.max(0, Math.min(maxLeft, ePx - effW * 0.5));
    if (startLeft + effW > endLeft) {
      if (endLeft >= maxLeft - 0.001) {
        startLeft = Math.max(0, endLeft - effW);
      } else {
        endLeft = Math.min(maxLeft, startLeft + effW);
        if (startLeft + effW > endLeft) {
          startLeft = Math.max(0, endLeft - effW);
        }
      }
    }
  }

  const startLineOffset = effW > 0 ? Math.max(1, Math.min(effW - 1, sPx - startLeft)) : 0;
  const endLineOffset = effW > 0 ? Math.max(1, Math.min(effW - 1, ePx - endLeft)) : 0;

  return {
    startLeft,
    startWidth: effW,
    startLineOffset,
    endLeft,
    endWidth: effW,
    endLineOffset,
    panLeft,
    panWidth,
    flippedOutward,
  };
}

export function computeRulerTicks(totalDuration: number, laneW: number): RulerTick[] {
  const safeDur = Math.max(1, totalDuration);
  const safeW = laneW > 0 ? laneW : 600;
  const baseStep = safeDur > 120 ? 30 : 15;
  const candidateSteps = [15, 30, 60, 120, 300];
  const minStepPx = 54;
  const step =
    candidateSteps.find((s) => s >= baseStep && (s / safeDur) * safeW >= minStepPx) ??
    candidateSteps[candidateSteps.length - 1];
  const count = Math.floor(safeDur / step);
  const raw: RulerTick[] = [];
  for (let i = 0; i <= count; i++) {
    const sec = i * step;
    const posPct = (sec / safeDur) * 100;
    const isEnd = i > 0 && (posPct >= 92 || (i === count && posPct >= 88));
    raw.push({ sec, posPct, isEnd });
  }
  const labelPx = 46;
  const endIdx = raw.findIndex((t) => t.isEnd);
  if (endIdx <= 0) return raw;
  const endLeftPx = (raw[endIdx].posPct / 100) * safeW - labelPx;
  return raw.filter((tick, idx) => {
    if (idx === 0 || idx === endIdx) return true;
    const tickRightPx = (tick.posPct / 100) * safeW + labelPx;
    return tickRightPx + 6 <= endLeftPx;
  });
}

export function computeClampedHudPosition(
  startRatio: number,
  endRatio: number,
  laneW: number,
  hudW: number,
  pad = 8,
  viewport?: Viewport,
): HudPosition {
  const safeLaneW = Math.max(0, laneW);
  const safeHudW = Math.max(0, hudW);
  const zoomFactor = Math.max(1, viewport?.zoomFactor ?? 1);
  const viewOffset = Math.max(
    0,
    Math.min(Math.max(0, 1 - 1 / zoomFactor), viewport?.viewOffset ?? 0),
  );
  const rawStartPx = (startRatio - viewOffset) * zoomFactor * safeLaneW;
  const rawEndPx = (endRatio - viewOffset) * zoomFactor * safeLaneW;
  const visible = endRatio > startRatio && rawEndPx >= 0 && rawStartPx <= safeLaneW;
  const visStartPx = Math.max(0, Math.min(safeLaneW, rawStartPx));
  const visEndPx = Math.max(visStartPx, Math.min(safeLaneW, rawEndPx));
  const centerPx = (visStartPx + visEndPx) * 0.5;
  const minLeft = pad;
  const maxLeft = Math.max(pad, safeLaneW - safeHudW - pad);
  const leftPx = Math.max(minLeft, Math.min(maxLeft, centerPx - safeHudW * 0.5));
  return { leftPx, visible, centerPx };
}

export function computeNeighborHudPosition(input: NeighborHudInput): NeighborHudPosition {
  const gap = Math.max(0, input.gap ?? 4);
  const pad = Math.max(0, input.pad ?? 8);
  const horiz = computeClampedHudPosition(
    input.startRatio,
    input.endRatio,
    input.waveWidth,
    input.hudWidth,
    pad,
    input.viewport,
  );

  const safeStackH = Math.max(0, input.stackHeight);
  const safeHudH = Math.max(0, input.hudHeight);
  if (safeStackH <= 0 || input.laneBottom <= input.laneTop) {
    return {
      ...horiz,
      topPx: Math.max(0, input.laneTop),
      placement: 'inside-bottom',
    };
  }

  const laneTop = Math.max(0, Math.min(safeStackH, input.laneTop));
  const laneBottom = Math.max(laneTop, Math.min(safeStackH, input.laneBottom));
  const spaceBelow = safeStackH - laneBottom - gap;
  const spaceAbove = laneTop - gap;

  if (spaceBelow >= safeHudH + gap) {
    return {
      ...horiz,
      topPx: laneBottom + gap,
      placement: 'below',
    };
  }

  if (spaceAbove >= safeHudH + gap) {
    return {
      ...horiz,
      topPx: laneTop - safeHudH - gap,
      placement: 'above',
    };
  }

  const maxTop = Math.max(laneTop, safeStackH - safeHudH - gap);
  const minTop = Math.min(maxTop, laneTop + gap);
  const topPx = Math.max(minTop, Math.min(maxTop, laneBottom - safeHudH - gap));
  return {
    ...horiz,
    topPx,
    placement: 'inside-bottom',
  };
}
