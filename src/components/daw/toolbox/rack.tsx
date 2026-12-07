import React, { useRef, useState } from 'react';
import { Power, RotateCcw } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_FX,
  DEFAULT_WAVE_SCULPT,
  FILTER_BOUNDS,
  createDefaultWaveSculpt,
  isIdentityWaveSculpt,
  isSectionEditFxModified,
  isTrackFxModified,
  type DAWTrack,
  type DSPFxConfig,
} from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useGuideOwner } from '@/components/guide/owners';
import { FX_STEPS } from '@/components/guide/steps';
import { Slider } from '@/components/ui/slider';
import { Tooltip } from '@/components/ui/tooltip';
import { useTargetTrack } from './target';

export interface RackProps {
  track?: DAWTrack;
  active?: boolean;
}

type RackModuleKey = keyof DSPFxConfig | 'sculpt';

const DSP_MODULES: { key: RackModuleKey; short: string; label: string; desc: string }[] = [
  { key: 'sculpt', short: 'WAV', label: 'Wave-Design & Peak-Sculpt', desc: 'Regional extremes (Crest, Drive) & monotone wave extension (Texture, Fades)' },
  { key: 'eq', short: 'EQ', label: '3-Band Equalizer', desc: 'Shape Low, Mid, and High frequency balance (±12 dB)' },
  { key: 'filter', short: 'FLT', label: 'Resonant Filter', desc: 'Multi-mode Lowpass, Highpass, or Bandpass frequency filter' },
  { key: 'distortion', short: 'DRV', label: 'Harmonic Drive', desc: 'Warm tube overdrive and harmonic saturation' },
  { key: 'chorus', short: 'CHR', label: 'Stereo Chorus', desc: 'Modulated stereo widening and detuned ensemble' },
  { key: 'delay', short: 'DLY', label: 'Feedback Delay', desc: 'Tempo-synced stereo echo with feedback control' },
  { key: 'reverb', short: 'REV', label: 'Studio Reverb', desc: 'Algorithmic spatial room & hall decay' },
  { key: 'compressor', short: 'CMP', label: 'Bus Compressor', desc: 'Dynamic range compression (Threshold, Ratio, Attack, Release)' },
  { key: 'spatial', short: '3D', label: '3D Binaural Spatial Panner', desc: 'HRTF 3D spatial placement (Azimuth, Elevation, Distance)' },
];

const formatPercent = (val: number) => `${Math.round(val * 100)}%`;

