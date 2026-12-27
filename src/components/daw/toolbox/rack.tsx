import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Plus, Power, Radio, Sparkles, Waves, X } from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import {
  addScopedDevice,
  scopeInstalledWclapPlugin,
  updateScopedDeviceParams,
} from '@/lib/daw/store/scope';
import { getActiveSectionSelection, readScopedDevice } from '@/lib/daw/window';
import { dawEngine } from '@/lib/daw/engine';
import { runReferenceMatchOffThread } from '@/lib/daw/engine/render';
import { dspHost } from '@/lib/daw/host';
import { midiHost } from '@/lib/daw/midi';
import { buildStockDeviceParamMaps, type MatchResult } from '@/lib/daw/match';
import { wclapHost, type PluginManifest } from '@/lib/daw/wclap';
import { decodeAudioFile } from '@/lib/audio/peaks';
import type { DAWTrack, Device, DeviceKind } from '@/lib/daw/types';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { useGuideOwner } from '@/components/guide/owners';
import { FX_STEPS } from '@/components/guide/steps';
import { useMedia } from '@/hooks/use-viewport';
import { Tooltip } from '@/components/ui/tooltip';
import { Browser } from './browser';
import { ensureMasterChainDevices } from './chain';
import { DEVICE_CATALOG, DeviceEditor, PLUGIN_USER_SUMMARIES, PluginShelfBrowser } from './devices';
export { PLUGIN_USER_SUMMARIES };
import { ModulateBar } from './modulate';
import { useTargetTrack } from './target';

export interface RackProps {
  track?: DAWTrack;
  active?: boolean;
  mobile?: boolean;
  focusDeviceId?: string | null;
  onClearFocusDevice?: () => void;
  onSelectTrack?: (trackId: string) => void;
  onOpenStage?: () => void;
}

export const DEVICE_KIND_TO_FX: Record<DeviceKind, keyof typeof FX_STEPS> = {
  sculpt: 'sculpt',
  eq: 'eq',
  filter: 'filter',
  saturator: 'distortion',
  exciter: 'eq',
  modulator: 'chorus',
  delay: 'delay',
  reverb: 'reverb',
  comp: 'compressor',
  limiter: 'compressor',
  clipper: 'distortion',
  pitch: 'eq',
  drums: 'eq',
  sampler: 'eq',
  wclap: 'eq',
};

const GUIDE_KIND_MAP = DEVICE_KIND_TO_FX;

function resampleChannelLinear(
  input: Float32Array,
  fromSr: number,
  toSr: number,
): Float32Array {
  if (fromSr === toSr || input.length === 0) return input;
  const outLen = Math.max(1, Math.round((input.length * toSr) / fromSr));
  const out = new Float32Array(outLen);
  const ratio = fromSr / toSr;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(pos));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0] + (input[i1] - input[i0]) * frac;
  }
  return out;
}

const POLYPHASE_OS_LATENCY_SAMPLES = 28;
const EQ_LINEAR_PHASE_DEFAULT_LATENCY = 115;
const EQ_LP_PARTITION_BLOCK = 512;
const EQ_MAX_FIR_TAPS = 513;
const EQ_MAX_LP_TAPS = 16383;

const STALE_DEVICE_PARAM_ALIASES: Partial<Record<DeviceKind, readonly string[]>> = {
  comp: ['thresholdDb', 'kneeDb'],
  saturator: ['mix'],
};

