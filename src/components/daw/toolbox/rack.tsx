import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Plus, Power, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import { dspHost } from '@/lib/daw/host';
import { mixClient } from '@/lib/daw/client';
import { decodeAudioFile } from '@/lib/audio/peaks';
import type { DAWTrack, Device, DeviceKind } from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useGuideOwner } from '@/components/guide/owners';
import { FX_STEPS } from '@/components/guide/steps';
import { Tooltip } from '@/components/ui/tooltip';
import { DEVICE_CATALOG, DeviceEditor } from './devices';
import { useTargetTrack } from './target';

export interface RackProps {
  track?: DAWTrack;
  active?: boolean;
  focusDeviceId?: string | null;
  onClearFocusDevice?: () => void;
  onSelectTrack?: (trackId: string) => void;
  onOpenStage?: () => void;
}

const GUIDE_KIND_MAP: Record<DeviceKind, keyof typeof FX_STEPS> = {
  sculpt: 'sculpt',
  eq: 'eq',
  filter: 'filter',
  saturator: 'distortion',
  modulator: 'chorus',
  delay: 'delay',
  reverb: 'reverb',
  comp: 'compressor',
  spatial: 'spatial',
  limiter: 'compressor',
  pitch: 'eq',
  synth: 'eq',
  drums: 'eq',
  sampler: 'eq',
  wclap: 'eq',
  custom: 'eq',
};