export const Rack: React.FC<RackProps> = ({ track, active = true }) => {
  const songId = useDawStore((s) => s.songId);
  const updateTrackFx = useDawStore((s) => s.updateTrackFx);
  const updateTrackSculpt = useDawStore((s) => s.updateTrackSculpt);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const updateSectionFx = useDawStore((s) => s.updateSectionFx);
  const updateSectionSculpt = useDawStore((s) => s.updateSectionSculpt);

  const {
    track: currentTrack,
    isMaster,
    selection,
    isSectionMode,
    activeSectionEdit,
    cycleTargetTrack,
  } = useTargetTrack(track);

  const [activeFxKey, setActiveFxKey] = useState<RackModuleKey>('sculpt');
  const guideFxRef = useRef(activeFxKey);
  guideFxRef.current = activeFxKey;

  useGuideOwner({
    id: 'fx',
    scope: songId ?? 'loading',
    handles: (step) => active && ['X3', 'X4', 'X5'].includes(step.id),
    prepare: ({ step, bind }) => {
      if (!currentTrack) return { unavailable: 'Select a lane to edit its effects.' };
      const laneId = bind('fx-lane', currentTrack.id);
      if (laneId !== currentTrack.id) {
        return { unavailable: 'The effects target changed. Reopen this guide on the lane you want.' };
      }
      if (step.id === 'X4') {
        return {
          retry: () => guideFxRef.current !== activeFxKey,
          ...FX_STEPS[activeFxKey],
          focus:
            activeFxKey === 'filter'
              ? '.dsp-filter-selector .transport-btn-active'
              : 'input[type="range"]',
        };
      }
      if (step.id === 'X5') {
        return { target: activeFxKey === 'sculpt' ? 'fx.wave-reset' : 'mixer.reset-control' };
      }
      return { focus: '[aria-selected="true"]' };
    },
  });

  if (!currentTrack) {
    return <div className="dsp-rack-wrap">Select a lane to edit its effects.</div>;
  }

  const rawFx = (isSectionMode ? activeSectionEdit?.fx : currentTrack.fx) || ({} as Partial<DSPFxConfig>);
  const fx: DSPFxConfig = {
    eq: { ...DEFAULT_FX.eq, ...(rawFx.eq || {}) },
    filter: { ...DEFAULT_FX.filter, ...(rawFx.filter || {}) },
    distortion: { ...DEFAULT_FX.distortion, ...(rawFx.distortion || {}) },
    chorus: { ...DEFAULT_FX.chorus, ...(rawFx.chorus || {}) },
    delay: { ...DEFAULT_FX.delay, ...(rawFx.delay || {}) },
    reverb: { ...DEFAULT_FX.reverb, ...(rawFx.reverb || {}) },
    compressor: { ...DEFAULT_FX.compressor, ...(rawFx.compressor || {}) },
    spatial: { ...DEFAULT_FX.spatial, ...(rawFx.spatial || {}) },
  };
  const sculpt = (isSectionMode ? activeSectionEdit?.sculpt : currentTrack.sculpt) || DEFAULT_WAVE_SCULPT;
  const isSculptActive = !isIdentityWaveSculpt(sculpt);
  const isAnyFxModified = isSectionMode
    ? isSectionEditFxModified(activeSectionEdit)
    : isTrackFxModified(currentTrack);
  const trackColor = isMaster ? 'var(--accent)' : getStemColor(currentTrack.name);
  const trackShortCode = isSectionMode ? 'MST•SEC' : formatTrackBadgeCode(currentTrack);

  const handleFxChange = <K extends keyof DSPFxConfig>(fxKey: K, partial: Partial<DSPFxConfig[K]>) => {
    const nextPartial = 'enabled' in partial
      ? partial
      : ({ ...partial, enabled: true } as Partial<DSPFxConfig[K]>);
    if (isSectionMode) {
      updateSectionFx(fxKey, nextPartial);
      return;
    }
    updateTrackFx(currentTrack.id, fxKey, nextPartial);
  };

  const handleSculptChange = (patch: Partial<typeof DEFAULT_WAVE_SCULPT>) => {
    if (isSectionMode) {
      updateSectionSculpt(patch);
      return;
    }
    updateTrackSculpt(currentTrack.id, patch);
  };

  const handleSculptReset = () => {
    if (isSectionMode) {
      updateSectionSculpt(createDefaultWaveSculpt());
      return;
    }
    resetTrackSculpt(currentTrack.id);
  };

  return (
    <div className="dsp-rack-wrap">
      <div data-guide="fx.modules" className="dsp-chain-bar">
        <Tooltip
          title={
            isSectionMode && selection
              ? `FX Target: Master Section (${selection.start.toFixed(1)}s–${selection.end.toFixed(1)}s)`
              : `FX Target: ${currentTrack.name}`
          }
          description="Click to cycle FX target channel across Master & Lanes"
        >
          <button
            type="button"
            onClick={cycleTargetTrack}
            className={`dsp-track-target-pill ${isAnyFxModified ? 'is-modified' : ''}`}
            style={{ '--channel-color': trackColor } as React.CSSProperties}
          >
            <span className="dsp-track-target-dot" />
            <span>{trackShortCode}</span>
            {isAnyFxModified && <span className="dsp-track-target-dirty" />}
          </button>
        </Tooltip>
        {DSP_MODULES.map((mod) => {
          const isEnabled = mod.key === 'sculpt' ? isSculptActive : fx[mod.key].enabled;
          const isFocused = activeFxKey === mod.key;
          return (
            <Tooltip key={mod.key} title={mod.label} description={mod.desc}>
              <button
                type="button"
                aria-selected={isFocused}
                onClick={() => setActiveFxKey(mod.key)}
                className={`dsp-chain-pill ${isFocused ? 'focused' : ''} ${isEnabled ? 'enabled' : ''}`}
              >
                <span className={`dsp-chain-led ${isEnabled ? 'on' : ''}`} />
                <span>{mod.short}</span>
              </button>
            </Tooltip>
          );
        })}
        {isAnyFxModified && (
          <Tooltip title="Unsaved DSP / wave-sculpt changes">
            <span className="dsp-modified-badge">MOD</span>
          </Tooltip>
        )}
      </div>

      <div className="dsp-modules-grid">
        <div
          data-guide="fx.module.sculpt"
          className={`dsp-module-card ${!isSculptActive ? 'disabled' : ''} ${activeFxKey === 'sculpt' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">WAVE SCULPT</span>
            <Tooltip title="Reset Wave-Design & Peak-Sculpting">
              <button
                type="button"
                data-guide="fx.wave-reset"
                onClick={handleSculptReset}
                className={`dsp-power-btn ${isSculptActive ? 'active' : ''}`}
                disabled={!isSculptActive}
              >
                <RotateCcw size={10} /> RESET
              </button>
            </Tooltip>
          </div>
          <div className="dsp-control-group">
            <Slider
              label="CREST"
              min={-1}
              max={1}
              step={0.05}
              value={sculpt.crest}
              defaultValue={0}
              onChange={(val) => handleSculptChange({ crest: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="TEXTURE"
              min={-1}
              max={1}
              step={0.05}
              value={sculpt.texture}
              defaultValue={0}
              onChange={(val) => handleSculptChange({ texture: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="DRIVE"
              min={0}
              max={1}
              step={0.05}
              value={sculpt.drive}
              defaultValue={0}
              onChange={(val) => handleSculptChange({ drive: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="FADE IN"
              min={0}
              max={0.45}
              step={0.01}
              value={sculpt.fadeIn}
              defaultValue={0}
              onChange={(val) => handleSculptChange({ fadeIn: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="FADE OUT"
              min={0}
              max={0.45}
              step={0.01}
              value={sculpt.fadeOut}
              defaultValue={0}
              onChange={(val) => handleSculptChange({ fadeOut: val })}
              formatValue={formatPercent}
            />
          </div>
        </div>

        <div
          data-guide="fx.module.eq"
          className={`dsp-module-card ${!fx.eq.enabled ? 'disabled' : ''} ${activeFxKey === 'eq' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">EQ</span>
            <PowerToggle
              enabled={fx.eq.enabled}
              onToggle={(enabled) => handleFxChange('eq', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="LOW"
              min={-12}
              max={12}
              step={0.5}
              value={fx.eq.low}
              defaultValue={0}
              onChange={(val) => handleFxChange('eq', { low: val })}
              unit="dB"
            />
            <Slider
              label="MID"
              min={-12}
              max={12}
              step={0.5}
              value={fx.eq.mid}
              defaultValue={0}
              onChange={(val) => handleFxChange('eq', { mid: val })}
              unit="dB"
            />
            <Slider
              label="HIGH"
              min={-12}
              max={12}
              step={0.5}
              value={fx.eq.high}
              defaultValue={0}
              onChange={(val) => handleFxChange('eq', { high: val })}
              unit="dB"
            />
          </div>
        </div>

        <div
          data-guide="fx.module.filter"
          className={`dsp-module-card ${!fx.filter.enabled ? 'disabled' : ''} ${activeFxKey === 'filter' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">FILTER</span>
            <PowerToggle
              enabled={fx.filter.enabled}
              onToggle={(enabled) => handleFxChange('filter', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <div className="dsp-filter-selector">
              {(['lowpass', 'highpass', 'bandpass'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => handleFxChange('filter', { type: mode })}
                  className={`transport-btn dsp-filter-btn ${fx.filter.type === mode ? 'transport-btn-active' : ''}`}
                >
                  {mode.slice(0, 4).toUpperCase()}
                </button>
              ))}
            </div>
            <Slider
              label="CUTOFF"
              min={FILTER_BOUNDS.min}
              max={FILTER_BOUNDS.max}
              step={FILTER_BOUNDS.step}
              value={fx.filter.cutoff}
              defaultValue={FILTER_BOUNDS.default}
              onChange={(val) => handleFxChange('filter', { cutoff: val })}
              unit="Hz"
            />
            <Slider
              label="RESONANCE"
              min={0.1}
              max={18}
              step={0.2}
              value={fx.filter.resonance}
              defaultValue={1}
              onChange={(val) => handleFxChange('filter', { resonance: val })}
              unit="Q"
            />
          </div>
        </div>

        <div
          data-guide="fx.module.distortion"
          className={`dsp-module-card ${!fx.distortion.enabled ? 'disabled' : ''} ${activeFxKey === 'distortion' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">DRIVE</span>
            <PowerToggle
              enabled={fx.distortion.enabled}
              onToggle={(enabled) => handleFxChange('distortion', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="AMOUNT"
              min={0}
              max={1}
              step={0.05}
              value={fx.distortion.drive}
              defaultValue={0.2}
              onChange={(val) => handleFxChange('distortion', { drive: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="MIX"
              min={0}
              max={1}
              step={0.05}
              value={fx.distortion.wet}
              defaultValue={0.5}
              onChange={(val) => handleFxChange('distortion', { wet: val })}
              formatValue={formatPercent}
            />
          </div>
        </div>

        <div
          data-guide="fx.module.chorus"
          className={`dsp-module-card ${!fx.chorus.enabled ? 'disabled' : ''} ${activeFxKey === 'chorus' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">CHORUS</span>
            <PowerToggle
              enabled={fx.chorus.enabled}
              onToggle={(enabled) => handleFxChange('chorus', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="RATE"
              min={0.1}
              max={10}
              step={0.1}
              value={fx.chorus.rate}
              defaultValue={1.5}
              onChange={(val) => handleFxChange('chorus', { rate: val })}
              unit="Hz"
            />
            <Slider
              label="DEPTH"
              min={0}
              max={1}
              step={0.05}
              value={fx.chorus.depth}
              defaultValue={0.5}
              onChange={(val) => handleFxChange('chorus', { depth: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="MIX"
              min={0}
              max={1}
              step={0.05}
              value={fx.chorus.wet}
              defaultValue={0.4}
              onChange={(val) => handleFxChange('chorus', { wet: val })}
              formatValue={formatPercent}
            />
          </div>
        </div>

        <div
          data-guide="fx.module.delay"
          className={`dsp-module-card ${!fx.delay.enabled ? 'disabled' : ''} ${activeFxKey === 'delay' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">DELAY</span>
            <PowerToggle
              enabled={fx.delay.enabled}
              onToggle={(enabled) => handleFxChange('delay', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <div className="dsp-filter-selector">
              {[
                { label: '1/8', val: 0.25 },
                { label: '1/4', val: 0.5 },
                { label: '1/2', val: 1.0 },
              ].map((div) => (
                <button
                  key={div.label}
                  type="button"
                  onClick={() => handleFxChange('delay', { delayTime: div.val })}
                  className={`transport-btn dsp-filter-btn ${Math.abs(fx.delay.delayTime - div.val) < 0.05 ? 'transport-btn-active' : ''}`}
                >
                  {div.label}
                </button>
              ))}
            </div>
            <Slider
              label="TIME"
              min={0.05}
              max={1}
              step={0.05}
              value={fx.delay.delayTime}
              defaultValue={0.25}
              onChange={(val) => handleFxChange('delay', { delayTime: val })}
              unit="s"
            />
            <Slider
              label="FEEDBACK"
              min={0.05}
              max={0.9}
              step={0.05}
              value={fx.delay.feedback}
              defaultValue={0.35}
              onChange={(val) => handleFxChange('delay', { feedback: val })}
              formatValue={formatPercent}
            />
            <Slider
              label="MIX"
              min={0}
              max={1}
              step={0.05}
              value={fx.delay.wet}
              defaultValue={0.3}
              onChange={(val) => handleFxChange('delay', { wet: val })}
              formatValue={formatPercent}
            />
          </div>
        </div>

        <div
          data-guide="fx.module.reverb"
          className={`dsp-module-card ${!fx.reverb.enabled ? 'disabled' : ''} ${activeFxKey === 'reverb' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">REVERB</span>
            <PowerToggle
              enabled={fx.reverb.enabled}
              onToggle={(enabled) => handleFxChange('reverb', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="DECAY"
              min={0.5}
              max={10}
              step={0.5}
              value={fx.reverb.decay}
              defaultValue={2.5}
              onChange={(val) => handleFxChange('reverb', { decay: val })}
              unit="s"
            />
            <Slider
              label="MIX"
              min={0}
              max={1}
              step={0.05}
              value={fx.reverb.wet}
              defaultValue={0.3}
              onChange={(val) => handleFxChange('reverb', { wet: val })}
              formatValue={formatPercent}
            />
          </div>
        </div>

        <div
          data-guide="fx.module.compressor"
          className={`dsp-module-card ${!fx.compressor.enabled ? 'disabled' : ''} ${activeFxKey === 'compressor' ? 'active-module' : ''}`}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">COMPRESSOR</span>
            <PowerToggle
              enabled={fx.compressor.enabled}
              onToggle={(enabled) => handleFxChange('compressor', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="THRESHOLD"
              min={-48}
              max={0}
              step={1}
              value={fx.compressor.threshold}
              defaultValue={-18}
              onChange={(val) => handleFxChange('compressor', { threshold: val })}
              unit="dB"
            />
            <Slider
              label="RATIO"
              min={1}
              max={20}
              step={0.5}
              value={fx.compressor.ratio}
              defaultValue={4}
              onChange={(val) => handleFxChange('compressor', { ratio: val })}
              unit=":1"
            />
            <Slider
              label="ATTACK"
              min={0.001}
              max={0.2}
              step={0.005}
              value={fx.compressor.attack}
              defaultValue={0.01}
              onChange={(val) => handleFxChange('compressor', { attack: val })}
              unit="s"
            />
            <Slider
              label="RELEASE"
              min={0.01}
              max={1}
              step={0.05}
              value={fx.compressor.release}
              defaultValue={0.2}
              onChange={(val) => handleFxChange('compressor', { release: val })}
              unit="s"
            />
          </div>
        </div>

        <div
          data-guide="fx.module.spatial"
          className={`dsp-module-card ${!fx.spatial.enabled ? 'disabled' : ''} ${activeFxKey === 'spatial' ? 'active-module' : ''}`}
          onClick={() => setActiveFxKey('spatial')}
        >
          <div className="dsp-module-header">
            <span className="dsp-module-title">3D BINAURAL (HRTF)</span>
            <PowerToggle
              enabled={fx.spatial.enabled}
              onToggle={(enabled) => handleFxChange('spatial', { enabled })}
            />
          </div>
          <div className="dsp-control-group">
            <Slider
              label="AZIMUTH"
              min={-180}
              max={180}
              step={1}
              value={fx.spatial.azimuth}
              defaultValue={0}
              onChange={(val) => handleFxChange('spatial', { azimuth: val })}
              unit="°"
            />
            <Slider
              label="ELEVATION"
              min={-90}
              max={90}
              step={1}
              value={fx.spatial.elevation}
              defaultValue={0}
              onChange={(val) => handleFxChange('spatial', { elevation: val })}
              unit="°"
            />
            <Slider
              label="DISTANCE"
              min={0.1}
              max={10}
              step={0.1}
              value={fx.spatial.distance}
              defaultValue={1}
              onChange={(val) => handleFxChange('spatial', { distance: val })}
              unit="m"
            />
          </div>
        </div>
      </div>
    </div>
  );
};

const PowerToggle: React.FC<{ enabled: boolean; onToggle: (enabled: boolean) => void }> = ({
  enabled,
  onToggle,
}) => (
  <Tooltip title={enabled ? 'Bypass Effect' : 'Enable Effect'}>
    <button
      type="button"
      onClick={() => onToggle(!enabled)}
      className={`dsp-power-btn ${enabled ? 'active' : ''}`}
    >
      <Power size={10} /> {enabled ? 'ON' : 'OFF'}
    </button>
  </Tooltip>
);