function stripStaleDeviceAliases(
  kind: DeviceKind,
  params: Record<string, number | string | boolean>,
): Record<string, number | string | boolean> {
  const stale = STALE_DEVICE_PARAM_ALIASES[kind];
  if (!stale || stale.length === 0) return params;
  let dirty = false;
  for (const key of stale) {
    if (key in params) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return params;
  const cleaned: Record<string, number | string | boolean> = { ...params };
  if (kind === 'comp') {
    if (cleaned.threshold === undefined && cleaned.thresholdDb !== undefined) {
      cleaned.threshold = cleaned.thresholdDb;
    }
    if (cleaned.knee === undefined && cleaned.kneeDb !== undefined) {
      cleaned.knee = cleaned.kneeDb;
    }
  } else if (kind === 'saturator') {
    if (cleaned.wet === undefined && cleaned.mix !== undefined) {
      cleaned.wet = cleaned.mix;
    }
  }
  for (const key of stale) {
    delete cleaned[key];
  }
  return cleaned;
}

function updateDeviceParamsCanonical(
  trackId: string,
  deviceId: string,
  kind: DeviceKind,
  patch: Record<string, number | string | boolean>,
  updateTrackDevice: (
    trackId: string,
    deviceId: string,
    partial: Partial<Device> & { params?: Record<string, number | string | boolean> },
  ) => void,
  extraPartial?: Partial<Device>,
): void {
  const cleanedPatch = stripStaleDeviceAliases(kind, patch);
  const st = useDawStore.getState();
  if (getActiveSectionSelection(st.selection, st.duration)) {
    updateScopedDeviceParams(trackId, deviceId, cleanedPatch, extraPartial);
    return;
  }
  const stale = STALE_DEVICE_PARAM_ALIASES[kind];
  const track = st.tracks.find((t) => t.id === trackId);
  const existing = track?.devices?.find((d) => d.id === deviceId);
  const hasStoredStale = Boolean(
    existing && stale && stale.some((key) => key in (existing.params ?? {})),
  );
  if (hasStoredStale && track && existing) {
    const nextParams = stripStaleDeviceAliases(kind, {
      ...(existing.params ?? {}),
      ...cleanedPatch,
    });
    const nextDevices = (track.devices ?? []).map((d) =>
      d.id === deviceId
        ? { ...d, ...extraPartial, params: nextParams }
        : d,
    );
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, devices: nextDevices } : t)),
    }));
    dawEngine.updateTrackDevices(trackId, nextDevices);
    return;
  }
  updateTrackDevice(trackId, deviceId, {
    ...extraPartial,
    params: cleanedPatch,
  });
}

function isOversamplingActive(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'number') return raw >= 2;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  return s === '2x' || s === '4x' || s === '8x' || s === 'on' || s === 'true';
}

export function resolveSlotLatencySamples(
  dev: Device,
  sampleRate = 48000,
  trackId?: string,
): number {
  const sr = sampleRate > 8000 ? sampleRate : 48000;
  if (trackId) {
    const liveSamples = dspHost.getSlotLatencySamples(trackId, dev.id);
    if (typeof liveSamples === 'number' && Number.isFinite(liveSamples) && liveSamples >= 0) {
      return liveSamples;
    }
  }
  if (dev.kind === 'wclap') {
    const inst = wclapHost.getInstance(dev.id);
    return inst?.latencySamples ?? 0;
  }
  if (dev.kind === 'pitch') return 2048;
  if (dev.kind === 'eq') {
    const phaseRaw = dev.params?.phaseMode ?? dev.params?.linearPhase;
    const isLinear =
      phaseRaw === true ||
      phaseRaw === 1 ||
      (typeof phaseRaw === 'string' && phaseRaw.trim().toLowerCase() === 'linear');
    if (!isLinear) return 0;
    const rawTaps = Number(dev.params?.firTaps ?? 0);
    if (Number.isFinite(rawTaps) && rawTaps >= 65) {
      const clampedTaps = Math.min(EQ_MAX_LP_TAPS, Math.max(65, Math.round(rawTaps) | 1));
      const half = Math.floor((clampedTaps - 1) / 2);
      return clampedTaps > EQ_MAX_FIR_TAPS ? half + EQ_LP_PARTITION_BLOCK : half;
    }
    return EQ_LINEAR_PHASE_DEFAULT_LATENCY;
  }
  if (dev.kind === 'clipper') {
    const wetRaw = dev.params?.wet ?? dev.params?.mix;
    const wet = wetRaw === undefined ? 1 : Number(wetRaw);
    const delta = Boolean(dev.params?.delta ?? dev.params?.deltaListen);
    if (Number.isFinite(wet) && wet <= 1e-6 && !delta) return 0;
    const osRaw = dev.params?.osMode ?? dev.params?.oversample ?? dev.params?.os;
    if (osRaw === false || osRaw === 1) return 1;
    if (typeof osRaw === 'string') {
      const norm = osRaw.trim().toLowerCase();
      if (norm === '1x' || norm === 'off' || norm === 'none' || norm === 'false') return 1;
    }
    return POLYPHASE_OS_LATENCY_SAMPLES;
  }
  if (dev.kind === 'limiter') {
    const rawLa = Number(dev.params?.lookaheadMs ?? dev.params?.lookahead ?? 2.0);
    const laMs = Number.isFinite(rawLa) ? Math.max(0.2, Math.min(10.0, rawLa)) : 2.0;
    const laSamples = Math.max(1, Math.round(laMs * 0.001 * sr));
    const clipActive =
      Boolean(dev.params?.clipEnable) || Number(dev.params?.clipKnee ?? 0) > 1e-4;
    return laSamples + (clipActive ? POLYPHASE_OS_LATENCY_SAMPLES : 0);
  }
  if (dev.kind === 'saturator') {
    const osRaw = dev.params?.oversample ?? dev.params?.os;
    const osActive = osRaw === undefined ? true : isOversamplingActive(osRaw);
    const osSamples = osActive ? POLYPHASE_OS_LATENCY_SAMPLES : 0;
    const mode = String(dev.params?.mode ?? '').toLowerCase();
    const flutter = Number(dev.params?.flutter ?? 0);
    const flutterSamples =
      mode === 'tape' && Number.isFinite(flutter) && flutter > 1e-4
        ? Math.round(2.5 * Math.min(1, flutter) * (sr / 48000))
        : 0;
    return osSamples + flutterSamples;
  }
  if (dev.kind === 'filter' || dev.kind === 'sculpt') {
    const drive = Number(dev.params?.drive ?? 0);
    const osRaw = dev.params?.oversample ?? dev.params?.os;
    const osActive = osRaw === undefined ? true : isOversamplingActive(osRaw);
    return Number.isFinite(drive) && drive > 1e-4 && osActive ? POLYPHASE_OS_LATENCY_SAMPLES : 0;
  }
  if (dev.kind === 'comp') {
    const la = Number(dev.params?.lookaheadMs ?? dev.params?.lookahead ?? 0);
    return Number.isFinite(la) && la > 0 ? Math.round(Math.min(20, la) * 0.001 * sr) : 0;
  }
  return 0;
}

