import React from 'react';
import { Tooltip } from './tooltip';

export interface Props {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  onChange: (value: number) => void;
  label?: string;
  unit?: string;
  formatValue?: (val: number) => string;
  color?: string;
  className?: string;
  ariaLabel?: string;
  ariaValueText?: string;
}

export const Slider: React.FC<Props> = ({
  value,
  min,
  max,
  step = 1,
  defaultValue,
  onChange,
  label,
  unit = '',
  formatValue,
  color = 'var(--primary)',
  className = '',
  ariaLabel,
  ariaValueText,
}) => {
  const span = max - min;
  const percentage = span > 0 ? Math.max(0, Math.min(100, ((value - min) / span) * 100)) : 0;

  return (
    <div className={`cyber-slider-wrap ${className}`.trim()}>
      {(label || unit || formatValue) && (
        <div className="cyber-slider-header">
          {label && <span className="cyber-slider-label">{label}</span>}
          <span className="cyber-slider-val">
            {formatValue ? formatValue(value) : `${value}${unit}`}
          </span>
        </div>
      )}
      <div className="cyber-slider-track">
        <Tooltip
          title={defaultValue !== undefined ? 'Double-click to reset' : ''}
          className="cyber-slider-input-wrap"
        >
          <input
            type="range"
            aria-label={ariaLabel ?? label}
            aria-valuetext={ariaValueText}
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(e) => onChange(parseFloat(e.target.value))}
            onDoubleClick={defaultValue !== undefined ? () => onChange(defaultValue) : undefined}
            className="cyber-slider-input"
            style={{
              '--slider-color': color,
              '--slider-pct': `${percentage}%`,
            } as React.CSSProperties}
          />
        </Tooltip>
      </div>
    </div>
  );
};
