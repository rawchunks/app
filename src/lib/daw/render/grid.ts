import { formatTimecode, secondsPerBar } from '../snap';
import type { ScoreChord, ScoreSection } from '../types';

export interface RulerTick {
  timeSec: number;
  x: number;
  bar: number;
  beat: number;
  major: boolean;
  barLabel: string;
  timeLabel: string;
}

export interface RulerPillInput {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
  chords?: string[];
  color?: string;
}

export interface RulerPillLayout {
  id: string;
  label: string;
  displayLabel: string;
  chordLabel: string;
  x: number;
  width: number;
  color: string;
  startSec: number;
  endSec: number;
  compact: boolean;
}

export interface LayoutRulerPillsOptions {
  width: number;
  viewStart: number;
  viewEnd: number;
  gap?: number;
  minPillWidth?: number;
  compactMode?: boolean;
}

const SECTION_COLORS: Record<string, string> = {
  intro: '#00ff41',
  verse: '#00ff41',
  pre: '#00ccff',
  chorus: '#00ccff',
  bridge: '#a855f7',
  outro: '#a855f7',
  solo: '#ffaa00',
  drop: '#ff00a0',
};

function resolveSectionColor(label: string, explicit?: string): string {
  if (explicit) return explicit;
  const low = label.toLowerCase();
  for (const [key, color] of Object.entries(SECTION_COLORS)) {
    if (low.includes(key)) return color;
  }
  return '#00ff41';
}

export function abbreviateSectionLabel(label: string): string {
  const clean = label.trim();
  const low = clean.toLowerCase();
  const verseMatch = low.match(/^verse\s*(\d*)$/);
  if (verseMatch) return `V${verseMatch[1] || '1'}`;
  if (low.startsWith('pre')) return 'Pre';
  if (low.startsWith('chorus')) return 'Ch';
  if (low.startsWith('bridge')) return 'Br';
  if (low.startsWith('outro')) return 'Out';
  if (low.startsWith('intro')) return 'In';
  return clean.slice(0, 4);
}

/**
 * Strictly non-overlapping horizontal pill layout for both Desktop (1440px) and Mobile (390px).
 * Guarantees:
 *   1. 0 <= pill.x && pill.x + pill.width <= width
 *   2. pill[i].x + pill[i].width + gap <= pill[i+1].x (zero overlap!)
 *   3. Compact labels & chord elision when narrow.
 */
