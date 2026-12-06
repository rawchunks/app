import React, { useEffect, useRef, useState } from 'react';
import { Modal } from './modal';
import { Button } from './button';
import { Tooltip } from './tooltip';
import { useOptions, type TempoPresetOption } from '@/hooks/use-options';
import { cn } from '@/lib/utils';

export interface TempoProps {
  bpm: number;
  min?: number;
  max?: number;
  presets?: readonly TempoPresetOption[];
  onChange: (nextBpm: number) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  renderTrigger?: boolean;
  guideOwner?: string;
  guideAnchor?: string;
  title?: string;
}

export const Tempo: React.FC<TempoProps> = ({
  bpm,
  min: minProp,
  max: maxProp,
  presets: presetsProp,
  onChange,
  open: controlledOpen,
  onOpenChange,
  renderTrigger = true,
  guideOwner = 'tempo',
  guideAnchor = 'editor.tempo-dialog',
  title = 'TEMPO // BPM CONTROLLER',
}) => {
  const { data: options } = useOptions();
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controlledOpen ?? localOpen;
  const setIsOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
  };

  const bpmParam = options?.generation?.parameters?.bpm;
  const min = minProp ?? bpmParam?.min ?? 40;
  const max = maxProp ?? bpmParam?.max ?? 240;
  const presets = presetsProp ?? options?.generation?.tempoPresets ?? [];

  const [draft, setDraft] = useState(String(bpm));
  const tapTimesRef = useRef<number[]>([]);

  useEffect(() => {
    setDraft(String(bpm));
  }, [bpm]);

  const commitBpm = (val: number) => {
    const clamped = Math.max(min, Math.min(max, Math.round(val)));
    setDraft(String(clamped));
    onChange(clamped);
  };

  const handleTapTempo = () => {
    const now = performance.now();
    const taps = tapTimesRef.current.filter((t) => now - t < 2500);
    taps.push(now);
    tapTimesRef.current = taps;
    if (taps.length >= 2) {
      let sum = 0;
      for (let i = 1; i < taps.length; i++) {
        sum += taps[i] - taps[i - 1];
      }
      const avgMs = sum / (taps.length - 1);
      if (avgMs > 0) {
        commitBpm(60000 / avgMs);
      }
    }
  };

  return (
    <>
      {renderTrigger && (
        <Tooltip title="Project Tempo (BPM)" description="Click to open Tempo & BPM Controller">
          <button
            type="button"
            className="editor-bpm-trigger daw-badge"
            onClick={() => setIsOpen(true)}
            aria-label={`Project Tempo ${bpm} BPM — Click to edit`}
          >
            <span className="editor-bpm-trigger-val">{bpm}</span>
            <span className="editor-bpm-trigger-unit">BPM</span>
          </button>
        </Tooltip>
      )}

      <Modal
        guideOwner={guideOwner}
        guideAnchor={guideAnchor}
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        title={title}
        size="sm"
      >
        <div className="editor-bpm-modal">
          <div className="editor-bpm-modal-top">
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm - 5)}
              aria-label="Decrease BPM by 5"
            >
              −5
            </button>
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm - 1)}
              aria-label="Decrease BPM by 1"
            >
              −1
            </button>

            <div className="editor-bpm-typer-wrap">
              <input
                type="number"
                min={min}
                max={max}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v) && v >= min && v <= max) {
                    onChange(v);
                  }
                }}
                onBlur={() => {
                  const v = parseInt(draft, 10);
                  if (!isNaN(v)) commitBpm(v);
                  else setDraft(String(bpm));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const v = parseInt(draft, 10);
                    if (!isNaN(v)) commitBpm(v);
                    setIsOpen(false);
                  }
                }}
                className="editor-bpm-typer-input"
                aria-label="Direct BPM value"
              />
              <span className="editor-bpm-typer-unit">BPM</span>
            </div>

            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm + 1)}
              aria-label="Increase BPM by 1"
            >
              +1
            </button>
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-nudge"
              onClick={() => commitBpm(bpm + 5)}
              aria-label="Increase BPM by 5"
            >
              +5
            </button>
          </div>

          <div className="editor-bpm-slider-row">
            <span className="daw-field-label">{min}</span>
            <input
              type="range"
              min={min}
              max={max}
              step={1}
              value={bpm}
              onChange={(e) => commitBpm(parseInt(e.target.value, 10))}
              className="editor-bpm-range"
              aria-label="BPM Tempo Slider"
            />
            <span className="daw-field-label">{max}</span>
          </div>

          {presets.length > 0 && (
            <div className="editor-bpm-presets-grid">
              {presets.map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  title={preset.desc}
                  className={cn('daw-ctrl-btn editor-bpm-preset-btn', bpm === preset.val && 'active')}
                  onClick={() => commitBpm(preset.val)}
                >
                  <span className="editor-bpm-preset-num">{preset.val}</span>
                  <span className="editor-bpm-preset-tag">{preset.label}</span>
                </button>
              ))}
            </div>
          )}

          <div className="editor-bpm-modal-footer">
            <button
              type="button"
              className="daw-ctrl-btn editor-bpm-tap-btn"
              onClick={handleTapTempo}
            >
              TAP TEMPO
            </button>
            <Button size="sm" variant="primary" onClick={() => setIsOpen(false)}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
};