function computeBufferBandProfile(buffer: AudioBuffer): {
  lufsI: number;
  width: number;
  bands: number[];
} {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const len = Math.min(ch0.length, buffer.sampleRate * 30);
  if (len < 256) {
    return { lufsI: -14, width: 1, bands: [-18, -16, -15, -15, -16, -17, -19, -22] };
  }

  let sumSq = 0;
  let midSq = 0;
  let sideSq = 0;
  const stride = Math.max(1, Math.floor(len / 48000));
  let count = 0;
  for (let i = 0; i < len; i += stride) {
    const l = ch0[i];
    const r = ch1[i];
    sumSq += (l * l + r * r) * 0.5;
    const m = (l + r) * 0.5;
    const s = (l - r) * 0.5;
    midSq += m * m;
    sideSq += s * s;
    count += 1;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  const lufsI = Math.max(-60, Math.min(-3, 20 * Math.log10(Math.max(1e-5, rms)) - 0.7));
  const width = Math.max(0.2, Math.min(1.8, Math.sqrt(sideSq / Math.max(1e-9, midSq)) * 2));

  // Estimate 8 perceptual band energies via 1-pole band-splitting filters on mono subsample
  const sr = buffer.sampleRate / stride;
  const cutoffs = [70, 170, 420, 1000, 2400, 5500, 10500];
  const alphas = cutoffs.map((fc) => 1 - Math.exp((-2 * Math.PI * Math.min(fc, sr * 0.45)) / Math.max(2000, sr)));
  const lp = new Float64Array(cutoffs.length);
  const bandSq = new Float64Array(8);

  for (let i = 0; i < len; i += stride) {
    const x = (ch0[i] + ch1[i]) * 0.5;
    let prev = 0;
    for (let b = 0; b < cutoffs.length; b++) {
      lp[b] += alphas[b] * (x - lp[b]);
      const seg = lp[b] - prev;
      bandSq[b] += seg * seg;
      prev = lp[b];
    }
    const hi = x - prev;
    bandSq[7] += hi * hi;
  }

  const bands = Array.from(bandSq, (sq) =>
    Number(Math.max(-90, Math.min(0, 10 * Math.log10(Math.max(1e-9, sq / Math.max(1, count))))).toFixed(2)),
  );
  return { lufsI: Number(lufsI.toFixed(1)), width: Number(width.toFixed(2)), bands };
}

export const Rack: React.FC<RackProps> = ({
  track,
  active = true,
  focusDeviceId = null,
  onClearFocusDevice,
  onSelectTrack,
  onOpenStage,
}) => {
  const songId = useDawStore((s) => s.songId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const removeTrackDevice = useDawStore((s) => s.removeTrackDevice);
  const reorderTrackDevices = useDawStore((s) => s.reorderTrackDevices);
  const updateMasterEq = useDawStore((s) => s.updateMasterEq);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const { track: currentTrack, channels } = useTargetTrack(track);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [showLauncher, setShowLauncher] = useState<boolean>(false);
  const [matchingRef, setMatchingRef] = useState<boolean>(false);
  const refInputRef = useRef<HTMLInputElement | null>(null);

  const devices: Device[] = currentTrack?.devices ?? [];

  useEffect(() => {
    if (focusDeviceId && devices.some((d) => d.id === focusDeviceId)) {
      setSelectedDeviceId(focusDeviceId);
      setShowLauncher(false);
      onClearFocusDevice?.();
    }
  }, [focusDeviceId, devices, onClearFocusDevice]);

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId) ?? devices[0] ?? null,
    [devices, selectedDeviceId],
  );

  const guideKindRef = useRef<keyof typeof FX_STEPS>('sculpt');
  guideKindRef.current = activeDevice ? GUIDE_KIND_MAP[activeDevice.kind] : 'sculpt';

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
        const key = guideKindRef.current;
        return {
          ...FX_STEPS[key],
          focus: key === 'filter' ? '.dsp-filter-selector .transport-btn-active' : 'input[type="range"]',
        };
      }
      if (step.id === 'X5') {
        return { target: activeDevice?.kind === 'sculpt' ? 'fx.wave-reset' : 'mixer.reset-control' };
      }
      return { focus: '[aria-selected="true"]' };
    },
  });

  if (!currentTrack) {
    return <div className="wb-rack-wrap">Select a lane to edit its effects.</div>;
  }

  const visibleTracks = channels.slice(0, 7);

  const handleAddDevice = (kind: DeviceKind) => {
    const created = addTrackDevice(currentTrack.id, kind);
    setSelectedDeviceId(created.id);
    setShowLauncher(false);
  };

  const handleMatchReferenceFile = async (file: File) => {
    if (matchingRef) return;
    setMatchingRef(true);
    try {
      const refBuffer = await decodeAudioFile(file);
      const refProfile = computeBufferBandProfile(refBuffer);
      const live = dspHost.getTelemetry();
      const srcSpectrum = Array.from(live.fftBins.slice(0, 128), (v) =>
        Number.isFinite(v) ? Math.max(-120, Math.min(24, v)) : -90,
      );
      const sourceLufs = live.lufsIntegrated > -68 ? live.lufsIntegrated : -16;

      const report = (await mixClient.match({
        songId: songId || undefined,
        source: {
          lufsI: sourceLufs,
          truePeakDbtp: live.truePeakMax > -88 ? live.truePeakMax : -1.5,
          correlation: live.phase,
          width: 1.0,
          spectrum: srcSpectrum,
        },
        reference: {
          name: file.name,
          lufsI: refProfile.lufsI,
          width: refProfile.width,
          bands: refProfile.bands,
        },
        strength: 0.75,
        maxBandDeltaDb: 6,
        preserveLoudnessMatch: true,
      })) as {
        eqBands?: Array<{ index: number; freqHz: number; deltaDb: number; q: number }>;
        limiter?: { ceilingDbtp?: number; driveDb?: number };
        stereo?: { targetWidth?: number };
        summary?: string;
      };

      pushHistory();
      const existingEq = (currentTrack.devices ?? []).find((d) => d.kind === 'eq');
      const eqDevice = existingEq ?? addTrackDevice(currentTrack.id, 'eq', 'REF MATCH');
      const eqParams: Record<string, number> = {};
      for (const band of report.eqBands ?? []) {
        const idx = band.index + 1;
        if (idx >= 1 && idx <= 8) {
          eqParams[`b${idx}Freq`] = band.freqHz;
          eqParams[`b${idx}Gain`] = band.deltaDb;
          eqParams[`b${idx}Q`] = band.q;
        }
      }
      updateTrackDevice(currentTrack.id, eqDevice.id, {
        enabled: true,
        bypassed: false,
        preset: `REF: ${file.name.slice(0, 14)}`,
        params: eqParams,
      });

      if (currentTrack.id === 'master' && (report.limiter || report.stereo)) {
        updateMasterEq({
          ...(report.limiter?.ceilingDbtp !== undefined ? { ceilDb: report.limiter.ceilingDbtp } : {}),
          ...(report.limiter?.driveDb !== undefined ? { driveDb: report.limiter.driveDb } : {}),
          ...(report.stereo?.targetWidth !== undefined
            ? { widthPct: Math.round(report.stereo.targetWidth * 100) }
            : {}),
        });
      }

      setSelectedDeviceId(eqDevice.id);
      setShowLauncher(false);
      toast.success(report.summary || `Matched tonal balance to ${file.name}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Reference match failed');
    } finally {
      setMatchingRef(false);
      if (refInputRef.current) refInputRef.current.value = '';
    }
  };

  return (
    <div className="wb-rack-wrap">
      {/* Row 1: Track Switcher + Single MATCH REF Button */}
      <div className="wb-rack-top">
        <div className="wb-track-pills" role="tablist" aria-label="FX target track">
          {visibleTracks.map((t) => {
            const isSel = t.id === currentTrack.id;
            const color = t.id === 'master' ? '#4ef5b8' : t.color || getStemColor(t.name);
            const count = (t.devices ?? []).filter((d) => d.enabled && !d.bypassed).length;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={isSel}
                className={`wb-track-pill ${isSel ? 'active' : ''}`}
                style={{ '--ch-color': color } as React.CSSProperties}
                onClick={() => {
                  setSelectedTrackId(t.id);
                  onSelectTrack?.(t.id);
                  setShowLauncher(false);
                }}
              >
                <span className="wb-track-pill-dot" />
                <span>{formatTrackBadgeCode(t)}</span>
                {count > 0 && <span className="wb-track-pill-count">{count}</span>}
              </button>
            );
          })}
        </div>

        <div className="wb-rack-top-actions">
          <input
            ref={refInputRef}
            type="file"
            accept="audio/*"
            className="wb-hidden-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleMatchReferenceFile(file);
            }}
          />
          <Tooltip title="Match EQ & loudness to a reference audio file">
            <button
              type="button"
              className="wb-btn-xs is-cyan"
              disabled={matchingRef}
              onClick={() => refInputRef.current?.click()}
            >
              <Sparkles size={10} />
              <span>{matchingRef ? 'MATCHING...' : 'MATCH REF'}</span>
            </button>
          </Tooltip>
          <button
            type="button"
            className={`wb-btn-xs ${showLauncher ? 'is-green' : ''}`}
            onClick={() => setShowLauncher((v) => !v)}
          >
            <Plus size={10} />
            <span>{showLauncher ? 'CLOSE' : 'ADD FX'}</span>
          </button>
        </div>
      </div>

      {/* Row 2: Horizontal Active Device Chain Strip */}
      <div data-guide="fx.modules" className="wb-chain-strip">
        {devices.length === 0 ? (
          <span className="wb-chain-empty-hint">
            {formatTrackBadgeCode(currentTrack)} CHAIN EMPTY · PICK ANY DEVICE BELOW
          </span>
        ) : (
          devices.map((dev, idx) => {
            const isSel = !showLauncher && activeDevice?.id === dev.id;
            const isOn = dev.enabled && !dev.bypassed;
            return (
              <div
                key={dev.id}
                className={`wb-chain-slot ${isSel ? 'active' : ''} ${!isOn ? 'is-bypassed' : ''}`}
              >
                <button
                  type="button"
                  className="wb-chain-slot-power"
                  aria-label={`${isOn ? 'Bypass' : 'Enable'} ${dev.name}`}
                  onClick={() => updateTrackDevice(currentTrack.id, dev.id, { bypassed: isOn })}
                >
                  <Power size={9} />
                </button>
                <button
                  type="button"
                  aria-selected={isSel}
                  className="wb-chain-slot-name"
                  onClick={() => {
                    setSelectedDeviceId(dev.id);
                    setShowLauncher(false);
                  }}
                >
                  <span>{dev.name}</span>
                </button>
                {idx > 0 && (
                  <button
                    type="button"
                    className="wb-chain-slot-act"
                    aria-label={`Move ${dev.name} left`}
                    onClick={() => reorderTrackDevices(currentTrack.id, idx, idx - 1)}
                  >
                    <ArrowLeft size={9} />
                  </button>
                )}
                {idx < devices.length - 1 && (
                  <button
                    type="button"
                    className="wb-chain-slot-act"
                    aria-label={`Move ${dev.name} right`}
                    onClick={() => reorderTrackDevices(currentTrack.id, idx, idx + 1)}
                  >
                    <ArrowRight size={9} />
                  </button>
                )}
                <button
                  type="button"
                  className="wb-chain-slot-act is-del"
                  aria-label={`Remove ${dev.name}`}
                  onClick={() => removeTrackDevice(currentTrack.id, dev.id)}
                >
                  <X size={9} />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Row 3: Active Full-Bleed Device Editor OR 12-Device Interactive Launcher Grid */}
      <div className="wb-rack-stage">
        {devices.length === 0 || showLauncher || !activeDevice ? (
          <div className="wb-launcher-grid">
            {DEVICE_CATALOG.map((item) => (
              <button
                key={item.kind}
                type="button"
                className={`wb-launcher-tile ${item.accent ? 'is-accent' : ''}`}
                onClick={() => handleAddDevice(item.kind)}
              >
                <div className="wb-launcher-head">
                  <span className="wb-launcher-short">{item.short}</span>
                  <Plus size={11} />
                </div>
                <span className="wb-launcher-name">{item.name}</span>
                <span className="wb-launcher-desc">{item.desc}</span>
              </button>
            ))}
          </div>
        ) : (
          <DeviceEditor
            track={currentTrack}
            device={activeDevice}
            onUpdateParams={(patch) => updateTrackDevice(currentTrack.id, activeDevice.id, { params: patch })}
            onUpdateDevice={(partial) => updateTrackDevice(currentTrack.id, activeDevice.id, partial)}
            onOpenStage={onOpenStage}
          />
        )}
      </div>
    </div>
  );
};
