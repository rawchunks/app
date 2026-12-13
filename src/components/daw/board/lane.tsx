import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  MoreHorizontal,
  Play,
  RotateCcw,
  Snowflake,
  Square,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { colorAlpha, resolveLaneToken, tokenColor } from '@/components/daw/theme';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import type { Viewport } from '@/components/wave/geometry';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost, volumeToAutomationNorm } from '@/lib/daw/host';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { useDawStore } from '@/lib/daw/store';
import { isLayerTake, layerTrackName } from '@/lib/daw/takes';
import {
  VOLUME_BOUNDS,
  isIdentityWaveSculpt,
  type AutomationLane,
  type DAWClip,
  type DAWTrack,
  type Device,
  type Freeze,
  type PianoRollNote,
  type SequencerVoice,
  type SpectralMode,
  type TrackMonitorMode,
  type WaveSculptState,
} from '@/lib/daw/types';
import { opfsStore } from '@/lib/daw/worker/pool';
import { StageWave, type SpectralDraft, type StageTool } from '../clip/clip';
import { createAudioBufferFromChannels } from '../clip/stage';
import { Notes } from '../notes';
import { SynthVersionPills } from '../toolbox/shared';
import { TrackMeter } from './chrome';
import {
  AutomationControls,
  TakeCompStrip,
  linearToLogSlider,
  logSliderToLinear,
  readTrackParamNorm,
  useTrackAutoPassMode,
  type AutomationTargetOption,
  type ClipDragState,
} from './overlays';

interface TrackSnapshot {
  clips: DAWClip[];
  devices: Device[];
  sculpt?: WaveSculptState;
  pianoRollNotes?: PianoRollNote[];
  sequencerVoices?: SequencerVoice[];
  strudelCode?: string;
}

const trackVersionStore = new Map<
  string,
  { active: 'Main' | 'Alt'; main: TrackSnapshot; alt?: TrackSnapshot }
>();

function snapshotTrackState(track: DAWTrack): TrackSnapshot {
  return {
    clips: track.clips.map((c) => ({ ...c })),
    devices: (track.devices ?? []).map((d) => ({ ...d, params: { ...d.params } })),
    ...(track.sculpt ? { sculpt: structuredClone(track.sculpt) } : {}),
    ...(track.pianoRollNotes ? { pianoRollNotes: structuredClone(track.pianoRollNotes) } : {}),
    ...(track.sequencerVoices ? { sequencerVoices: structuredClone(track.sequencerVoices) } : {}),
    ...(track.strudelCode !== undefined ? { strudelCode: track.strudelCode } : {}),
  };
}

function resolveLaneColor(track: DAWTrack): string {
  const token = resolveLaneToken(
    track.stemType ||
      (track.type === 'stem' ? track.name : track.type) ||
      track.name,
  );
  return tokenColor(token, '--emerald');
}

function resolveLaneBadge(track: DAWTrack, allLanes?: readonly DAWTrack[]): string {
  const low = (track.stemType || track.name || '').toLowerCase();
  if (low.includes('vocal')) return 'VOC';
  if (low.includes('drum') || track.type === 'sequencer') return 'DRM';
  if (low.includes('bass')) return 'BAS';
  if (track.type === 'pianoroll' || low.includes('key')) return 'KEY';
  if (track.type === 'strudel') return 'PAT';
  if (track.type === 'sample') return 'SMP';
  if (low.includes('other')) return 'OTH';
  if (low.includes('guitar')) return 'GTR';
  if (low.includes('synth')) return 'SYN';
  const rawCode = formatTrackBadgeCode(track).slice(0, 3).toUpperCase();
  if (rawCode === 'STE' || rawCode === 'TRK' || rawCode === 'AUD') {
    const parts = (track.name || '').trim().split(' ');
    const last = parts[parts.length - 1] ?? '';
    const parsedNum = Number(last);
    if (Number.isInteger(parsedNum) && parsedNum > 0) {
      return `S${parsedNum}`;
    }
    if (allLanes && allLanes.length > 1) {
      const sameIdx =
        allLanes
          .filter((l) => {
            const c = formatTrackBadgeCode(l).slice(0, 3).toUpperCase();
            return c === rawCode;
          })
          .findIndex((l) => l.id === track.id) + 1;
      if (sameIdx > 1) return `S${sameIdx}`;
    }
  }
  return rawCode;
}

function normalizeTrackSlug(name: string): string {
  return name.trim().toLowerCase().split(' ').filter(Boolean).join('_');
}