export function layoutRulerPills(
  items: readonly RulerPillInput[],
  opts: LayoutRulerPillsOptions,
): RulerPillLayout[] {
  const width = Math.max(0, opts.width);
  const span = Math.max(0.001, opts.viewEnd - opts.viewStart);
  const gap = Math.max(1, opts.gap ?? 3);
  const minPillWidth = Math.max(16, opts.minPillWidth ?? (width <= 420 ? 28 : 42));
  const isCompactViewport = Boolean(opts.compactMode || width <= 480);

  if (width <= 0 || items.length === 0) return [];

  const visible = items
    .filter((item) => item.endSec > opts.viewStart && item.startSec < opts.viewEnd)
    .sort((a, b) => a.startSec - b.startSec);

  if (visible.length === 0) return [];

  const result: RulerPillLayout[] = [];
  let cursorX = 0;

  for (let i = 0; i < visible.length; i++) {
    const item = visible[i];
    const clampedStart = Math.max(opts.viewStart, item.startSec);
    const clampedEnd = Math.min(opts.viewEnd, item.endSec);
    const rawX = ((clampedStart - opts.viewStart) / span) * width;
    const rawEnd = ((clampedEnd - opts.viewStart) / span) * width;

    const x = Math.max(cursorX, Math.round(rawX));
    const remainingCount = visible.length - 1 - i;
    const maxEnd = Math.max(x, width - remainingCount * (minPillWidth + gap));
    const desiredEnd = Math.min(maxEnd, Math.round(rawEnd) - gap);
    const pillWidth = Math.min(width - x, Math.max(minPillWidth, desiredEnd - x));

    if (x >= width || pillWidth < 12) continue;

    // Ensure next pill cannot overlap this one even when width is tight
    const finalWidth = Math.min(pillWidth, Math.max(0, width - x));
    if (finalWidth < 12) continue;

    const compact = isCompactViewport || finalWidth < 74;
    const baseLabel = compact ? abbreviateSectionLabel(item.label) : item.label;
    const maxChars = Math.max(2, Math.floor((finalWidth - 10) / 7));
    const displayLabel = baseLabel.length > maxChars ? `${baseLabel.slice(0, Math.max(1, maxChars - 1))}…` : baseLabel;

    let chordLabel = '';
    if (!isCompactViewport && item.chords && item.chords.length > 0 && finalWidth >= 104) {
      const joined = item.chords.slice(0, 3).join(' · ');
      const availChars = Math.floor((finalWidth - displayLabel.length * 7 - 24) / 7);
      if (availChars >= 3) {
        chordLabel = joined.length <= availChars ? joined : item.chords[0].slice(0, availChars);
      }
    }

    result.push({
      id: item.id,
      label: item.label,
      displayLabel,
      chordLabel,
      x,
      width: finalWidth,
      color: resolveSectionColor(item.label, item.color),
      startSec: item.startSec,
      endSec: item.endSec,
      compact,
    });

    cursorX = x + finalWidth + gap;
  }

  return result;
}

export function attachChordsToSections(
  sections: readonly ScoreSection[],
  chords: readonly ScoreChord[],
): RulerPillInput[] {
  return sections.map((sec) => {
    const matched: string[] = [];
    for (const ch of chords) {
      if (ch.endSec > sec.startSec && ch.startSec < sec.endSec) {
        if (matched[matched.length - 1] !== ch.chord) {
          matched.push(ch.chord);
        }
      }
    }
    return {
      id: sec.id,
      label: sec.label,
      startSec: sec.startSec,
      endSec: sec.endSec,
      color: sec.color,
      chords: matched,
    };
  });
}

export function computeRulerTicks(opts: {
  width: number;
  viewStart: number;
  viewEnd: number;
  bpm: number;
  timeSignature?: [number, number];
  minMajorSpacingPx?: number;
}): RulerTick[] {
  const width = Math.max(1, opts.width);
  const span = Math.max(0.01, opts.viewEnd - opts.viewStart);
  const barSec = secondsPerBar(opts.bpm, opts.timeSignature ?? [4, 4]);
  const pxPerBar = (barSec / span) * width;
  const minMajorPx = Math.max(48, opts.minMajorSpacingPx ?? (width <= 420 ? 72 : 96));

  const barSteps = [1, 2, 4, 5, 8, 10, 16, 20, 32];
  let barStep = barSteps[barSteps.length - 1];
  for (const step of barSteps) {
    if (pxPerBar * step >= minMajorPx) {
      barStep = step;
      break;
    }
  }

  const firstBar = Math.max(0, Math.floor(opts.viewStart / barSec));
  const alignedFirst = Math.floor(firstBar / barStep) * barStep;
  const lastBar = Math.ceil(opts.viewEnd / barSec) + 1;
  const ticks: RulerTick[] = [];

  for (let b = alignedFirst; b <= lastBar; b += barStep) {
    const t = b * barSec;
    if (t < opts.viewStart - 0.001 || t > opts.viewEnd + 0.001) continue;
    const x = ((t - opts.viewStart) / span) * width;
    ticks.push({
      timeSec: t,
      x,
      bar: b + 1,
      beat: 1,
      major: true,
      barLabel: `${b + 1}:1`,
      timeLabel: formatTimecode(t, false),
    });
  }

  return ticks;
}

