import React, { useEffect, useMemo, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import {
  FILTER_BOUNDS,
  VOLUME_BOUNDS,
  type DAWTrack,
  type SectionEditRegion,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { formatTrackBadgeFull, getStemColor } from '@/lib/daw/palette';
import { readTheme } from '@/lib/theme';
import { useGuideOwner } from '@/components/guide/owners';
import { Tooltip } from '@/components/ui/tooltip';
import { useTargetTrack } from './target';

interface ChannelDeckProps {
  track: DAWTrack;
  isMaster: boolean;
  selection: { start: number; end: number } | null;
  isSectionMode: boolean;
  activeSectionEdit: SectionEditRegion | null;
  onCycleChannel: () => void;
}

const formatDb = (val: number) => `${val > 0 ? `+${val}` : val} dB`;
const formatCutoff = (val: number) =>
  val >= 1000 ? `${(val / 1000).toFixed(1)}kHz` : `${Math.round(val)}Hz`;
const formatPan = (val: number) =>
  val === 0
    ? 'C'
    : val < 0
      ? `L${Math.round(Math.abs(val) * 100)}`
      : `R${Math.round(val * 100)}`;

const ChannelDeck: React.FC<ChannelDeckProps> = ({
  track,
  isMaster,
  selection,
  isSectionMode,
  activeSectionEdit,
  onCycleChannel,
}) => {
  const songId = useDawStore((s) => s.songId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackFx = useDawStore((s) => s.updateTrackFx);
  const updateSectionMixer = useDawStore((s) => s.updateSectionMixer);
  const updateSectionFx = useDawStore((s) => s.updateSectionFx);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const auditionId = useDawStore((s) => s.auditionId);

  const theme = useMemo(() => readTheme(), []);
  const [level, setLevel] = useState(-Infinity);
  const [peak, setPeak] = useState(-Infinity);

  useEffect(() => {
    setPeak(-Infinity);
    if (!isPlaying && !auditionId) {
      setLevel(-Infinity);
      return;
    }
    let frame = 0;
    const update = () => {
      const value = dawEngine.level(track.id);
      setLevel(value);
      setPeak((prev) => Math.max(prev, value));
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [track.id, isPlaying, auditionId]);

  const vol = isSectionMode
    ? (activeSectionEdit?.volume ?? VOLUME_BOUNDS.default)
    : (track.mixer?.volume ?? track.volume ?? VOLUME_BOUNDS.default);
  const pan = isSectionMode
    ? (activeSectionEdit?.pan ?? 0.0)
    : (track.mixer?.pan ?? track.pan ?? 0.0);
  const activeLow = isSectionMode ? (activeSectionEdit?.fx?.eq?.low ?? 0) : (track.fx?.eq?.low ?? 0);
  const activeMid = isSectionMode ? (activeSectionEdit?.fx?.eq?.mid ?? 0) : (track.fx?.eq?.mid ?? 0);
  const activeHigh = isSectionMode ? (activeSectionEdit?.fx?.eq?.high ?? 0) : (track.fx?.eq?.high ?? 0);
  const activeCutoff = isSectionMode
    ? (activeSectionEdit?.fx?.filter?.enabled ? activeSectionEdit.fx.filter.cutoff : FILTER_BOUNDS.default)
    : (track.fx?.filter?.enabled ? track.fx.filter.cutoff : FILTER_BOUNDS.default);

  const accentColor = isMaster ? theme.accent : getStemColor(track.name);
  const channelLabel = isSectionMode ? `${track.name} section` : track.name;

  const handleEqChange = (band: 'low' | 'mid' | 'high', val: number) => {
    const low = band === 'low' ? val : activeLow;
    const mid = band === 'mid' ? val : activeMid;
    const high = band === 'high' ? val : activeHigh;
    const updated = {
      enabled: low !== 0 || mid !== 0 || high !== 0,
      low,
      mid,
      high,
    };
    if (isSectionMode) {
      updateSectionFx('eq', updated);
      return;
    }
    updateTrackFx(track.id, 'eq', updated);
  };

  const handleCutoffChange = (val: number) => {
    const baseFilter = isSectionMode ? activeSectionEdit?.fx?.filter : track.fx?.filter;
    const filterConfig = {
      enabled: val < FILTER_BOUNDS.activeThreshold,
      cutoff: val,
      resonance: baseFilter?.resonance ?? 1.0,
      type: baseFilter?.type ?? ('lowpass' as const),
    };
    if (isSectionMode) {
      updateSectionFx('filter', filterConfig);
      return;
    }
    updateTrackFx(track.id, 'filter', filterConfig);
  };

  const handleVolChange = (val: number) => {
    if (isSectionMode) {
      updateSectionMixer({ volume: val });
      return;
    }
    updateTrackMixer(track.id, { volume: val });
  };

  const handlePanChange = (val: number) => {
    if (isSectionMode) {
      updateSectionMixer({ pan: val });
      return;
    }
    updateTrackMixer(track.id, { pan: val });
  };

  useGuideOwner({
    id: 'mixer',
    scope: `${songId ?? 'loading'}:${track.id}`,
    handles: (step) => ['X1', 'X2', 'X5'].includes(step.id),
    prepare: ({ bind }) => {
      const laneId = bind('mixer-lane', track.id);
      if (laneId !== track.id) {
        return { unavailable: 'The Mixer target changed. Reopen this guide on the lane you want.' };
      }
      return { focus: 'input[type="range"]' };
    },
  });

  const volDb = vol > 0.0001 ? (20 * Math.log10(vol)).toFixed(1) : '-inf';
  const meterPct = Math.min(100, Math.max(0, ((level + 60) / 60) * 100));

  return (
    <div
      className={`mixer-horizontal-deck ${isMaster ? 'mixer-deck-master' : ''}`}
      style={{ '--accent-color': accentColor } as React.CSSProperties}
    >
      <div data-guide="mixer.level-pan" className="mixer-horiz-fader-row">
        <div className="mixer-horiz-identity">
          <Tooltip
            title={`Mixer Target: ${
              isSectionMode && selection
                ? `Master Section (${selection.start.toFixed(1)}s–${selection.end.toFixed(1)}s)`
                : track.name
            }`}
            description="Click to cycle channel or pick any stem on the left"
          >
            <button
              type="button"
              onClick={onCycleChannel}
              className="mixer-strip-badge daw-badge"
            >
              {isMaster ? (selection ? 'MASTER•SEC' : 'MASTER') : formatTrackBadgeFull(track)}
            </button>
          </Tooltip>
          {isMaster && selection && (
            <Tooltip title={track.name}>
              <span className="mixer-strip-title">
                {`${selection.start.toFixed(1)}s–${selection.end.toFixed(1)}s`}
              </span>
            </Tooltip>
          )}
        </div>

        <Tooltip
          title={isSectionMode ? 'Section Volume Fader' : 'Volume Fader'}
          description="Double-click to reset to 0.0 dB"
        >
          <div className="mixer-horiz-fader-well">
            <Volume2 size={13} className="mixer-fader-icon" />
            <div className="mixer-horiz-fader-track-wrap">
              <div className="mixer-horiz-meter-lane">
                <div
                  className="mixer-horiz-meter-fill"
                  data-level={Number.isFinite(level) ? level.toFixed(1) : 'silent'}
                  style={{ '--meter-w': `${meterPct}%` } as React.CSSProperties}
                />
              </div>
              <input
                type="range"
                data-guide="mixer.reset-control"
                className="mixer-horiz-fader"
                min={VOLUME_BOUNDS.min}
                max={isSectionMode ? VOLUME_BOUNDS.sectionMax : VOLUME_BOUNDS.max}
                step={VOLUME_BOUNDS.step}
                value={vol}
                onChange={(e) => handleVolChange(parseFloat(e.target.value))}
                onDoubleClick={() => handleVolChange(VOLUME_BOUNDS.default)}
                aria-label={isSectionMode ? 'Master Section Volume' : `${track.name} Volume`}
              />
            </div>
            <Tooltip
              title={`Peak: ${Number.isFinite(peak) ? peak.toFixed(1) : '-∞'} dB`}
              description="Double-click to reset"
            >
              <span
                className="mixer-fader-readout"
                onDoubleClick={() => handleVolChange(VOLUME_BOUNDS.default)}
              >
                {volDb} dB
              </span>
            </Tooltip>
          </div>
        </Tooltip>
      </div>

      <div className="mixer-horiz-matrix">
        <Tooltip title="Low Shelf 120Hz" description="Double-click to reset">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">BASS</span>
              <span className="mixer-knob-readout">{formatDb(activeLow)}</span>
            </div>
            <input
              type="range"
              aria-label={`${channelLabel} Bass`}
              className="mixer-rotary-slider"
              min={-12}
              max={12}
              step={0.5}
              value={activeLow}
              onChange={(e) => handleEqChange('low', parseFloat(e.target.value))}
              onDoubleClick={() => handleEqChange('low', 0)}
            />
          </div>
        </Tooltip>

        <Tooltip title="Mid Peaking 1kHz" description="Double-click to reset">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">MID</span>
              <span className="mixer-knob-readout">{formatDb(activeMid)}</span>
            </div>
            <input
              type="range"
              aria-label={`${channelLabel} Mid`}
              className="mixer-rotary-slider"
              min={-12}
              max={12}
              step={0.5}
              value={activeMid}
              onChange={(e) => handleEqChange('mid', parseFloat(e.target.value))}
              onDoubleClick={() => handleEqChange('mid', 0)}
            />
          </div>
        </Tooltip>

        <Tooltip title="High Shelf 6kHz" description="Double-click to reset">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">HIGH</span>
              <span className="mixer-knob-readout">{formatDb(activeHigh)}</span>
            </div>
            <input
              type="range"
              aria-label={`${channelLabel} High`}
              className="mixer-rotary-slider"
              min={-12}
              max={12}
              step={0.5}
              value={activeHigh}
              onChange={(e) => handleEqChange('high', parseFloat(e.target.value))}
              onDoubleClick={() => handleEqChange('high', 0)}
            />
          </div>
        </Tooltip>

        <Tooltip title="Low-Pass Filter Cutoff" description="Double-click to reset">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">FILTER</span>
              <span className="mixer-filter-readout">{formatCutoff(activeCutoff)}</span>
            </div>
            <input
              type="range"
              data-guide="mixer.tone"
              aria-label={`${channelLabel} Filter cutoff`}
              className="mixer-filter-slider"
              min={FILTER_BOUNDS.min}
              max={FILTER_BOUNDS.max}
              step={FILTER_BOUNDS.step}
              value={activeCutoff}
              onChange={(e) => handleCutoffChange(parseFloat(e.target.value))}
              onDoubleClick={() => handleCutoffChange(FILTER_BOUNDS.default)}
            />
          </div>
        </Tooltip>

        <Tooltip title="Stereo Panning" description="Double-click to center">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">PAN</span>
              <span className="mixer-pan-readout">{formatPan(pan)}</span>
            </div>
            <input
              type="range"
              aria-label={`${channelLabel} Pan`}
              className="mixer-pan-slider"
              min={-1}
              max={1}
              step={0.05}
              value={pan}
              onChange={(e) => handlePanChange(parseFloat(e.target.value))}
              onDoubleClick={() => handlePanChange(0)}
            />
          </div>
        </Tooltip>
      </div>
    </div>
  );
};

export const Mixer: React.FC = () => {
  const {
    track,
    isMaster,
    selection,
    isSectionMode,
    activeSectionEdit,
    cycleTargetTrack,
  } = useTargetTrack();

  if (!track) return null;

  return (
    <div className="mixer-console-container">
      <ChannelDeck
        track={track}
        isMaster={isMaster}
        selection={selection}
        isSectionMode={isSectionMode}
        activeSectionEdit={activeSectionEdit}
        onCycleChannel={cycleTargetTrack}
      />
    </div>
  );
};
