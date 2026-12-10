import React, { useRef } from 'react';
import { computeLayout, type RatioRange, type Viewport } from './geometry';

export interface PanBand {
  top: number;
  height: number;
}

export interface RangeProps {
  selection: RatioRange;
  viewport: Viewport;
  laneWidth: number;
  isCoarse: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  className?: string;
  panBand?: PanBand | null;
  onChange: (next: RatioRange) => void;
  onTap?: (clientX: number, clientY: number) => void;
  minSpan?: number;
  tapThresholdPx?: number;
}

type HandleMode = 'start' | 'end' | 'pan';

export const Range: React.FC<RangeProps> = ({
  selection,
  viewport,
  laneWidth,
  isCoarse,
  containerRef,
  className,
  panBand = null,
  onChange,
  onTap,
  minSpan = 0.01,
  tapThresholdPx = 5,
}) => {
  const dragRef = useRef<{
    mode: HandleMode;
    x: number;
    selection: RatioRange;
    width: number;
    moved: boolean;
  } | null>(null);

  const startPct = (selection.start - viewport.viewOffset) * viewport.zoomFactor * 100;
  const endPct = (selection.end - viewport.viewOffset) * viewport.zoomFactor * 100;
  if (endPct < 0 || startPct > 100) return null;

  const clampedStart = Math.max(0, Math.min(100, startPct));
  const clampedEnd = Math.max(clampedStart, Math.min(100, endPct));
  const handleW = isCoarse ? 44 : 14;
  const layout =
    laneWidth > 0
      ? computeLayout((clampedStart / 100) * laneWidth, (clampedEnd / 100) * laneWidth, laneWidth, handleW)
      : null;

  const handleDown = (event: React.PointerEvent<HTMLButtonElement>, mode: HandleMode) => {
    const el = containerRef.current;
    if (!el) return;
    event.stopPropagation();
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch { /* ignore capture error */ }
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      mode,
      x: event.clientX,
      selection,
      width: Math.max(1, rect.width),
      moved: false,
    };
  };

  const handleMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    event.stopPropagation();
    if (drag.mode === 'pan' && !drag.moved && Math.abs(event.clientX - drag.x) < tapThresholdPx) {
      return;
    }
    drag.moved = true;
    const delta = (event.clientX - drag.x) / Math.max(1, drag.width) / viewport.zoomFactor;
    if (drag.mode === 'start') {
      onChange({
        start: Math.max(0, Math.min(drag.selection.end - minSpan, drag.selection.start + delta)),
        end: drag.selection.end,
      });
    } else if (drag.mode === 'end') {
      onChange({
        start: drag.selection.start,
        end: Math.min(1, Math.max(drag.selection.start + minSpan, drag.selection.end + delta)),
      });
    } else {
      const span = drag.selection.end - drag.selection.start;
      const start = Math.max(0, Math.min(1 - span, drag.selection.start + delta));
      onChange({ start, end: start + span });
    }
  };

  const handleUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch { /* ignore release error */ }
    if (drag && !drag.moved && Math.abs(event.clientX - drag.x) < tapThresholdPx) {
      onTap?.(event.clientX, event.clientY);
    }
  };

  const hasScopedPanBand = Boolean(panBand && panBand.height > 0);
  const tintStyle: React.CSSProperties = layout
    ? {
        left: `${layout.panLeft}px`,
        width: `${layout.panWidth}px`,
      }
    : ({
        '--range-left': `${clampedStart}%`,
        '--range-width': `${clampedEnd - clampedStart}%`,
      } as React.CSSProperties);

  return (
    <div className={className ? `waveform-selection ${className}` : 'waveform-selection'}>
      {hasScopedPanBand && (
        <div className="waveform-range-tint" style={tintStyle} aria-hidden="true" />
      )}
      {(['start', 'end', 'pan'] as const).map((mode) => {
        if (mode === 'start' && (startPct < -2 || startPct > 102)) return null;
        if (mode === 'end' && (endPct < -2 || endPct > 102)) return null;

        const rangeStyle: React.CSSProperties = layout
          ? mode === 'start'
            ? ({
                left: `${layout.startLeft}px`,
                width: `${layout.startWidth}px`,
                '--line-offset': `${layout.startLineOffset}px`,
              } as React.CSSProperties)
            : mode === 'end'
              ? ({
                  left: `${layout.endLeft}px`,
                  width: `${layout.endWidth}px`,
                  '--line-offset': `${layout.endLineOffset}px`,
                } as React.CSSProperties)
              : ({
                  left: `${layout.panLeft}px`,
                  width: `${layout.panWidth}px`,
                  ...(hasScopedPanBand && panBand
                    ? { top: `${panBand.top}px`, height: `${panBand.height}px` }
                    : {}),
                } as React.CSSProperties)
          : mode === 'pan'
            ? ({
                '--range-left': `${clampedStart}%`,
                '--range-width': `${clampedEnd - clampedStart}%`,
                ...(hasScopedPanBand && panBand
                  ? { top: `${panBand.top}px`, height: `${panBand.height}px` }
                  : {}),
              } as React.CSSProperties)
            : ({
                '--range-left': `${mode === 'end' ? clampedEnd : clampedStart}%`,
              } as React.CSSProperties);

        return (
          <button
            key={mode}
            type="button"
            className={`waveform-range ${mode}${mode === 'pan' && hasScopedPanBand ? ' is-band' : ''}${layout?.flippedOutward && mode !== 'pan' ? ' is-outward' : ''}`}
            aria-label={mode === 'pan' ? 'Move selection' : `Selection ${mode}`}
            style={rangeStyle}
            onPointerDown={(event) => handleDown(event, mode)}
            onPointerMove={handleMove}
            onPointerUp={handleUp}
            onPointerCancel={handleUp}
            onClick={(event) => event.stopPropagation()}
          />
        );
      })}
    </div>
  );
};