export interface RenderRulerOptions {
  viewStart: number;
  viewEnd: number;
  bpm: number;
  timeSignature?: [number, number];
  sections?: readonly ScoreSection[];
  chords?: readonly ScoreChord[];
  playhead?: number;
  loop?: { enabled: boolean; start: number; end: number };
}

export function renderRuler(canvas: HTMLCanvasElement, opts: RenderRulerOptions): RulerPillLayout[] {
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const cssW = Math.max(1, canvas.clientWidth || canvas.width / dpr);
  const cssH = Math.max(1, canvas.clientHeight || canvas.height / dpr);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const topH = Math.round(cssH * 0.48);
  const pillY = topH + 3;
  const pillH = Math.max(14, cssH - pillY - 3);
  const span = Math.max(0.01, opts.viewEnd - opts.viewStart);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#0a0a0a';
  ctx.fillRect(0, 0, cssW, cssH);

  // Strip separator
  ctx.strokeStyle = '#262626';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, topH);
  ctx.lineTo(cssW, topH);
  ctx.stroke();

  // Loop bar
  if (opts.loop?.enabled && opts.loop.end > opts.loop.start) {
    const lx = ((opts.loop.start - opts.viewStart) / span) * cssW;
    const rx = ((opts.loop.end - opts.viewStart) / span) * cssW;
    ctx.fillStyle = 'rgba(255, 170, 0, 0.18)';
    ctx.fillRect(lx, 0, Math.max(2, rx - lx), topH);
    ctx.fillStyle = '#ffaa00';
    ctx.fillRect(lx, 0, Math.max(2, rx - lx), 2);
  }

  // Bar / time ticks
  const ticks = computeRulerTicks({
    width: cssW,
    viewStart: opts.viewStart,
    viewEnd: opts.viewEnd,
    bpm: opts.bpm,
    timeSignature: opts.timeSignature,
  });
  ctx.font = '10px "Courier New", monospace';
  for (const tick of ticks) {
    ctx.strokeStyle = '#333333';
    ctx.beginPath();
    ctx.moveTo(tick.x, 0);
    ctx.lineTo(tick.x, topH);
    ctx.stroke();

    const label = cssW <= 420 ? tick.timeLabel : `${tick.barLabel} ${tick.timeLabel}`;
    ctx.fillStyle = '#d4d4d4';
    ctx.fillText(label, Math.min(cssW - 36, tick.x + 4), topH - 6);
  }

  // Clamped Section + Chord pills
  const pillInputs = opts.sections ? attachChordsToSections(opts.sections, opts.chords ?? []) : [];
  const pills = layoutRulerPills(pillInputs, {
    width: cssW,
    viewStart: opts.viewStart,
    viewEnd: opts.viewEnd,
  });

  for (const pill of pills) {
    ctx.fillStyle = 'rgba(18, 24, 22, 0.9)';
    ctx.fillRect(pill.x, pillY, pill.width, pillH);
    ctx.strokeStyle = pill.color;
    ctx.lineWidth = 1;
    ctx.strokeRect(pill.x + 0.5, pillY + 0.5, Math.max(1, pill.width - 1), Math.max(1, pillH - 1));

    ctx.fillStyle = pill.color;
    ctx.fillText(pill.displayLabel, pill.x + 5, pillY + pillH - 5);

    if (pill.chordLabel) {
      const cw = ctx.measureText(pill.chordLabel).width;
      ctx.fillStyle = '#d4d4d4';
      ctx.fillText(pill.chordLabel, pill.x + pill.width - cw - 6, pillY + pillH - 5);
    }
  }

  // Playhead marker
  if (opts.playhead !== undefined && Number.isFinite(opts.playhead)) {
    const px = ((opts.playhead - opts.viewStart) / span) * cssW;
    if (px >= 0 && px <= cssW) {
      ctx.strokeStyle = '#00ff41';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH);
      ctx.stroke();
    }
  }

  ctx.restore();
  return pills;
}