export function estimateSlotLatencyMs(
  dev: Device,
  sampleRate = 48000,
  trackId?: string,
): number {
  const sr = sampleRate > 8000 ? sampleRate : 48000;
  return (resolveSlotLatencySamples(dev, sr, trackId) / sr) * 1000;
}

export const Rack: React.FC<RackProps> = ({
  track,
  active = true,
  mobile = false,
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
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const pushHistory = useDawStore((s) => s.pushHistory);
  const midiMappings = useDawStore((s) => s.midiMappings);
  const midiLearnTarget = useDawStore((s) => s.midiLearnTarget);
  const setMidiLearnTarget = useDawStore((s) => s.setMidiLearnTarget);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);

  const { track: currentTrack, channels } = useTargetTrack(track);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [showLauncher, setShowLauncher] = useState<boolean>(false);
  const [launcherTab, setLauncherTab] = useState<'devices' | 'plugins' | 'presets' | 'samples'>('devices');
  const [midiLearnMode, setMidiLearnMode] = useState<boolean>(false);
  const [matchingRef, setMatchingRef] = useState<boolean>(false);
  const [lastMatchSummary, setLastMatchSummary] = useState<{
    name: string;
    beforeLufs: number;
    afterLufs: number;
    abCompDb: number;
    iterations: number;
  } | null>(null);
  const [trackPage, setTrackPage] = useState<number>(0);
  const [chainPage, setChainPage] = useState<number>(0);
  const [launcherPage, setLauncherPage] = useState<number>(0);
  const [modOpen, setModOpen] = useState<boolean>(false);
  const [modRouteCount, setModRouteCount] = useState<number>(0);
  const [abMatchByTrack, setAbMatchByTrack] = useState<Record<string, boolean>>({});
  const [installingPluginId, setInstallingPluginId] = useState<string | null>(null);
  const [, setLatencyTick] = useState<number>(0);
  const refInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof dspHost.subscribeSlotLatency !== 'function') return;
    return dspHost.subscribeSlotLatency(() => {
      setLatencyTick((t) => (t + 1) & 0x7fffffff);
    });
  }, []);

  // Sync store MIDI mappings into midiHost & drive mapped FX params live
  useEffect(() => {
    midiHost.setMappings(midiMappings);
  }, [midiMappings]);

  useEffect(() => {
    return midiHost.onMappedParam((mapping, value) => {
      const targetDev = useDawStore
        .getState()
        .tracks.find((t) => t.id === mapping.trackId)
        ?.devices?.find((d) => d.id === mapping.deviceId);
      if (targetDev) {
        updateDeviceParamsCanonical(
          mapping.trackId,
          mapping.deviceId,
          targetDev.kind,
          { [mapping.paramKey]: value },
          updateTrackDevice,
        );
      } else {
        updateTrackDevice(mapping.trackId, mapping.deviceId, {
          params: { [mapping.paramKey]: value },
        });
      }
    });
  }, [updateTrackDevice]);

  const isCompactDesktop = useMedia('(max-width: 1120px)');
  const tracksPerPage = mobile ? 2 : isCompactDesktop ? 4 : 6;
  const trackPageCount = Math.max(1, Math.ceil(channels.length / tracksPerPage));
  const safeTrackPage = Math.max(0, Math.min(trackPage, trackPageCount - 1));

  useEffect(() => {
    if (!currentTrack) return;
    const idx = channels.findIndex((c) => c.id === currentTrack.id);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / tracksPerPage);
      setTrackPage((prev) => (prev !== targetPage ? targetPage : prev));
    }
  }, [currentTrack?.id, channels, tracksPerPage]);

  const devices: Device[] = currentTrack?.devices ?? [];
  const slotsPerPage = mobile ? 1 : 4;
  const chainPageCount = Math.max(1, Math.ceil(devices.length / slotsPerPage));
  const safeChainPage = Math.max(0, Math.min(chainPage, chainPageCount - 1));

  useEffect(() => {
    if (focusDeviceId && devices.some((d) => d.id === focusDeviceId)) {
      setSelectedDeviceId(focusDeviceId);
      setShowLauncher(false);
      const idx = devices.findIndex((d) => d.id === focusDeviceId);
      if (idx >= 0) setChainPage(Math.floor(idx / slotsPerPage));
      onClearFocusDevice?.();
    }
  }, [focusDeviceId, devices, slotsPerPage, onClearFocusDevice]);

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId) ?? devices[0] ?? null,
    [devices, selectedDeviceId],
  );
  const scopedActiveDevice = useMemo(
    () =>
      activeDevice && currentTrack
        ? readScopedDevice(currentTrack.id, activeDevice, automationLanes, selection, duration)
        : activeDevice,
    [activeDevice, currentTrack, automationLanes, selection, duration],
  );

  const isLauncherOpen = devices.length === 0 || showLauncher || !activeDevice;
  const stockCatalog = useMemo(
    () => DEVICE_CATALOG.filter((item) => item.kind !== 'wclap'),
    [],
  );
  // Desktop fits all 11 core stock FX tiles cleanly on Page 1 (4x3 launcher grid).
  // Mobile paginates 6/page (3x2 grid) so zero tiles overlap or clip on 390x664 / 390x844.
  const launcherStockPerPage = mobile ? 6 : 12;
  const launcherPageCount = Math.max(1, Math.ceil(stockCatalog.length / launcherStockPerPage));
  const safeLauncherPage = Math.max(0, Math.min(launcherPage, launcherPageCount - 1));
  const visibleLauncherItems = useMemo(
    () =>
      stockCatalog.slice(
        safeLauncherPage * launcherStockPerPage,
        (safeLauncherPage + 1) * launcherStockPerPage,
      ),
    [stockCatalog, safeLauncherPage, launcherStockPerPage],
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

  const visibleTracks = channels.slice(
    safeTrackPage * tracksPerPage,
    (safeTrackPage + 1) * tracksPerPage,
  );

  const isAbMatchOn = Boolean(abMatchByTrack[currentTrack.id]);

  const handleToggleTrackAbMatch = () => {
    const next = !isAbMatchOn;
    setAbMatchByTrack((prev) => ({ ...prev, [currentTrack.id]: next }));
    dawEngine.setTrackAbMatch(currentTrack.id, next);
  };

  const handleAddDevice = (kind: DeviceKind) => {
    const created = addScopedDevice(currentTrack.id, kind);
    setSelectedDeviceId(created.id);
    setShowLauncher(false);
  };

  const handleInstallPlugin = async (manifest: PluginManifest) => {
    if (installingPluginId) return;
    setInstallingPluginId(manifest.id);
    try {
      await dawEngine.init().catch((err) => console.warn('[Rack] plugin install engine init failed:', err));
      const created = addTrackDevice(currentTrack.id, 'wclap');
      const inst = await wclapHost.instantiate(manifest, currentTrack.id, created.id);
      const nextParams: Record<string, number> = {};
      for (const p of inst.manifest.params) {
        if (p.readonly) continue;
        const key = p.key ?? String(p.id);
        nextParams[key] = inst.params.get(key) ?? p.defaultValue ?? p.default ?? p.min;
      }
      updateTrackDevice(currentTrack.id, created.id, {
        pluginId: inst.manifest.id,
        name: inst.manifest.name,
        enabled: true,
        bypassed: false,
        params: nextParams,
      });
      scopeInstalledWclapPlugin(currentTrack.id, created.id, nextParams, inst.manifest);
      setSelectedDeviceId(created.id);
      setShowLauncher(false);
      toast.success(`Loaded ${inst.manifest.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Failed to load plugin'));
    } finally {
      setInstallingPluginId(null);
    }
  };

  const handleToggleMidiLearnMode = () => {
    if (midiLearnMode || midiLearnTarget) {
      midiHost.cancelLearn();
      setMidiLearnTarget(null);
      setMidiLearnMode(false);
    } else {
      void midiHost.init().catch((err) => console.warn('[Rack] MIDI Learn init failed:', err));
      setMidiLearnMode(true);
    }
  };

  const applyMatchResultToTrack = (result: MatchResult, refName: string) => {
    const maps = buildStockDeviceParamMaps(result);
    const presetTag = `REF: ${refName.slice(0, 14)}`;

    pushHistory();

    const upsertStockDevice = (
      kind: 'eq' | 'comp' | 'saturator' | 'limiter',
      params: Record<string, number | string | boolean>,
    ): Device => {
      const latestTrack =
        useDawStore.getState().tracks.find((t) => t.id === currentTrack.id) ?? currentTrack;
      const existing = (latestTrack.devices ?? []).find((d) => d.kind === kind);
      const target = existing ?? addTrackDevice(currentTrack.id, kind, presetTag);
      updateDeviceParamsCanonical(
        currentTrack.id,
        target.id,
        kind,
        params,
        updateTrackDevice,
        {
          enabled: true,
          bypassed: false,
          preset: presetTag,
        },
      );
      return target;
    };

    if (currentTrack.id === 'master') {
      // Single-source Master chain via master.devices (EQ + Comp + Saturator + terminal Limiter) + master.bus.width
      const ensured = ensureMasterChainDevices(useDawStore.getState().tracks);
      if (ensured.changed) {
        useDawStore.setState((s) => ({
          tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
        }));
        dawEngine.updateTrackDevices('master', ensured.devices);
      }
      upsertStockDevice('eq', maps.eq);
      const compDev = upsertStockDevice('comp', {
        ...maps.comp,
        threshold: result.comp.thresholdDb,
        knee: result.comp.kneeDb,
      });
      upsertStockDevice('saturator', maps.saturator);
      upsertStockDevice('limiter', maps.limiter);
      updateTrackBus('master', { width: result.stereoWidth });
      setSelectedDeviceId(compDev.id);
    } else {
      const eqDev = upsertStockDevice('eq', maps.eq);
      upsertStockDevice('comp', {
        ...maps.comp,
        threshold: result.comp.thresholdDb,
        knee: result.comp.kneeDb,
      });
      upsertStockDevice('saturator', maps.saturator);
      upsertStockDevice('limiter', maps.limiter);
      setSelectedDeviceId(eqDev.id);
    }

    setShowLauncher(false);
    setLastMatchSummary({
      name: refName,
      beforeLufs: result.beforeMetrics.lufsI,
      afterLufs: result.afterMetrics.lufsI,
      abCompDb: result.abCompensationDb,
      iterations: result.iterations,
    });
    toast.success(
      `Matched ${refName}: ${result.beforeMetrics.lufsI.toFixed(1)} → ${result.afterMetrics.lufsI.toFixed(1)} LUFS (${result.iterations} passes)`,
    );
  };

  const handleMatchReferenceFile = async (file: File) => {
    if (matchingRef) return;
    setMatchingRef(true);
    try {
      const refBuffer = await decodeAudioFile(file);
      const srcClip = currentTrack.clips[0] ?? channels.find((c) => c.clips.length > 0)?.clips[0];
      const srcTrackId = currentTrack.clips[0]
        ? currentTrack.id
        : channels.find((c) => c.clips.length > 0)?.id;
      const srcBuf =
        srcClip && srcTrackId ? dawEngine.getClipAudioBuffer(srcTrackId, srcClip.id) : undefined;
      if (!srcBuf) {
        toast.info('Load or render audio on this track before matching a reference');
        return;
      }

      const sr = srcBuf.sampleRate || 48000;
      const userLeft = srcBuf.getChannelData(0);
      const userRight = srcBuf.numberOfChannels > 1 ? srcBuf.getChannelData(1) : userLeft;
      const refRawL = refBuffer.getChannelData(0);
      const refRawR = refBuffer.numberOfChannels > 1 ? refBuffer.getChannelData(1) : refRawL;
      const refLeft = resampleChannelLinear(refRawL, refBuffer.sampleRate || sr, sr);
      const refRight = resampleChannelLinear(refRawR, refBuffer.sampleRate || sr, sr);

      const result = await runReferenceMatchOffThread({
        userLeft,
        userRight,
        refLeft,
        refRight,
        sampleRate: sr,
        options: {
          strength: 0.85,
          maxEvaluations: 32,
          analysisWindowSec: 3.0,
        },
      });

      applyMatchResultToTrack(result, file.name);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Reference match failed'));
    } finally {
      setMatchingRef(false);
      if (refInputRef.current) refInputRef.current.value = '';
    }
  };

  return (
    <div className="wb-rack-wrap">
      {/* Row 1: Track Switcher + MIDI Learn + MATCH REF + ADD FX */}
      <div className="wb-rack-top">
        <div className="wb-track-pills" role="tablist" aria-label="FX target track">
          {visibleTracks.map((t) => {
            const isSel = t.id === currentTrack.id;
            const color = t.id === 'master' ? 'var(--mint)' : t.color || getStemColor(t.name);
            const count = (t.devices ?? []).filter((d) => d.enabled && !d.bypassed).length;
            return (
              <Tooltip
                key={t.id}
                title={`Edit ${t.name} FX`}
                description={count > 0 ? `${count} active effect${count === 1 ? '' : 's'} on this track` : 'No active effects on this track'}
              >
                <button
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
              </Tooltip>
            );
          })}
          {trackPageCount > 1 && (
            <div className="wb-pager-inline">
              <Tooltip title="Previous Tracks">
                <button
                  type="button"
                  className="wb-btn-xs"
                  disabled={safeTrackPage <= 0}
                  onClick={() => setTrackPage((p) => Math.max(0, p - 1))}
                  aria-label="Previous tracks page"
                >
                  <ChevronLeft size={10} />
                </button>
              </Tooltip>
              <span className="wb-pager-txt">{safeTrackPage + 1}/{trackPageCount}</span>
              <Tooltip title="Next Tracks">
                <button
                  type="button"
                  className="wb-btn-xs"
                  disabled={safeTrackPage >= trackPageCount - 1}
                  onClick={() => setTrackPage((p) => Math.min(trackPageCount - 1, p + 1))}
                  aria-label="Next tracks page"
                >
                  <ChevronRight size={10} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        <div className="wb-rack-top-actions">
          <Tooltip
            title={midiLearnMode ? 'Exit MIDI Learn' : 'MIDI Learn'}
            description="Map hardware MIDI knobs and faders directly to any effect parameter"
          >
            <button
              type="button"
              className={`wb-btn-xs ${midiLearnMode || midiLearnTarget ? 'is-amber' : ''}`}
              aria-pressed={midiLearnMode || Boolean(midiLearnTarget)}
              onClick={handleToggleMidiLearnMode}
            >
              <Radio size={10} />
              <span>MIDI</span>
            </button>
          </Tooltip>

          {!mobile && (
            <Tooltip
              title={modOpen ? 'Hide Modulators' : 'Global Modulators'}
              description="Open Macros, LFO, Envelope, and Sample & Hold modulation routing"
            >
              <button
                type="button"
                className={`wb-btn-xs ${modOpen || modRouteCount > 0 ? 'is-green' : ''}`}
                aria-expanded={modOpen}
                onClick={() => setModOpen((v) => !v)}
              >
                <Waves size={10} aria-hidden="true" />
                <span>MOD {modRouteCount}</span>
              </button>
            </Tooltip>
          )}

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
          {lastMatchSummary && !mobile && (
            <Tooltip
              title={`Reference Match: ${lastMatchSummary.name}`}
              description={`Loudness-matched A/B compensation ${lastMatchSummary.abCompDb >= 0 ? '+' : ''}${lastMatchSummary.abCompDb.toFixed(1)} dB (${lastMatchSummary.iterations} local passes)`}
            >
              <span className="wb-muted-tag wb-ref-lufs-badge">
                {lastMatchSummary.beforeLufs.toFixed(1)}→{lastMatchSummary.afterLufs.toFixed(1)} LUFS
              </span>
            </Tooltip>
          )}
          <Tooltip
            title={isAbMatchOn ? 'Loudness-Matched A/B On' : 'Loudness-Matched A/B'}
            description="Audition delay-aligned dry vs wet chain at equal loudness"
          >
            <button
              type="button"
              className={`wb-btn-xs ${isAbMatchOn ? 'is-amber' : ''}`}
              aria-pressed={isAbMatchOn}
              onClick={handleToggleTrackAbMatch}
            >
              <span>{mobile ? 'A/B' : 'MATCH A/B'}</span>
            </button>
          </Tooltip>
          <Tooltip title="Match tonal curve, dynamics & loudness locally to any reference audio file">
            <button
              type="button"
              className="wb-btn-xs is-cyan"
              disabled={matchingRef}
              onClick={() => refInputRef.current?.click()}
            >
              <Sparkles size={10} />
              <span>{matchingRef ? 'MATCHING...' : mobile ? 'REF' : 'MATCH REF'}</span>
            </button>
          </Tooltip>
          <Tooltip
            title={showLauncher ? 'Close FX Browser' : 'Add Effect'}
            description={showLauncher ? 'Return to active device controls' : 'Browse built-in effects and the studio plugin shelf'}
          >
            <button
              type="button"
              className={`wb-btn-xs ${showLauncher ? 'is-green' : ''}`}
              onClick={() => setShowLauncher((v) => !v)}
            >
              {showLauncher ? <X size={10} /> : <Plus size={10} />}
              <span>{showLauncher ? 'CLOSE' : mobile ? 'FX' : 'ADD FX'}</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Row 2: Paginated Horizontal Active Device Chain Strip with Latency Readout */}
      {!(mobile && (devices.length === 0 || showLauncher || !activeDevice)) && (
      <div data-guide="fx.modules" className="wb-chain-strip">
        {devices.length === 0 ? (
          <span className="wb-chain-empty-hint">
            {formatTrackBadgeCode(currentTrack)} CHAIN EMPTY · PICK ANY DEVICE BELOW
          </span>
        ) : (
          <>
            {chainPageCount > 1 && (
              <div className="wb-chain-pager">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safeChainPage <= 0}
                  aria-label="Previous FX slots"
                  onClick={() => setChainPage((p) => Math.max(0, p - 1))}
                >
                  ◂
                </button>
                <span className="wb-pager-txt">
                  {safeChainPage + 1}/{chainPageCount}
                </span>
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safeChainPage >= chainPageCount - 1}
                  aria-label="Next FX slots"
                  onClick={() => setChainPage((p) => Math.min(chainPageCount - 1, p + 1))}
                >
                  ▸
                </button>
              </div>
            )}
            {devices
              .slice(safeChainPage * slotsPerPage, (safeChainPage + 1) * slotsPerPage)
              .map((dev, localIdx) => {
                const idx = safeChainPage * slotsPerPage + localIdx;
                const isSel = !showLauncher && activeDevice?.id === dev.id;
                const isOn = dev.enabled && !dev.bypassed;
                const latencyMs = estimateSlotLatencyMs(
                  dev,
                  dspHost.sampleRate || dspHost.getTelemetry().sampleRate || 48000,
                  currentTrack.id,
                );
                return (
                  <div
                    key={dev.id}
                    className={`wb-chain-slot ${isSel ? 'active' : ''} ${!isOn ? 'is-bypassed' : ''}`}
                  >
                    <Tooltip title={isOn ? `Bypass ${dev.name}` : `Enable ${dev.name}`}>
                      <button
                        type="button"
                        className="wb-chain-slot-power"
                        aria-label={`${isOn ? 'Bypass' : 'Enable'} ${dev.name}`}
                        onClick={() =>
                          updateTrackDevice(currentTrack.id, dev.id, {
                            enabled: true,
                            bypassed: isOn,
                          })
                        }
                      >
                        <Power size={9} />
                      </button>
                    </Tooltip>
                    <Tooltip title={`Edit ${dev.name}`} description="Inspect and adjust effect parameters">
                      <button
                        type="button"
                        aria-selected={isSel}
                        className="wb-chain-slot-name"
                        onClick={() => {
                          setSelectedDeviceId(dev.id);
                          setShowLauncher(false);
                        }}
                      >
                        <span>
                          {idx + 1} {dev.name}
                        </span>
                        <span className="wb-chain-latency">{latencyMs.toFixed(1)}ms</span>
                      </button>
                    </Tooltip>
                    {idx > 0 && (
                      <Tooltip title={`Move ${dev.name} Earlier`} description="Process earlier in the track chain">
                        <button
                          type="button"
                          className="wb-chain-slot-act"
                          aria-label={`Move ${dev.name} left`}
                          onClick={() => reorderTrackDevices(currentTrack.id, idx, idx - 1)}
                        >
                          <ArrowLeft size={9} />
                        </button>
                      </Tooltip>
                    )}
                    {idx < devices.length - 1 && (
                      <Tooltip title={`Move ${dev.name} Later`} description="Process later in the track chain">
                        <button
                          type="button"
                          className="wb-chain-slot-act"
                          aria-label={`Move ${dev.name} right`}
                          onClick={() => reorderTrackDevices(currentTrack.id, idx, idx + 1)}
                        >
                          <ArrowRight size={9} />
                        </button>
                      </Tooltip>
                    )}
                    <Tooltip title={`Remove ${dev.name}`} description="Delete effect from this track chain">
                      <button
                        type="button"
                        className="wb-chain-slot-act is-del"
                        aria-label={`Remove ${dev.name}`}
                        onClick={() => removeTrackDevice(currentTrack.id, dev.id)}
                      >
                        <X size={9} />
                      </button>
                    </Tooltip>
                  </div>
                );
              })}
          </>
        )}
      </div>
      )}

      {/* Slim collapsible Global Modulators bar (inline chip on Desktop top bar when collapsed) */}
      {!mobile && (
        <ModulateBar
          track={currentTrack}
          compact={mobile}
          expanded={modOpen}
          onToggleExpanded={() => setModOpen((v) => !v)}
          onRouteCountChange={setModRouteCount}
          hideCollapsedStrip
        />
      )}

      {/* Row 3: Active Full-Bleed Device Editor OR Browser (DEVICES | PLUGINS | PRESETS | SAMPLES) */}
      <div className="wb-rack-stage">
        {isLauncherOpen ? (
          <>
            <div className="wb-browser-bar">
              <div className="wb-browser-tabs-left" role="tablist" aria-label="FX browser mode">
                {(['devices', 'plugins', 'presets', 'samples'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={launcherTab === tab}
                    className={`wb-browser-tab ${launcherTab === tab ? 'active' : ''}`}
                    onClick={() => setLauncherTab(tab)}
                  >
                    {tab.toUpperCase()}
                  </button>
                ))}
              </div>
              {launcherTab === 'devices' && launcherPageCount > 1 && (
                <div className="wb-browser-pager wb-pager-inline">
                  <Tooltip title="Previous Effects Page">
                    <button
                      type="button"
                      className="wb-btn-xs"
                      disabled={safeLauncherPage <= 0}
                      aria-label="Previous effects page"
                      onClick={() => setLauncherPage((p) => Math.max(0, p - 1))}
                    >
                      <ChevronLeft size={10} />
                    </button>
                  </Tooltip>
                  <span className="wb-pager-txt">
                    {safeLauncherPage + 1}/{launcherPageCount}
                  </span>
                  <Tooltip title="Next Effects Page">
                    <button
                      type="button"
                      className="wb-btn-xs"
                      disabled={safeLauncherPage >= launcherPageCount - 1}
                      aria-label="Next effects page"
                      onClick={() => setLauncherPage((p) => Math.min(launcherPageCount - 1, p + 1))}
                    >
                      <ChevronRight size={10} />
                    </button>
                  </Tooltip>
                </div>
              )}
            </div>

            {launcherTab === 'plugins' ? (
              <PluginShelfBrowser
                compact={mobile}
                loadingPluginId={installingPluginId}
                onSelectPlugin={(manifest) => void handleInstallPlugin(manifest)}
              />
            ) : launcherTab === 'presets' || launcherTab === 'samples' ? (
              <Browser
                mode={launcherTab}
                track={currentTrack}
                compact={mobile}
                onApplied={() => setShowLauncher(false)}
              />
            ) : (
              <div
                className={`wb-launcher-grid ${
                  mobile ? 'is-mobile-6' : visibleLauncherItems.length <= 4 ? 'is-single-row' : ''
                }`}
              >
                {visibleLauncherItems.map((item) => {
                  const displayName =
                    mobile && item.kind === 'sculpt' ? 'Sculpt' : item.name;
                  return (
                    <Tooltip key={item.kind} title={`Add ${item.name}`} description={item.desc}>
                      <button
                        type="button"
                        className={`wb-launcher-tile ${item.accent ? 'is-accent' : ''}`}
                        onClick={() => handleAddDevice(item.kind)}
                      >
                        <div className="wb-launcher-head">
                          <span className="wb-launcher-short">{item.short}</span>
                          <Plus size={11} />
                        </div>
                        <span className="wb-launcher-name">{displayName}</span>
                        {!mobile && <span className="wb-launcher-desc">{item.desc}</span>}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <DeviceEditor
            track={currentTrack}
            device={scopedActiveDevice ?? activeDevice}
            midiLearnMode={midiLearnMode}
            onUpdateParams={(patch) =>
              updateDeviceParamsCanonical(
                currentTrack.id,
                activeDevice.id,
                activeDevice.kind,
                patch,
                updateTrackDevice,
              )
            }
            onUpdateDevice={(partial) =>
              partial.params
                ? updateDeviceParamsCanonical(
                    currentTrack.id,
                    activeDevice.id,
                    activeDevice.kind,
                    partial.params,
                    updateTrackDevice,
                    partial,
                  )
                : updateTrackDevice(currentTrack.id, activeDevice.id, partial)
            }
            onOpenStage={onOpenStage}
          />
        )}
      </div>
    </div>
  );
};
