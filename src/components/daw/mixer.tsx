import { useGuideOwner } from '../guide/owners';
import React, { useState, useEffect } from 'react';
import {
  useDawStore,
  DAWTrack,
  findSectionEditForRegion,
} from '../../lib/daw/store';
import { dawEngine } from '../../lib/daw/engine';
import { Tooltip } from './tooltip';
import { Volume2 } from 'lucide-react';
import { getStemColor, formatTrackBadgeFull } from '../../lib/daw/palette';

interface HorizontalChannelDeckProps {
  track: DAWTrack;
  isMaster?: boolean;
  onCycleChannel?: () => void;
}

const HorizontalChannelDeck: React.FC<HorizontalChannelDeckProps> = ({
  track,
  isMaster = false,
  onCycleChannel,
}) => {
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackFx = useDawStore((s) => s.updateTrackFx);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const updateSectionMixer = useDawStore((s) => s.updateSectionMixer);
  const updateSectionFx = useDawStore((s) => s.updateSectionFx);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const auditionId = useDawStore((s) => s.auditionId);

  const [level, setLevel] = useState(-Infinity);
  const [peak, setPeak] = useState(-Infinity);

  useEffect(() => {
    setPeak(-Infinity);
    if (!isPlaying && !auditionId) {
      setLevel(-Infinity);
      return;
    }
    let frame: number;
    const update = () => {
      const value = dawEngine.level(track.id);
      setLevel(value);
      setPeak((prev) => Math.max(prev, value));
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [track.id, isPlaying, auditionId]);

  const isSectionMode = Boolean(isMaster && selection);
  const activeSectionEdit = isSectionMode ? findSectionEditForRegion(sectionEdits, selection) : null;
  const vol = isSectionMode ? (activeSectionEdit?.volume ?? 1.0) : (track.mixer?.volume ?? track.volume ?? 1.0);
  const pan = isSectionMode ? (activeSectionEdit?.pan ?? 0.0) : (track.mixer?.pan ?? track.pan ?? 0.0);
  const activeLow = isSectionMode ? (activeSectionEdit?.fx?.eq?.low ?? 0) : (track.fx?.eq?.low ?? 0);
  const activeMid = isSectionMode ? (activeSectionEdit?.fx?.eq?.mid ?? 0) : (track.fx?.eq?.mid ?? 0);
  const activeHigh = isSectionMode ? (activeSectionEdit?.fx?.eq?.high ?? 0) : (track.fx?.eq?.high ?? 0);
  const activeCutoff = isSectionMode
    ? (activeSectionEdit?.fx?.filter?.enabled ? activeSectionEdit.fx.filter.cutoff : 20000)
    : (track.fx?.filter?.enabled ? track.fx.filter.cutoff : 20000);

  const accentColor = isMaster ? '#00ffff' : getStemColor(track.name);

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
      enabled: val < 19900,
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
    id: 'mixer', scope: `${useDawStore.getState().songId}:${track.id}`, handles: step => ['X1', 'X2', 'X5'].includes(step.id), prepare: ({ bind }) => {
      const laneId = bind('mixer-lane', track.id);
      if (laneId !== track.id) return { unavailable: 'The Mixer target changed. Reopen this guide on the lane you want.' };
      return { focus: 'input[type="range"]' };
    }
  });

  const volDb = vol > 0.0001 ? (20 * Math.log10(vol)).toFixed(1) : '-inf';
  const meterPct = Math.min(100, Math.max(0, ((level + 60) / 60) * 100));

  return (
    <div
      className={`mixer-horizontal-deck ${isMaster ? 'mixer-deck-master' : ''}`}
      style={{ '--accent-color': accentColor } as React.CSSProperties}
    >
      {/* Row 1: Channel Identity + Horizontal Fader & Live Meter */}
      <div data-guide="mixer.level-pan" className="mixer-horiz-fader-row">
        <div className="mixer-horiz-identity">
          <Tooltip
            title={`Mixer Target: ${isSectionMode && selection ? `Master Section (${selection.start.toFixed(1)}s–${selection.end.toFixed(1)}s)` : track.name}`}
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

        <Tooltip title={isSectionMode ? 'Section Volume Fader' : 'Volume Fader'} description="Double-click to reset to 0.0 dB">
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
                data-guide="mixer.reset-control" className="mixer-horiz-fader"
                min="0.0"
                max={isSectionMode ? '2.0' : '1.3'}
                step="0.01"
                value={vol}
                onChange={(e) => handleVolChange(parseFloat(e.target.value))}
                onDoubleClick={() => handleVolChange(1.0)}
                aria-label={isSectionMode ? 'Master Section Volume' : `${track.name} Volume`}
              />
            </div>
            <Tooltip title={`Peak: ${Number.isFinite(peak) ? peak.toFixed(1) : '-∞'} dB`} description="Double-click to reset">
              <span
                className="mixer-fader-readout"
                onDoubleClick={() => handleVolChange(1.0)}
              >
                {volDb} dB
              </span>
            </Tooltip>
          </div>
        </Tooltip>
      </div>

      {/* Row 2: Proportional Horizontal Parameter Matrix (EQ / Filter / Pan) */}
      <div className="mixer-horiz-matrix">
        <Tooltip title="Low Shelf 120Hz" description="Double-click to reset">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">BASS</span>
              <span className="mixer-knob-readout">{activeLow > 0 ? `+${activeLow}` : activeLow} dB</span>
            </div>
            <input
              type="range"
              aria-label={`${isSectionMode ? `${track.name} section` : track.name} Bass`}
              className="mixer-rotary-slider"
              min="-12"
              max="12"
              step="0.5"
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
              <span className="mixer-knob-readout">{activeMid > 0 ? `+${activeMid}` : activeMid} dB</span>
            </div>
            <input
              type="range"
              aria-label={`${isSectionMode ? `${track.name} section` : track.name} Mid`}
              className="mixer-rotary-slider"
              min="-12"
              max="12"
              step="0.5"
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
              <span className="mixer-knob-readout">{activeHigh > 0 ? `+${activeHigh}` : activeHigh} dB</span>
            </div>
            <input
              type="range"
              aria-label={`${isSectionMode ? `${track.name} section` : track.name} High`}
              className="mixer-rotary-slider"
              min="-12"
              max="12"
              step="0.5"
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
              <span className="mixer-filter-readout">
                {activeCutoff >= 1000 ? `${(activeCutoff / 1000).toFixed(1)}kHz` : `${Math.round(activeCutoff)}Hz`}
              </span>
            </div>
            <input
              type="range"
              data-guide="mixer.tone" aria-label={`${isSectionMode ? `${track.name} section` : track.name} Filter cutoff`} className="mixer-filter-slider"
              min="200"
              max="20000"
              step="100"
              value={activeCutoff}
              onChange={(e) => handleCutoffChange(parseFloat(e.target.value))}
              onDoubleClick={() => handleCutoffChange(20000)}
            />
          </div>
        </Tooltip>

        <Tooltip title="Stereo Panning" description="Double-click to center">
          <div className="mixer-param-cell">
            <div className="mixer-param-header">
              <span className="mixer-knob-name">PAN</span>
              <span className="mixer-pan-readout">
                {pan === 0 ? 'C' : pan < 0 ? `L${Math.round(Math.abs(pan) * 100)}` : `R${Math.round(pan * 100)}`}
              </span>
            </div>
            <input
              type="range"
              aria-label={`${isSectionMode ? `${track.name} section` : track.name} Pan`}
              className="mixer-pan-slider"
              min="-1.0"
              max="1.0"
              step="0.05"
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
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);

  const masterTrack = tracks.find((t) => t.id === 'master') ?? tracks[0];
  if (!masterTrack) return null;

  const stemTracks = tracks.filter((t) => t.id !== 'master');
  const allChannels: DAWTrack[] = [masterTrack, ...stemTracks];

  const activeTrack =
    allChannels.find((t) => t.id === selectedTrackId) || masterTrack;
  const isActiveMaster = activeTrack.id === 'master';

  const cycleChannel = () => {
    if (allChannels.length <= 1) return;
    const idx = allChannels.findIndex((t) => t.id === activeTrack.id);
    const next = allChannels[(idx + 1) % allChannels.length];
    if (next) setSelectedTrackId(next.id);
  };

  return (
    <div className="mixer-console-container">
      <HorizontalChannelDeck
        track={activeTrack}
        isMaster={isActiveMaster}
        onCycleChannel={cycleChannel}
      />
    </div>
  );
};