function formatGainDb(linear: number): string {
  if (!(linear > 0.001)) return '-∞dB';
  const db = 20 * Math.log10(linear);
  if (Math.abs(db) < 0.05) return '0.0dB';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}dB`;
}

function nextMonitorMode(cur: TrackMonitorMode): TrackMonitorMode {
  if (cur === 'off') return 'auto';
  if (cur === 'auto') return 'in';
  return 'off';
}

export interface LaneStageProps {
  songId: string;
  trackItem: DAWTrack;
  selectedTrackId: string;
  laneTracks: readonly DAWTrack[];
  playingTakeId: string | null;
  totalDuration: number;
  viewStart: number;
  viewEnd: number;
  laneWidth: number;
  laneViewport: Viewport;
  isCoarse: boolean;
  isManualSelection: boolean;
  isCompactPro?: boolean;
  isAutoExpanded?: boolean;
  spectralMode: SpectralMode;
  stageTool?: StageTool;
  automationLane: AutomationLane | null;
  activeAutoParam?: string;
  onSelectAutoTarget?: (trackId: string, target: AutomationTargetOption) => void;
  spectralDraft?: SpectralDraft | null;
  spectralRevision?: number;
  combHarmonics?: number;
  onSpectralDraftChange?: (draft: SpectralDraft | null) => void;
  onSpectralApplied?: () => void;
  clipDrag: ClipDragState | null;
  addLaneTrigger?: React.ReactNode;
  utilities?: React.ReactNode;
  masterHorizon?: React.ReactNode;
  onSelectTrack?: (trackId: string) => void;
  onEditSection?: () => void;
  onViewportChange: (viewport: Viewport) => void;
  onZoomWheel?: (deltaY: number, anchorRatio: number) => void;
  onClipDragChange: (drag: ClipDragState | null) => void;
  onClearActiveExtracted: () => void;
  onToggleAutoMode?: (trackId: string) => void;
}

export const LaneStage: React.FC<LaneStageProps> = ({
  songId,
  trackItem,
  selectedTrackId,
  laneTracks = [],
  playingTakeId,
  totalDuration,
  viewStart,
  viewEnd,
  isManualSelection,
  isCompactPro = false,
  isAutoExpanded = false,
  spectralMode,
  stageTool = 'select',
  automationLane,
  activeAutoParam = 'volume',
  onSelectAutoTarget,
  spectralDraft,
  spectralRevision = 0,
  combHarmonics = 8,
  onSpectralDraftChange,
  onSpectralApplied,
  masterHorizon,
  onSelectTrack,
  onZoomWheel,
  onClearActiveExtracted,
}) => {
  const takes = useDawStore((s) => s.takes);
  const bpm = useDawStore((s) => s.bpm);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const selection = useDawStore((s) => s.selection);
  const pendingTake = useDawStore((s) => s.pendingTake);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const selectLaneVersion = useDawStore((s) => s.selectLaneVersion);
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);
  const activateTake = useDawStore((s) => s.activateTake);
  const mergeTakes = useDawStore((s) => s.mergeTakes);
  const deleteTake = useDawStore((s) => s.deleteTake);
  const removeTrack = useDawStore((s) => s.removeTrack);
  const setAutomationPoint = useDawStore((s) => s.setAutomationPoint);
  const trimAutomationLane = useDawStore((s) => s.trimAutomationLane);
  const captureAutomationSnapshot = useDawStore((s) => s.captureAutomationSnapshot);
  const toggleTrackArm = useDawStore((s) => s.toggleTrackArm);
  const setTrackMonitor = useDawStore((s) => s.setTrackMonitor);
  const toggleTakeLanes = useDawStore((s) => s.toggleTakeLanes);

  const [trackVersion, setTrackVersion] = useState<'Main' | 'Alt'>(
    () => trackVersionStore.get(trackItem.id)?.active ?? 'Main',
  );
  const isFrozen = Boolean(trackItem.frozen);
  const [isFreezing, setIsFreezing] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [passVolume, setPassVolume] = useState<number | null>(null);
  const toolsTriggerRef = useRef<HTMLButtonElement | null>(null);

  const passMode = useTrackAutoPassMode(trackItem.id);
  const prevPassModeRef = useRef(passMode);

  useEffect(() => {
    const prev = prevPassModeRef.current;
    prevPassModeRef.current = passMode;
    if (prev !== passMode) {
      if (prev === 'preview' && passVolume !== null) {
        const stored = useDawStore.getState().tracks.find((t) => t.id === trackItem.id);
        dawEngine.updateTrackMixer(trackItem.id, {
          volume: stored?.volume ?? VOLUME_BOUNDS.default,
        });
      }
      setPassVolume(null);
    }
  }, [passMode, passVolume, trackItem.id]);

  const isSelected = selectedTrackId === trackItem.id;
  const isMuted = Boolean(trackItem.mixer?.muted ?? trackItem.muted) || trackItem.mounted === false;
  const isArmed = Boolean(trackItem.armed ?? trackItem.recordArmed);
  const monitorMode: TrackMonitorMode = trackItem.monitor ?? 'off';
  const isAuditioningThisLane = isPlaying && playingTakeId === trackItem.id;

  const laneColor = resolveLaneColor(trackItem);
  const badgeCode = resolveLaneBadge(trackItem, laneTracks);
  const normalizedLaneName = normalizeTrackSlug(trackItem.layerName || trackItem.name);
  const laneLayerTakes = takes
    .filter(
      (t) =>
        isLayerTake(t) &&
        !t.provenance?.mergedInto &&
        !t.is_active &&
        (layerTrackName(t) ?? 'other') === normalizedLaneName,
    )
    .sort((a, b) => a.take_number - b.take_number);
  const activeLayerTakeId =
    trackItem.activeVersionTakeId && trackItem.activeVersionTakeId !== 'ORG'
      ? trackItem.activeVersionTakeId
      : null;
  const hasOriginal =
    trackItem.type === 'stem' &&
    trackItem.hasOriginalStem !== false &&
    !trackItem.id.startsWith('layer-');
  const isSynthTrack =
    trackItem.type === 'pianoroll' ||
    trackItem.type === 'sequencer' ||
    trackItem.type === 'strudel';
  const canRecordAudio = !isSynthTrack;
  const hasSynthVersions =
    isSynthTrack || Boolean(trackItem.versions && trackItem.versions.length > 0);
  const synthVersions = hasSynthVersions
    ? trackItem.versions && trackItem.versions.length > 0
      ? trackItem.versions
      : [{ id: '1', number: 1, createdAt: '' }]
    : [];
  const activeSynthVerId = isSynthTrack
    ? trackItem.activeVersionId || synthVersions[synthVersions.length - 1]?.id || '1'
    : trackItem.activeVersionId || null;
  const isSynthVersionActiveOnStem =
    trackItem.type === 'stem' && Boolean(activeSynthVerId && trackItem.sequencerVoices?.length);
  const isTrackSculpted =
    !isIdentityWaveSculpt(trackItem.sculpt) ||
    trackItem.clips.some((c) => !isIdentityWaveSculpt(c.sculpt));
  const canDeleteLaneOrTake =
    Boolean(activeLayerTakeId) || !hasOriginal || laneLayerTakes.length > 0;
  const canMergeLane = Boolean(activeLayerTakeId) || !hasOriginal;

  const takeLaneCount =
    trackItem.takeLanes && trackItem.takeLanes.length > 0
      ? trackItem.takeLanes.length
      : laneLayerTakes.length > 0
        ? laneLayerTakes.length + 1
        : 0;
  const hasTakeComping = takeLaneCount > 0;

  const volVal = passMode !== null && passVolume !== null ? passVolume : (trackItem.volume ?? VOLUME_BOUNDS.default);
  const volLogPos = linearToLogSlider(volVal);
  const volPct = Math.max(0, Math.min(100, volLogPos * 100));
  const dbLabel = formatGainDb(volVal);
  const autoMode = trackItem.autoMode ?? automationLane?.mode ?? 'read';

  const touchStateRef = useRef<{
    param: string;
    baselineNorm: number;
    baselineRaw: number;
    baselineTrimDb: number;
    lastNorm: number;
    active: boolean;
  } | null>(null);
  const latchValueRef = useRef<{ param: string; norm: number } | null>(null);

  const currentAutoTime = () =>
    Number((dspHost.getPlayhead() || useDawStore.getState().playhead || 0).toFixed(3));

  const writeAutoPoint = (param: string, norm: number) => {
    setAutomationPoint(trackItem.id, param, {
      time: currentAutoTime(),
      value: Number(Math.max(0, Math.min(1, norm)).toFixed(3)),
    });
  };

  // Continuous Latch / Write pass while transport plays (covering bus, sends, spatial & devices)
  useEffect(() => {
    if (!isPlaying || passMode !== null || (autoMode !== 'write' && autoMode !== 'latch')) {
      latchValueRef.current = null;
      return;
    }
    const intervalId = window.setInterval(() => {
      const state = useDawStore.getState();
      if (!state.isPlaying) return;
      const cur = state.tracks.find((t) => t.id === trackItem.id);
      if (!cur) return;
      if (autoMode === 'latch') {
        const latched = latchValueRef.current;
        if (latched) writeAutoPoint(latched.param, latched.norm);
        return;
      }
      const targetParam = activeAutoParam || 'volume';
      const norm = readTrackParamNorm(cur, targetParam);
      writeAutoPoint(targetParam, norm);
    }, 90);
    return () => window.clearInterval(intervalId);
  }, [isPlaying, passMode, autoMode, activeAutoParam, trackItem.id]);

  const handleAutoGestureStart = (param: string, baselineNorm: number, baselineRaw: number) => {
    const curTrimDb = Number.isFinite(automationLane?.trimDb)
      ? Number(automationLane!.trimDb)
      : Number(((automationLane?.trimOffset ?? 0) * 24).toFixed(1));
    touchStateRef.current = {
      param,
      baselineNorm,
      baselineRaw,
      baselineTrimDb: curTrimDb,
      lastNorm: baselineNorm,
      active: true,
    };
    if (passMode === null && (autoMode === 'touch' || autoMode === 'latch' || autoMode === 'write')) {
      writeAutoPoint(param, baselineNorm);
    }
  };

  const handleAutoGestureEnd = () => {
    const touch = touchStateRef.current;
    touchStateRef.current = null;
    if (passMode === 'trim') {
      setPassVolume(null);
      return;
    }
    if (!touch) return;
    if (passMode !== null) return;
    if (autoMode === 'touch') {
      const tSec = Number((currentAutoTime() + 0.08).toFixed(3));
      setAutomationPoint(trackItem.id, touch.param, {
        time: tSec,
        value: Number(touch.baselineNorm.toFixed(3)),
      });
      if (touch.param === 'volume') {
        updateTrackMixer(trackItem.id, { volume: touch.baselineRaw });
      } else if (touch.param === 'pan') {
        updateTrackMixer(trackItem.id, { pan: touch.baselineRaw });
      }
    } else if (autoMode === 'latch') {
      latchValueRef.current = { param: touch.param, norm: touch.lastNorm };
    }
  };

  const handleCaptureTrackAuto = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (passMode === 'preview' && passVolume !== null) {
      updateTrackMixer(trackItem.id, { volume: passVolume });
      setPassVolume(null);
    }
    const tSec = currentAutoTime();
    captureAutomationSnapshot(trackItem.id, tSec);
    toast.success(`Captured ${trackItem.name} automation at ${tSec.toFixed(1)}s`);
  };

  const selectLane = () => {
    setSelectedTrackId(trackItem.id);
    onSelectTrack?.(trackItem.id);
  };

  const playLane = (seekSec?: number) => {
    selectLane();
    if (seekSec !== undefined) {
      useDawStore.getState().setPlayhead(seekSec, true);
      void dawEngine.auditionTrack(trackItem.id, seekSec);
      return;
    }
    void dawEngine.auditionTrack(trackItem.id);
  };

  const handleToggleArm = (e: React.MouseEvent) => {
    e.stopPropagation();
    selectLane();
    const nextArmed = !isArmed;
    const nextMonitor: TrackMonitorMode = nextArmed
      ? monitorMode === 'off'
        ? 'auto'
        : monitorMode
      : monitorMode === 'auto'
        ? 'off'
        : monitorMode;
    toggleTrackArm(trackItem.id, nextArmed);
    if (nextMonitor !== monitorMode) {
      setTrackMonitor(trackItem.id, nextMonitor);
    }
    dspHost.setRecordArm(trackItem.id, nextArmed, nextMonitor);
  };

  const handleCycleMonitor = (e: React.MouseEvent) => {
    e.stopPropagation();
    selectLane();
    const next = nextMonitorMode(monitorMode);
    setTrackMonitor(trackItem.id, next);
    dspHost.setRecordArm(trackItem.id, isArmed, next);
  };

  const handleToggleTrackVersion = (e: React.MouseEvent) => {
    e.stopPropagation();
    selectLane();
    const state = useDawStore.getState();
    const live = state.tracks.find((t) => t.id === trackItem.id);
    if (!live) return;

    const currentSnap = snapshotTrackState(live);
    const record = trackVersionStore.get(trackItem.id) ?? {
      active: 'Main' as const,
      main: currentSnap,
    };

    if (record.active === 'Main') {
      record.main = currentSnap;
      if (!record.alt) {
        record.alt = snapshotTrackState(live);
      }
      record.active = 'Alt';
    } else {
      record.alt = currentSnap;
      record.active = 'Main';
    }
    trackVersionStore.set(trackItem.id, record);

    const target = record.active === 'Main' ? record.main : record.alt!;
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id !== trackItem.id
          ? t
          : {
              ...t,
              clips: target.clips.map((c) => ({ ...c })),
              devices: target.devices.map((d) => ({ ...d, params: { ...d.params } })),
              ...(target.sculpt ? { sculpt: structuredClone(target.sculpt) } : {}),
              ...(target.pianoRollNotes ? { pianoRollNotes: structuredClone(target.pianoRollNotes) } : {}),
              ...(target.sequencerVoices ? { sequencerVoices: structuredClone(target.sequencerVoices) } : {}),
              ...(target.strudelCode !== undefined ? { strudelCode: target.strudelCode } : {}),
            },
      ),
    }));
    const updated = useDawStore.getState().tracks.find((t) => t.id === trackItem.id);
    if (updated) {
      dawEngine.syncTrackClips(updated);
      dawEngine.updateTrackDevices(updated.id, updated.devices ?? []);
    }
    setTrackVersion(record.active);
    toast.success(`${trackItem.name}: ${record.active} version`);
  };

  const handleToggleFreeze = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isFreezing) return;
    selectLane();

    const liveTrack = useDawStore.getState().tracks.find((t) => t.id === trackItem.id);
    const existingFreeze = liveTrack?.frozen ?? trackItem.frozen;
    if (existingFreeze) {
      useDawStore.getState().pushHistory();
      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          t.id !== trackItem.id
            ? t
            : {
                ...t,
                clips: existingFreeze.clips.map((c) => ({ ...c })),
                devices: existingFreeze.devices.map((d) => ({ ...d, params: { ...d.params } })),
                frozen: undefined,
              },
        ),
      }));
      const restored = useDawStore.getState().tracks.find((t) => t.id === trackItem.id);
      if (restored) {
        for (const clip of restored.clips) {
          if (clip.url && !dawEngine.getClipAudioBuffer(restored.id, clip.id)) {
            void dawEngine
              .loadClip(restored.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration)
              .catch((err) => {
                console.warn('[board/lane] failed to reload restored clip after unfreeze', err);
              });
          }
        }
        dawEngine.syncTrackClips(restored);
        dawEngine.updateTrackDevices(restored.id, restored.devices ?? []);
        dawEngine.scheduleTrack(restored);
      }
      if (existingFreeze.opfsKey) {
        void opfsStore.delete(existingFreeze.opfsKey).catch((err) => {
          console.warn('[board/lane] failed to clean up frozen OPFS entry', err);
        });
      }
      toast.success(`Unfrozen ${trackItem.name}`);
      return;
    }

    setIsFreezing(true);
    try {
      const state = useDawStore.getState();
      const live = state.tracks.find((t) => t.id === trackItem.id);
      if (!live) return;

      const preFreezeClips = live.clips.map((c) => ({ ...c }));
      const preFreezeDevices = (live.devices ?? []).map((d) => ({ ...d, params: { ...d.params } }));

      // Pre-fader freeze: unity volume/pan while baking inserts & synths into stereo PCM
      const stateOverride = {
        ...state,
        tracks: state.tracks.map((t) =>
          t.id !== trackItem.id
            ? t
            : {
                ...t,
                volume: 1,
                pan: 0,
                muted: false,
                solo: false,
                mixer: { volume: 1, pan: 0, muted: false, solo: false },
              },
        ),
      };

      const renderDur = Math.max(1, totalDuration);
      const pcm = await dawEngine.renderPcm([trackItem.id], renderDur, 0, {
        dry: false,
        stateOverride,
      });
      const buf = createAudioBufferFromChannels(pcm.channels, pcm.sampleRate);
      const freezeClipId = `freeze-${trackItem.id}-${Date.now().toString(36)}`;
      const applied = await dawEngine.applyAudioBufferToClip(trackItem.id, freezeClipId, buf, 0);

      let opfsKey: string | undefined;
      if (typeof applied.wavBlob?.arrayBuffer === 'function') {
        const candidateKey = `freeze:${trackItem.id}:${Date.now().toString(36)}`;
        try {
          const ab = await applied.wavBlob.arrayBuffer();
          await opfsStore.put(candidateKey, ab, 'audio/wav');
          opfsKey = candidateKey;
        } catch (err) {
          console.warn('[board/lane] failed to persist frozen PCM to OPFS', err);
        }
      }

      const persistedFreeze: Freeze = {
        ...(opfsKey ? { opfsKey } : {}),
        clips: preFreezeClips.map(({ buffer: _buf, ...rest }) => rest),
        devices: preFreezeDevices,
      };

      const frozenClip: DAWClip = {
        id: freezeClipId,
        name: `${live.name} (Frozen)`,
        url: applied.url,
        ...(opfsKey ? { opfsKey } : {}),
        startTime: 0,
        offset: 0,
        duration: applied.duration,
        buffer: buf,
      };
      const bypassedDevices = preFreezeDevices.map((d) => ({ ...d, bypassed: true }));

      useDawStore.getState().pushHistory();
      useDawStore.setState((s) => ({
        tracks: s.tracks.map((t) =>
          t.id !== trackItem.id
            ? t
            : {
                ...t,
                clips: [frozenClip],
                devices: bypassedDevices,
                frozen: persistedFreeze,
              },
        ),
      }));
      const updated = useDawStore.getState().tracks.find((t) => t.id === trackItem.id);
      if (updated) {
        dawEngine.syncTrackClips(updated);
        dawEngine.updateTrackDevices(updated.id, bypassedDevices);
        dawEngine.scheduleTrack(updated);
      }
      toast.success(`Frozen ${trackItem.name} (pre-fader)`);
    } catch (err) {
      toast.error(sanitizeUiError(err, `Could not freeze ${trackItem.name}`));
    } finally {
      setIsFreezing(false);
    }
  };

  const handleVolumeChange = (nextVol: number) => {
    if (passMode === 'preview') {
      setPassVolume(nextVol);
      dawEngine.updateTrackMixer(trackItem.id, { volume: nextVol });
      return;
    }
    if (passMode === 'trim') {
      setPassVolume(nextVol);
      const base = Math.max(0.002, touchStateRef.current?.baselineRaw ?? (trackItem.volume ?? VOLUME_BOUNDS.default));
      const baseTrim =
        touchStateRef.current?.baselineTrimDb ??
        (Number.isFinite(automationLane?.trimDb)
          ? Number(automationLane!.trimDb)
          : Number(((automationLane?.trimOffset ?? 0) * 24).toFixed(1)));
      const cur = Math.max(0.002, nextVol);
      const deltaDb = 20 * Math.log10(cur / base);
      const nextTrim = Math.max(-24, Math.min(24, Number((baseTrim + deltaDb).toFixed(1))));
      trimAutomationLane(trackItem.id, activeAutoParam || 'volume', nextTrim);
      return;
    }

    updateTrackMixer(trackItem.id, { volume: nextVol });
    const norm = volumeToAutomationNorm(nextVol);
    if (touchStateRef.current?.param === 'volume') {
      touchStateRef.current.lastNorm = norm;
    }
    if (autoMode === 'write' || autoMode === 'touch' || autoMode === 'latch') {
      writeAutoPoint('volume', norm);
      if (autoMode === 'latch') latchValueRef.current = { param: 'volume', norm };
    } else if (autoMode === 'read' && isPlaying && touchStateRef.current?.active) {
      dawEngine.updateTrackMixer(trackItem.id, { volume: nextVol });
    }
  };

  const monitorDesktopLabel = monitorMode === 'in' ? 'MON IN' : 'MON';
  const monitorMobileLabel = monitorMode === 'in' ? 'IN' : 'MON';

  return (
    <>
      <div
        data-track-id={trackItem.id}
        data-selected={isSelected ? 'true' : 'false'}
        className={`c1-track-lane is-multi-track ${isSelected ? 'is-focused' : ''} ${
          isCompactPro ? 'is-compact-pro' : ''
        } ${isAutoExpanded ? 'is-auto-expanded' : ''} ${isMuted ? 'is-muted' : ''} ${
          isArmed ? 'is-armed' : ''
        }`}
        style={{ '--lane-color': laneColor } as React.CSSProperties}
        onClick={(e) => {
          if ((e.target as HTMLElement | null)?.closest('.c1-lane-wave-area')) return;
          selectLane();
        }}
      >
        {isAutoExpanded && onSelectAutoTarget && (
          <div className="c1-m-auto-bar" onClick={(e) => e.stopPropagation()}>
            <AutomationControls
              trackId={trackItem.id}
              track={trackItem}
              lane={automationLane}
              activeParam={activeAutoParam}
              onSelectTarget={(target) => onSelectAutoTarget(trackItem.id, target)}
            />
            <Tooltip
              title="Capture Automation (Shift+A)"
              description={`Snapshot current ${trackItem.name} controls at the playhead`}
            >
              <button
                type="button"
                className="c1-btn c1-btn-xs c1-btn-cyan c1-capture-auto-btn"
                aria-label={`Capture ${trackItem.name} automation`}
                onClick={handleCaptureTrackAuto}
              >
                <Camera size={10} />
                <span>CAPTURE</span>
              </button>
            </Tooltip>
          </div>
        )}

        <div className="c1-lane-hdr">
          {isCompactPro ? (
            <div className="c1-compact-pro-row">
              <div className="c1-lane-id">
                <Tooltip title={trackItem.name} description="Click to select this track">
                  <button
                    type="button"
                    className="c1-stem-badge"
                    style={{ color: laneColor, borderColor: laneColor }}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectLane();
                    }}
                  >
                    {badgeCode}
                  </button>
                </Tooltip>
                <span className="c1-stem-name">{trackItem.name}</span>
              </div>
              <div className="c1-msr-row">
                {canRecordAudio && (isArmed || monitorMode !== 'off') && (
                  <Tooltip
                    title={`Input Monitor: ${monitorMode.toUpperCase()}`}
                    description="Click to cycle Off / Auto (monitor while armed) / In (always monitor)"
                  >
                    <button
                      type="button"
                      className={`c1-mon-pill is-${monitorMode}`}
                      aria-label={`Monitor ${trackItem.name} (${monitorMode})`}
                      aria-pressed={monitorMode !== 'off'}
                      onClick={handleCycleMonitor}
                    >
                      <span className="c1-desktop-only">{monitorDesktopLabel}</span>
                      <span className="c1-mobile-only">{monitorMobileLabel}</span>
                    </button>
                  </Tooltip>
                )}
                <span className="c1-lane-db">{dbLabel}</span>
                <Tooltip
                  title={isMuted ? `Unmute ${trackItem.name}` : `Mute ${trackItem.name}`}
                  description="Toggle track in mix"
                >
                  <button
                    type="button"
                    className={`c1-msr-btn ${isMuted ? 'm-on' : ''}`}
                    aria-label={`Mute ${trackItem.name}`}
                    aria-pressed={isMuted}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectLane();
                      dawEngine.clearAuditionFilter();
                      updateTrackMixer(trackItem.id, { muted: !isMuted });
                    }}
                  >
                    M
                  </button>
                </Tooltip>
                <span className="c1-desktop-only c1-compact-msr-extra">
                  <Tooltip
                    title={trackItem.solo ? `Unsolo ${trackItem.name}` : `Solo ${trackItem.name}`}
                    description="Isolate this track in mix"
                  >
                    <button
                      type="button"
                      className={`c1-msr-btn ${trackItem.solo ? 's-on' : ''}`}
                      aria-label={`Solo ${trackItem.name}`}
                      aria-pressed={Boolean(trackItem.solo)}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectLane();
                        dawEngine.clearAuditionFilter();
                        updateTrackMixer(trackItem.id, { solo: !trackItem.solo });
                      }}
                    >
                      S
                    </button>
                  </Tooltip>
                  {canRecordAudio && (
                    <Tooltip
                      title={isArmed ? `Disarm ${trackItem.name}` : `Arm ${trackItem.name} for Recording`}
                      description="Arm this track for live multitrack recording"
                    >
                      <button
                        type="button"
                        className={`c1-msr-btn ${isArmed ? 'r-on' : ''}`}
                        aria-label={`Arm ${trackItem.name} for recording`}
                        aria-pressed={isArmed}
                        onClick={handleToggleArm}
                      >
                        R
                      </button>
                    </Tooltip>
                  )}
                </span>
              </div>
            </div>
          ) : (
            <>
              <div className="c1-lane-hdr-top">
                <div className="c1-lane-id">
                  <Tooltip title={trackItem.name} description="Click to select this track">
                    <button
                      type="button"
                      className="c1-stem-badge"
                      style={{ color: laneColor, borderColor: laneColor }}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectLane();
                      }}
                    >
                      {badgeCode}
                    </button>
                  </Tooltip>
                  <span className="c1-stem-name" style={isSelected ? { color: laneColor } : undefined}>
                    {trackItem.name}
                  </span>
                </div>

                <div className="c1-lane-top-right">
                  {hasTakeComping && (
                    <Tooltip
                      title="Take Comping"
                      description="Expand inline take lanes to swipe-comp phrases onto this track"
                    >
                      <button
                        type="button"
                        className={`c1-takes-toggle-pill ${trackItem.takeLanesExpanded ? 'active' : ''}`}
                        aria-expanded={Boolean(trackItem.takeLanesExpanded)}
                        aria-label={`Toggle takes for ${trackItem.name} (${takeLaneCount} takes)`}
                        onClick={(e) => {
                          e.stopPropagation();
                          selectLane();
                          toggleTakeLanes(trackItem.id);
                        }}
                      >
                        <span className="c1-desktop-only">TAKES ({takeLaneCount})</span>
                        <span className="c1-mobile-only">T{takeLaneCount}</span>
                        {trackItem.takeLanesExpanded ? <ChevronUp size={9} /> : <ChevronDown size={9} />}
                      </button>
                    </Tooltip>
                  )}

                  {(hasTakeComping || isSelected) && (
                    <div className="c1-lane-micro-actions" onClick={(e) => e.stopPropagation()}>
                      <Tooltip
                        title={isAuditioningThisLane ? 'Stop track' : 'Audition track'}
                        description={`Solo audition of ${trackItem.name}`}
                      >
                        <button
                          type="button"
                          data-guide={isSelected ? 'board.lane-play' : undefined}
                          aria-label={isAuditioningThisLane ? `Stop ${trackItem.name}` : `Play ${trackItem.name}`}
                          className={`c1-micro-icon-btn ${isAuditioningThisLane ? 'is-green' : ''}`}
                          onClick={() => {
                            if (isAuditioningThisLane) {
                              dawEngine.pauseTransport();
                            } else {
                              selectLane();
                              const sel = useDawStore.getState().selection;
                              if (sel && sel.end > sel.start + 0.05) {
                                dawEngine.auditionTrack(trackItem.id, sel.start, sel.end);
                              } else {
                                dawEngine.auditionTrack(trackItem.id);
                              }
                            }
                          }}
                        >
                          {isAuditioningThisLane ? <Square size={9} /> : <Play size={9} />}
                        </button>
                      </Tooltip>

                      {isSelected && (
                        <>
                          <Tooltip title={`${trackItem.name} Actions`} description="Version switch, freeze, merge, or delete">
                            <button
                              ref={toolsTriggerRef}
                              type="button"
                              className={`c1-micro-icon-btn c1-lane-more-btn ${toolsOpen ? 'is-green' : ''}`}
                              aria-label={`${trackItem.name} actions`}
                              aria-haspopup="menu"
                              aria-expanded={toolsOpen}
                              onClick={(e) => {
                                e.stopPropagation();
                                setToolsOpen((v) => !v);
                              }}
                            >
                              <MoreHorizontal size={10} />
                            </button>
                          </Tooltip>
                          <Popover
                            open={toolsOpen}
                            onClose={() => setToolsOpen(false)}
                            anchorRef={toolsTriggerRef}
                            placement="bottom"
                            align="end"
                            className="c1-lane-tools-popover"
                            role="menu"
                            ariaLabel={`${trackItem.name} actions`}
                          >
                            <div className="c1-lane-tools-menu" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                role="menuitem"
                                className={`c1-hdr-menu-item ${trackVersion === 'Alt' ? 'active' : ''}`}
                                onClick={(e) => {
                                  handleToggleTrackVersion(e);
                                  setToolsOpen(false);
                                }}
                              >
                                <span>Version: {trackVersion === 'Main' ? 'MAIN' : 'ALT'}</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className={`c1-hdr-menu-item ${isFrozen ? 'active' : ''}`}
                                disabled={isFreezing}
                                onClick={(e) => {
                                  setToolsOpen(false);
                                  void handleToggleFreeze(e);
                                }}
                              >
                                <span>{isFrozen ? 'Unfreeze Track' : 'Freeze Track'}</span>
                                <Snowflake size={11} />
                              </button>
                              {(isTrackSculpted || activeLayerTakeId || (trackItem.type === 'stem' && activeSynthVerId)) && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="c1-hdr-menu-item"
                                  onClick={() => {
                                    resetTrackSculpt(trackItem.id);
                                    if (activeLayerTakeId) void selectLaneVersion(trackItem.id, null);
                                    if (trackItem.type === 'stem' && activeSynthVerId) {
                                      selectSynthVersion(trackItem.id, 'ORG');
                                    }
                                    toast.success(`${trackItem.name} reset`);
                                    setToolsOpen(false);
                                  }}
                                >
                                  <span>Reset Track</span>
                                  <RotateCcw size={11} />
                                </button>
                              )}
                              {canMergeLane && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="c1-hdr-menu-item active"
                                  disabled={Boolean(pendingTake)}
                                  onClick={() => {
                                    if (activeLayerTakeId) {
                                      void activateTake(activeLayerTakeId, 'merge');
                                    } else {
                                      void mergeTakes(
                                        [trackItem.id],
                                        isManualSelection && selection ? selection : undefined,
                                      );
                                    }
                                    setToolsOpen(false);
                                  }}
                                >
                                  <span>{activeLayerTakeId ? 'Merge Layer' : 'Merge into Master'}</span>
                                  <Check size={11} />
                                </button>
                              )}
                              {canDeleteLaneOrTake && (
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="c1-hdr-menu-item is-danger"
                                  disabled={Boolean(pendingTake)}
                                  onClick={() => {
                                    if (activeLayerTakeId) {
                                      void deleteTake(activeLayerTakeId);
                                    } else if (laneLayerTakes.length > 0) {
                                      void deleteTake(laneLayerTakes[laneLayerTakes.length - 1].id);
                                    } else if (!hasOriginal) {
                                      removeTrack(trackItem.id);
                                    }
                                    setToolsOpen(false);
                                  }}
                                >
                                  <span>{activeLayerTakeId || laneLayerTakes.length > 0 ? 'Discard Layer' : 'Delete Track'}</span>
                                  <Trash2 size={11} />
                                </button>
                              )}
                            </div>
                          </Popover>
                        </>
                      )}
                    </div>
                  )}

                  {canRecordAudio && (isArmed || monitorMode !== 'off') && (
                    <Tooltip
                      title={`Input Monitor: ${monitorMode.toUpperCase()}`}
                      description="Click to cycle Off / Auto (monitor while armed) / In (always monitor)"
                    >
                      <button
                        type="button"
                        className={`c1-mon-pill is-${monitorMode}`}
                        aria-label={`Monitor ${trackItem.name} (${monitorMode})`}
                        aria-pressed={monitorMode !== 'off'}
                        onClick={handleCycleMonitor}
                      >
                        <span className="c1-desktop-only">{monitorDesktopLabel}</span>
                        <span className="c1-mobile-only">{monitorMobileLabel}</span>
                      </button>
                    </Tooltip>
                  )}

                  <span
                    className={`c1-lane-db ${isAutoExpanded ? 'is-amber' : volVal > 1.005 ? 'is-pos' : ''}`}
                  >
                    {dbLabel.replace(' ', '')}
                  </span>
                </div>
              </div>

              {isSelected && (
                <div className="c1-lane-tools-row c1-lane-extra-row" onClick={(e) => e.stopPropagation()}>
                  <div className="c1-lane-micro-actions">
                    <Tooltip
                      title={`Track Version (${trackVersion})`}
                      description="Switch between Main and Alt track versions"
                    >
                      <button
                        type="button"
                        className={`c1-takes-toggle-pill ${trackVersion === 'Alt' ? 'active' : ''}`}
                        aria-label={`Switch ${trackItem.name} version (${trackVersion})`}
                        aria-pressed={trackVersion === 'Alt'}
                        onClick={handleToggleTrackVersion}
                      >
                        {trackVersion === 'Main' ? 'MAIN' : 'ALT'}
                      </button>
                    </Tooltip>
                    <Tooltip
                      title={isFrozen ? `Unfreeze ${trackItem.name}` : `Freeze ${trackItem.name}`}
                      description={
                        isFrozen
                          ? 'Restore live devices and unfreeze track'
                          : 'Render pre-fader audio to free CPU while keeping fader live'
                      }
                    >
                      <button
                        type="button"
                        className={`c1-micro-icon-btn ${isFrozen ? 'is-green' : ''}`}
                        aria-label={isFrozen ? `Unfreeze ${trackItem.name}` : `Freeze ${trackItem.name}`}
                        aria-pressed={isFrozen}
                        disabled={isFreezing}
                        onClick={(e) => void handleToggleFreeze(e)}
                      >
                        {isFreezing ? (
                          <Loader2 size={9} className="spin-icon" />
                        ) : (
                          <Snowflake size={9} />
                        )}
                      </button>
                    </Tooltip>

                    {(isTrackSculpted || activeLayerTakeId || (trackItem.type === 'stem' && activeSynthVerId)) && (
                      <Tooltip
                        title={`Reset ${trackItem.name}`}
                        description="Clear sculpt and return to original"
                      >
                        <button
                          type="button"
                          className="c1-micro-icon-btn"
                          aria-label={`Reset ${trackItem.name}`}
                          onClick={() => {
                            resetTrackSculpt(trackItem.id);
                            if (activeLayerTakeId) void selectLaneVersion(trackItem.id, null);
                            if (trackItem.type === 'stem' && activeSynthVerId) {
                              selectSynthVersion(trackItem.id, 'ORG');
                            }
                            toast.success(`${trackItem.name} reset`);
                          }}
                        >
                          <RotateCcw size={9} />
                        </button>
                      </Tooltip>
                    )}

                    {canMergeLane && (
                      <Tooltip
                        title={`Merge ${trackItem.name}`}
                        description={
                          activeLayerTakeId
                            ? `Merge this layer into ${trackItem.name}`
                            : `Bake ${trackItem.name} into Master`
                        }
                      >
                        <button
                          type="button"
                          className="c1-micro-icon-btn is-green"
                          data-guide-entity={trackItem.id}
                          data-guide={activeLayerTakeId ? 'board.layer-merge' : 'board.lane-merge'}
                          aria-label={
                            activeLayerTakeId
                              ? `Merge Layer into ${trackItem.name}`
                              : `Merge ${trackItem.name} into Master`
                          }
                          disabled={Boolean(pendingTake)}
                          onClick={() => {
                            if (activeLayerTakeId) {
                              void activateTake(activeLayerTakeId, 'merge');
                            } else {
                              void mergeTakes(
                                [trackItem.id],
                                isManualSelection && selection ? selection : undefined,
                              );
                            }
                          }}
                        >
                          <Check size={9} />
                        </button>
                      </Tooltip>
                    )}

                    {canDeleteLaneOrTake && (
                      <Tooltip
                        title={
                          activeLayerTakeId || laneLayerTakes.length > 0
                            ? 'Discard Layer Take'
                            : `Delete ${trackItem.name}`
                        }
                        description={
                          activeLayerTakeId || laneLayerTakes.length > 0
                            ? 'Remove this generated layer take'
                            : `Remove ${trackItem.name} from arrangement`
                        }
                      >
                        <button
                          type="button"
                          className="c1-micro-icon-btn is-danger"
                          aria-label={
                            activeLayerTakeId || laneLayerTakes.length > 0
                              ? 'Discard Layer take'
                              : `Delete ${trackItem.name} lane`
                          }
                          disabled={Boolean(pendingTake)}
                          onClick={() => {
                            if (activeLayerTakeId) {
                              void deleteTake(activeLayerTakeId);
                            } else if (laneLayerTakes.length > 0) {
                              void deleteTake(laneLayerTakes[laneLayerTakes.length - 1].id);
                            } else if (!hasOriginal) {
                              removeTrack(trackItem.id);
                            }
                          }}
                        >
                          <Trash2 size={9} />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              )}

              {isAutoExpanded && onSelectAutoTarget && (
                <AutomationControls
                  trackId={trackItem.id}
                  track={trackItem}
                  lane={automationLane}
                  activeParam={activeAutoParam}
                  onSelectTarget={(target) => onSelectAutoTarget(trackItem.id, target)}
                  trailingAction={
                    <Tooltip
                      title="Capture Automation (Shift+A)"
                      description={`Snapshot current ${trackItem.name} controls at the playhead`}
                    >
                      <button
                        type="button"
                        className="c1-btn c1-btn-xs c1-btn-cyan c1-capture-auto-btn"
                        aria-label={`Capture ${trackItem.name} automation`}
                        onClick={handleCaptureTrackAuto}
                      >
                        <Camera size={10} />
                        <span>CAPTURE</span>
                      </button>
                    </Tooltip>
                  }
                />
              )}

              {isSelected && (laneLayerTakes.length > 0 || (hasSynthVersions && synthVersions.length > 1)) && (
                <div
                  data-guide="board.layer-versions"
                  data-guide-entity={trackItem.id}
                  className="c1-version-pills c1-lane-extra-row"
                  onClick={(e) => e.stopPropagation()}
                >
                  {hasOriginal && (
                    <Tooltip
                      title="Original Stem"
                      description={`Switch ${trackItem.name} to original audio and play`}
                    >
                      <button
                        type="button"
                        aria-pressed={!activeLayerTakeId && !activeSynthVerId}
                        className={`c1-btn c1-btn-xs ${!activeLayerTakeId && !activeSynthVerId ? 'c1-btn-green' : ''}`}
                        onClick={() => {
                          if (hasSynthVersions) selectSynthVersion(trackItem.id, 'ORG');
                          void selectLaneVersion(trackItem.id, null).then(() => playLane());
                        }}
                      >
                        ORG
                      </button>
                    </Tooltip>
                  )}
                  {laneLayerTakes.map((tk, idx) => {
                    const active = activeLayerTakeId === tk.id && !activeSynthVerId;
                    return (
                      <Tooltip
                        key={tk.id}
                        title={`Layer Take #${idx + 1}`}
                        description={`Switch ${trackItem.name} to take #${idx + 1} and play`}
                      >
                        <button
                          type="button"
                          aria-pressed={active}
                          className={`c1-btn c1-btn-xs ${active ? 'c1-btn-cyan' : ''}`}
                          onClick={() => {
                            if (hasSynthVersions) selectSynthVersion(trackItem.id, 'ORG');
                            void selectLaneVersion(trackItem.id, tk.id).then(() => playLane());
                          }}
                        >
                          #{idx + 1}
                        </button>
                      </Tooltip>
                    );
                  })}
                  {hasSynthVersions && synthVersions.length > 1 && (
                    <SynthVersionPills
                      track={trackItem}
                      variant="board"
                      onAfterSwitch={() => playLane()}
                    />
                  )}
                </div>
              )}

              <div className="c1-lane-mid-row">
                <div
                  className="c1-range-wrap"
                  style={{ '--accent-color': isAutoExpanded ? 'var(--amber)' : laneColor } as React.CSSProperties}
                >
                  <div className="c1-slider-track">
                    <div className="c1-slider-fill" style={{ width: `${volPct}%` }} />
                    <div className="c1-slider-thumb" style={{ left: `${volPct}%` }} />
                  </div>
                  <Tooltip
                    title={`${trackItem.name} Volume`}
                    description={`${dbLabel} · Double-click to reset to 0 dB`}
                  >
                    <input
                      type="range"
                      name={`track-volume-${trackItem.id}`}
                      aria-label={`${trackItem.name} Volume`}
                      className="c1-range-input"
                      min={0}
                      max={1}
                      step={0.005}
                      value={volLogPos}
                      onPointerDown={() => {
                        selectLane();
                        handleAutoGestureStart('volume', volumeToAutomationNorm(volVal), volVal);
                      }}
                      onPointerUp={handleAutoGestureEnd}
                      onPointerCancel={handleAutoGestureEnd}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={() => handleVolumeChange(VOLUME_BOUNDS.default)}
                      onChange={(e) => handleVolumeChange(logSliderToLinear(parseFloat(e.target.value)))}
                    />
                  </Tooltip>
                </div>

                <div className="c1-msr-row">
                  <Tooltip
                    title={isMuted ? `Unmute ${trackItem.name}` : `Mute ${trackItem.name}`}
                    description="Toggle track in mix"
                  >
                    <button
                      type="button"
                      className={`c1-msr-btn ${isMuted ? 'm-on' : ''}`}
                      aria-label={`Mute ${trackItem.name}`}
                      aria-pressed={isMuted}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectLane();
                        dawEngine.clearAuditionFilter();
                        updateTrackMixer(trackItem.id, { muted: !isMuted });
                      }}
                    >
                      M
                    </button>
                  </Tooltip>
                  <Tooltip
                    title={trackItem.solo ? `Unsolo ${trackItem.name}` : `Solo ${trackItem.name}`}
                    description="Isolate this track in mix"
                  >
                    <button
                      type="button"
                      className={`c1-msr-btn ${trackItem.solo ? 's-on' : ''}`}
                      aria-label={`Solo ${trackItem.name}`}
                      aria-pressed={Boolean(trackItem.solo)}
                      onClick={(e) => {
                        e.stopPropagation();
                        selectLane();
                        dawEngine.clearAuditionFilter();
                        updateTrackMixer(trackItem.id, { solo: !trackItem.solo });
                      }}
                    >
                      S
                    </button>
                  </Tooltip>
                  {canRecordAudio && (
                    <Tooltip
                      title={isArmed ? `Disarm ${trackItem.name}` : `Arm ${trackItem.name} for Recording`}
                      description="Arm this track for live multitrack recording"
                    >
                      <button
                        type="button"
                        className={`c1-msr-btn ${isArmed ? 'r-on' : ''}`}
                        aria-label={`Arm ${trackItem.name} for recording`}
                        aria-pressed={isArmed}
                        onClick={handleToggleArm}
                      >
                        R
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>

              {!isAutoExpanded && <TrackMeter trackId={trackItem.id} stereo />}
            </>
          )}
        </div>

        <div className="c1-lane-wave-area">
          <StageWave
            songId={songId}
            track={trackItem}
            trackId={trackItem.id}
            clip={trackItem.clips[0]}
            clips={trackItem.clips}
            audioUrl={trackItem.clips[0]?.url || trackItem.originalUrl}
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={viewEnd}
            color={colorAlpha(laneColor, 0.52)}
            rmsColor={laneColor}
            stereoSplit={false}
            spectralMode={spectralMode}
            stageTool={stageTool}
            isFocused={isSelected}
            showAutomation={isAutoExpanded}
            automationLane={automationLane}
            spectralDraft={spectralDraft}
            spectralRevision={spectralRevision}
            combHarmonics={combHarmonics}
            onSpectralDraftChange={onSpectralDraftChange}
            onSpectralApplied={onSpectralApplied}
            onSelectTrack={selectLane}
            onSeek={(sec) => playLane(sec)}
            onClearActiveExtracted={onClearActiveExtracted}
            onZoomWheel={onZoomWheel}
          />

          {(isSynthTrack || isSynthVersionActiveOnStem) && (
            <div className="c1-notes-overlay">
              <Notes
                track={trackItem}
                bpm={bpm}
                duration={totalDuration}
                color={laneColor}
                viewStart={viewStart}
                viewEnd={viewEnd}
              />
            </div>
          )}

          {isSelected && masterHorizon}
        </div>
      </div>

      {/* 1-Click Collapsible Inline Take Swipe-Comping Strip */}
      {hasTakeComping && trackItem.takeLanesExpanded && (
        <TakeCompStrip
          track={trackItem}
          layerTakes={laneLayerTakes}
          totalDuration={totalDuration}
          viewStart={viewStart}
          viewEnd={viewEnd}
          laneColor={laneColor}
        />
      )}
    </>
  );
};
