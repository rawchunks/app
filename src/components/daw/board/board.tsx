import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  History,
  Layers,
  Link2,
  Loader2,
  Minus,
  MoreHorizontal,
  MousePointer2,
  MoveHorizontal,
  Music2,
  Plus,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Split,
  TrendingUp,
  Type,
  Volume2,
  Waves,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { localXToRatio, type RatioRange, type Viewport } from '@/components/wave/geometry';
import { Range } from '@/components/wave/range';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { useCoarse, useMobile, useSize } from '@/hooks/use-viewport';
import { getCachedDecodedAudioBuffer, getDecodedAudioBuffer } from '@/lib/audio/fetch';
import { dawEngine } from '@/lib/daw/engine';
import {
  automationValueToNorm,
  dspHost,
  normalizeDeviceParam,
  resolveWclapParamDescriptor,
  volumeToAutomationNorm,
} from '@/lib/daw/host';
import { audioLogger, createStereoAudioBuffer } from '@/lib/daw/logger';
import {
  WORD_FX_PRESETS,
  applyWordFxThrow,
  extractWordSpans,
  resolveVocalTrack,
  selectWordForRepaint,
  toggleTrackVocalTune,
  type WordSpan,
} from '@/lib/daw/lyrics';
import { transcribePolyphonicOnnx } from '@/lib/daw/neural';
import { formatTrackBadgeCode } from '@/lib/daw/palette';
import { formatTimecode, secondsPerBar } from '@/lib/daw/snap';
import { isMasterLocallyModified, useDawStore } from '@/lib/daw/store';
import {
  buildRetrospectiveAutomationLanes,
  clearRetrospectiveGestures,
  getRetrospectiveGestureSummary,
  isDeviceParamAutomatable,
  recordAutomationGesture,
  subscribeRetrospectiveGestures,
} from '@/lib/daw/window';
import {
  interval,
  isBase,
  isFullSongTake,
  isLayerTake,
  isMasterTargetTake,
  layerTrackName,
  masterArrangement,
  mounted,
  pending,
  taskBadgeLabel,
} from '@/lib/daw/takes';
import {
  isIdentityWaveSculpt,
  isRangeCoveredByIntervals,
  type AutomationLane,
  type DAWTrack,
  type SpectralMode,
  type SpectralTool,
  type Take,
  type TrackType,
} from '@/lib/daw/types';
import type { Risk, Song, Task } from '@/lib/schema';
import { prepareViews, useGuideOwner } from '../../guide/owners';
import {
  executeSpectralSurgery,
  type SpectralDraft,
  type StageTool,
} from '../clip/clip';
import { getPhaseLockedGroupIds, setPhaseLockedGroupIds } from '../clip/stage';
import { BoardPlayheadLine, BoardRuler } from './chrome';
import { LaneStage } from './lane';
import { MasterStage } from './master';
import { AddLanePopover } from './matrix';
import {
  ExtractedSelector,
  MasterHorizon,
  SegmentHud,
  buildTrackAutomationTargets,
  clearNonMasterSolos,
  getExtractedTakeInterval,
  readTrackParamNorm,
  setTrackAutoPassMode,
  useTrackAutoPassMode,
  type AutomationTargetOption,
  type ClipDragState,
  type ExtractedTakeDrag,
  type NeighborLayout,
} from './overlays';

const MAX_STEMS_PER_BANK = 4; // + Master = 5 lanes visible simultaneously, zero scroll!

const SPECTRAL_VIEW_MODES: ReadonlyArray<{ id: SpectralMode; label: string; desc: string }> = [
  { id: 'wave', label: 'WAVE', desc: 'Classic waveform view' },
  { id: 'spec', label: 'SPEC', desc: 'Full-color spectrogram view' },
  { id: 'blend', label: 'BLEND', desc: 'Spectrogram blended beneath waveform' },
];

const STAGE_TOOLS: ReadonlyArray<{ id: StageTool; label: string; shortLabel: string; desc: string }> = [
  { id: 'select', label: 'Select', shortLabel: 'SEL', desc: 'Select & drag clips' },
  { id: 'sculpt', label: 'Sculpt', shortLabel: 'SCP', desc: 'Grab & sculpt waveform peaks directly' },
  { id: 'split', label: 'Split', shortLabel: 'SPL', desc: 'Split clip at cursor' },
  { id: 'warp', label: 'Warp', shortLabel: 'WRP', desc: 'Place & drag warp pins' },
  { id: 'slip', label: 'Slip', shortLabel: 'SLP', desc: 'Slip audio inside clip' },
];

function shortTrackBadge(track: DAWTrack): string {
  return formatTrackBadgeCode(track);
}

const SPECTRAL_TOOLS: ReadonlyArray<{ id: SpectralTool; label: string; title: string; desc: string }> = [
  { id: 'box', label: 'BOX', title: 'Spectral Box', desc: 'Drag a time and frequency box to boost or cut' },
  { id: 'brush', label: 'BRUSH', title: 'Spectral Brush', desc: 'Paint softly across offending frequencies' },
  { id: 'lasso', label: 'LASSO', title: 'Spectral Lasso', desc: 'Trace a freeform region on the spectrogram' },
  { id: 'comb', label: 'COMB', title: 'Harmonic Comb', desc: 'Target a fundamental pitch and its harmonic overtones' },
  { id: 'heal', label: 'HEAL', title: 'Heal', desc: 'Smoothly repair clicks, hum, or coughs from neighbors' },
];

export interface BoardProps {
  song: Song;
  selectedTrackId: string;
  onSelectTrack?: (trackId: string) => void;
  onAddTrack?: (type: TrackType, opts?: { createNew?: boolean; name?: string }) => void;
  onOpenTool?: (
    tool: 'studio' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'dsp' | 'sample' | 'history',
    studioTask?: Task,
  ) => void;
  onIsolateStems?: () => void;
  isSeparating?: boolean;
  onEditSection?: () => void;
  onCaptureVoice?: () => void;
  languages?: Array<{ id: string; label: string }>;
  onExtractLyrics?: () => void;
  onAlignLyrics?: (customLyrics?: string) => void;
  task?: Task;
  instrument?: string;
  toolboxSlot?: React.ReactNode;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onOpenCheckModal?: () => void;
  checkRisk?: Risk | null;
  isCheckingOriginality?: boolean;
  onOpenCommitModal?: () => void;
}

export const Board: React.FC<BoardProps> = ({
  song,
  selectedTrackId,
  onSelectTrack,
  onAddTrack,
  onOpenTool,
  onIsolateStems,
  isSeparating = false,
  onEditSection,
  onCaptureVoice,
  canUndo = false,
  canRedo = false,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const duration = useDawStore((s) => s.duration);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const loop = useDawStore((s) => s.loop);
  const loopStart = useDawStore((s) => s.loopStart);
  const loopEnd = useDawStore((s) => s.loopEnd);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const takes = useDawStore((s) => s.takes);
  const auditionId = useDawStore((s) => s.auditionId);
  const sculptMode = useDawStore((s) => s.sculptMode);
  const songScore = useDawStore((s) => s.songScore);
  const automationVisible = useDawStore((s) => s.automationVisible);
  const setAutomationVisible = useDawStore((s) => s.setAutomationVisible);
  const stageTool = useDawStore((s) => s.stageTool);
  const setStageTool = useDawStore((s) => s.setStageTool);
  const spectralMode = useDawStore((s) => s.spectralViewMode ?? s.spectralMode);
  const setSpectralViewMode = useDawStore((s) => s.setSpectralViewMode);
  const spectralTool = useDawStore((s) => s.spectralTool);
  const setSpectralTool = useDawStore((s) => s.setSpectralTool);
  const spectralDeltaAudition = useDawStore((s) => s.spectralDeltaAudition);
  const setSpectralDeltaAudition = useDawStore((s) => s.setSpectralDeltaAudition);
  const spectralGainDb = useDawStore((s) => s.spectralGainDb);
  const setSpectralGainDb = useDawStore((s) => s.setSpectralGainDb);
  const spectralBrushSize = useDawStore((s) => s.spectralBrushSize);
  const setSpectralBrushSize = useDawStore((s) => s.setSpectralBrushSize);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const upsertAutomationLane = useDawStore((s) => s.upsertAutomationLane);
  const guideProjectId = useDawStore((s) => s.songId);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const updateTrackBus = useDawStore((s) => s.updateTrackBus);
  const moveClip = useDawStore((s) => s.moveClip);
  const toggleTake = useDawStore((s) => s.toggleTake);
  const toggleTakeLanes = useDawStore((s) => s.toggleTakeLanes);
  const setSculptMode = useDawStore((s) => s.setSculptMode);
  const resetTrackSculpt = useDawStore((s) => s.resetTrackSculpt);

  const selectTrack = useCallback(
    (trackId: string) => {
      setSelectedTrackId(trackId);
      onSelectTrack?.(trackId);
    },
    [setSelectedTrackId, onSelectTrack],
  );

  const [masterExpanded, setMasterExpanded] = useState(true);
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [isStageToolMenuOpen, setIsStageToolMenuOpen] = useState(false);
  const [isSpectralToolOpen, setIsSpectralToolOpen] = useState(false);
  const [isVaultOpen, setIsVaultOpen] = useState(false);
  const [bankIndex, setBankIndex] = useState(0);
  const [activeExtractedTakeId, setActiveExtractedTakeId] = useState<string | null | false>(null);
  const [laneViewport, setLaneViewport] = useState<Viewport>({ zoomFactor: 1, viewOffset: 0 });
  const [drag, setDrag] = useState<ExtractedTakeDrag | null>(null);
  const [clipDrag, setClipDrag] = useState<ClipDragState | null>(null);
  const [guideDisplayId, setGuideDisplayId] = useState<string | null>(null);
  const [guideTakeId, setGuideTakeId] = useState<string | null>(null);
  const [spectralDraft, setSpectralDraft] = useState<SpectralDraft | null>(null);
  const [spectralRevision, setSpectralRevision] = useState(0);
  const [spectralBusy, setSpectralBusy] = useState(false);
  const [spectralFftSize, setSpectralFftSize] = useState<2048 | 4096>(2048);
  const [combHarmonics, setCombHarmonics] = useState(8);
  const [wordStripVisible, setWordStripVisible] = useState(false);
  const [activeWordSpan, setActiveWordSpan] = useState<WordSpan | null>(null);
  const [activeAutoParamByTrack, setActiveAutoParamByTrack] = useState<Record<string, string>>({});
  const [phaseLocked, setPhaseLocked] = useState(false);
  const [isAligningPhase, setIsAligningPhase] = useState(false);
  const [abMatchByTrack, setAbMatchByTrack] = useState<Record<string, boolean>>({});
  const [isExtractingMidi, setIsExtractingMidi] = useState(false);
  const [isCapturingRetro, setIsCapturingRetro] = useState(false);
  const [retroAudioSec, setRetroAudioSec] = useState(() => Math.floor(audioLogger.getState().bufferedSec));
  const [retroGestureCount, setRetroGestureCount] = useState(() => getRetrospectiveGestureSummary().count);
  const isCommittingRetroRef = useRef(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const lanesStackRef = useRef<HTMLDivElement | null>(null);
  const overlayLayerRef = useRef<HTMLDivElement | null>(null);
  const vaultBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageToolBtnRef = useRef<HTMLButtonElement | null>(null);
  const spectralToolBtnRef = useRef<HTMLButtonElement | null>(null);
  const { width: stageWidth } = useSize(stageRef);
  const isCoarse = useCoarse();
  const isMobileViewport = useMobile(768);

  const [stackGeom, setStackGeom] = useState<{
    stackHeight: number;
    waveWidth: number;
    waveLeft: number;
    waveTop: number;
    focusedLaneTop: number;
    focusedLaneBottom: number;
    lanes: Array<{ trackId: string; top: number; bottom: number }>;
  }>({
    stackHeight: 0,
    waveWidth: 0,
    waveLeft: 0,
    waveTop: 0,
    focusedLaneTop: 0,
    focusedLaneBottom: 0,
    lanes: [],
  });

  const playingTakeId = isPlaying ? auditionId : null;
  const overlays = useMemo(
    () =>
      tracks.filter(
        (track) =>
          track.id === track.activeTakeId &&
          takes.some(
            (take) =>
              take.id === track.id &&
              !take.provenance?.mergedInto &&
              !isBase(take, tracks, takes) &&
              !isLayerTake(take) &&
              !isFullSongTake(take),
          ),
      ),
    [tracks, takes],
  );
  const audibleOverlays = useMemo(
    () =>
      overlays.filter(
        (track) => !track.muted && (!tracks.some((lane) => lane.solo) || track.solo),
      ),
    [overlays, tracks],
  );

  const takesByCategory = useMemo(() => {
    const groups: Record<string, Take[]> = {};
    takes.forEach((take) => {
      if (!pending(take) || isLayerTake(take) || isFullSongTake(take)) return;
      const cat = (take.task || 'extract').toLowerCase();
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(take);
    });
    Object.values(groups).forEach((group) =>
      group.sort((a, b) => a.take_number - b.take_number),
    );
    return groups;
  }, [takes]);

  const allExtractedTakes = useMemo(
    () => Object.values(takesByCategory).flat().sort((a, b) => a.take_number - b.take_number),
    [takesByCategory],
  );

  const prevExtractedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const prev = prevExtractedIdsRef.current;
    const newlyAdded = allExtractedTakes.filter((tk) => !prev.has(tk.id));
    prevExtractedIdsRef.current = new Set(allExtractedTakes.map((tk) => tk.id));
    if (newlyAdded.length > 0) {
      const latest = newlyAdded[newlyAdded.length - 1];
      setActiveExtractedTakeId(latest.id);
    }
  }, [allExtractedTakes]);

  const selectionMatchesTake = useMemo(() => {
    if (!selection) return null;
    return (
      allExtractedTakes.find((take) => {
        const overlayTrack = overlays.find((t) => t.id === take.id);
        const clip = overlayTrack?.clips[0];
        const range = interval(take, duration || 60);
        const start = clip ? clip.startTime : range.start;
        const end = clip ? clip.startTime + clip.duration : range.end;
        return Math.abs(selection.start - start) < 0.15 && Math.abs(selection.end - end) < 0.15;
      }) ?? null
    );
  }, [selection, allExtractedTakes, overlays, duration]);

  const isManualSelection = Boolean(
    selection && !selectionMatchesTake && typeof activeExtractedTakeId !== 'string',
  );

  useEffect(() => {
    if (selection && !selectionMatchesTake && typeof activeExtractedTakeId === 'string') {
      setActiveExtractedTakeId(null);
    }
  }, [selection, selectionMatchesTake, activeExtractedTakeId]);

  const activeExtractedTake = useMemo(() => {
    if (guideTakeId) return allExtractedTakes.find((t) => t.id === guideTakeId) ?? null;
    if (isManualSelection) return null;
    if (activeExtractedTakeId === false) return null;
    if (typeof activeExtractedTakeId === 'string') {
      const found = allExtractedTakes.find((t) => t.id === activeExtractedTakeId);
      if (found) return found;
    }
    if (selectionMatchesTake) return selectionMatchesTake;
    const selectedIsExtracted = allExtractedTakes.find((t) => t.id === selectedTrackId);
    if (selectedIsExtracted) return selectedIsExtracted;
    const firstMounted = allExtractedTakes.find((t) => mounted(t, tracks, takes));
    return firstMounted ?? allExtractedTakes[0] ?? null;
  }, [
    isManualSelection,
    activeExtractedTakeId,
    selectionMatchesTake,
    allExtractedTakes,
    selectedTrackId,
    tracks,
    takes,
    guideTakeId,
  ]);

  const masterRemixTakes = useMemo(
    () =>
      takes
        .filter((take) => !take.provenance?.mergedInto && !take.is_active && isFullSongTake(take))
        .sort((a, b) => a.take_number - b.take_number),
    [takes],
  );

  const extendClips = useMemo(
    () =>
      overlays
        .filter(
          (track) =>
            !track.muted && takes.some((t) => t.id === track.activeTakeId && t.task === 'extend'),
        )
        .flatMap((track) =>
          track.clips.map((clip) => {
            const shift =
              drag?.id === track.id
                ? drag.shift - (clip.startTime - (clip.origin ?? clip.startTime))
                : 0;
            return { startTime: clip.startTime + shift, duration: clip.duration };
          }),
        ),
    [overlays, takes, drag],
  );

  const explicitMasterTrack = tracks.find((t) => t.id === 'master');
  const masterTrack = explicitMasterTrack || tracks[0];
  const liveMasterClips = useMemo(() => {
    if (!explicitMasterTrack?.clips) return undefined;
    if (!clipDrag || clipDrag.trackId !== 'master') return explicitMasterTrack.clips;
    return explicitMasterTrack.clips
      .map((c) => (c.id === clipDrag.clipId ? { ...c, startTime: clipDrag.startTime } : c))
      .sort((a, b) => a.startTime - b.startTime);
  }, [explicitMasterTrack?.clips, clipDrag]);

  const masterLayout = useMemo(
    () => masterArrangement(duration > 0 ? duration : 60, extendClips, liveMasterClips),
    [duration, extendClips, liveMasterClips],
  );

  const totalDuration = Math.max(
    masterLayout.duration,
    duration > 0 ? duration : 60,
    ...tracks.flatMap((track) =>
      track.clips.map((clip) => {
        let start = clip.startTime;
        if (drag?.id === track.id) {
          start += drag.shift - (clip.startTime - (clip.origin ?? clip.startTime));
        }
        if (clipDrag && clipDrag.trackId === track.id && clipDrag.clipId === clip.id) {
          start = clipDrag.startTime;
        }
        return Math.max(0, start) + clip.duration;
      }),
    ),
  );

  const laneTracks = useMemo(
    () => tracks.filter((t) => t.id !== 'master' && t.id !== t.activeTakeId),
    [tracks],
  );
  const laneTrackIds = useMemo(() => laneTracks.map((t) => t.id), [laneTracks]);
  const hasExtractedStems = useMemo(
    () => laneTracks.some((track) => track.type === 'stem' && track.clips.length > 0),
    [laneTracks],
  );
  const hasSynthTrack = useMemo(
    () => laneTracks.some((track) => track.type === 'pianoroll' || track.type === 'strudel'),
    [laneTracks],
  );
  const hasDrumTrack = useMemo(
    () => laneTracks.some((track) => track.type === 'sequencer'),
    [laneTracks],
  );
  const hasSamplerTrack = useMemo(
    () => laneTracks.some((track) => track.type === 'sample' && !track.activeTakeId),
    [laneTracks],
  );
  const mountableLanes = useMemo(
    () =>
      laneTracks.filter(
        (track) =>
          track.clips.length > 0 ||
          track.type === 'pianoroll' ||
          track.type === 'sequencer' ||
          (track.type === 'strudel' && Boolean(track.strudelCode?.trim())) ||
          track.type === 'sample',
      ),
    [laneTracks],
  );
  const separated = useMemo(
    () => mountableLanes.filter((track) => track.mounted !== false),
    [mountableLanes],
  );
  const mergeableMountedIds = useMemo(() => {
    const ids = audibleOverlays.map((track) => track.id);
    for (const track of mountableLanes) {
      if (track.mounted === false || track.muted) continue;
      const hasSynthOrSample =
        (track.type === 'strudel' && Boolean(track.strudelCode?.trim())) ||
        (track.type === 'pianoroll' && Boolean(track.pianoRollNotes?.length)) ||
        (track.type === 'sequencer' &&
          Boolean(track.sequencerVoices?.some((v) => !v.muted && v.steps.some(Boolean)))) ||
        (track.type === 'sample' && track.clips.length > 0) ||
        (track.type === 'stem' &&
          (!isIdentityWaveSculpt(track.sculpt) ||
            Boolean(track.activeVersionTakeId && track.activeVersionTakeId !== 'ORG')));
      if (hasSynthOrSample && !ids.includes(track.id)) {
        ids.push(track.id);
      }
    }
    return ids;
  }, [audibleOverlays, mountableLanes]);

  const completeSeparation = useMemo(
    () =>
      ['drums', 'bass', 'other'].every((name) =>
        separated.some((track) => track.name.toLowerCase() === name),
      ),
    [separated],
  );
  const masterLanes = useMemo(
    () =>
      separated.filter(
        (track) => !completeSeparation || track.name.toLowerCase() !== 'instrumental',
      ),
    [separated, completeSeparation],
  );
  const selectedLane = useMemo(
    () => laneTracks.find((track) => track.id === selectedTrackId),
    [laneTracks, selectedTrackId],
  );
  const highlighted = useMemo(
    () =>
      completeSeparation && selectedLane?.name.toLowerCase() === 'instrumental'
        ? masterLanes
            .filter((track) => track.name.toLowerCase() !== 'vocals')
            .map((track) => track.id)
        : [selectedTrackId],
    [completeSeparation, selectedLane, masterLanes, selectedTrackId],
  );

  // Bank pagination for > 5 total tracks so ZERO vertical scrolling ever occurs
  const totalBanks = Math.max(1, Math.ceil(laneTracks.length / MAX_STEMS_PER_BANK));
  const effectiveBank = Math.min(bankIndex, totalBanks - 1);

  // Keep focused lane visible in its bank automatically
  useEffect(() => {
    if (!selectedTrackId || selectedTrackId === 'master') return;
    const idx = laneTracks.findIndex((t) => t.id === selectedTrackId);
    if (idx >= 0) {
      const targetBank = Math.floor(idx / MAX_STEMS_PER_BANK);
      setBankIndex((prev) => (prev !== targetBank ? targetBank : prev));
    }
  }, [selectedTrackId, laneTracks]);

  const visibleStemLanes = useMemo(
    () =>
      laneTracks.slice(
        effectiveBank * MAX_STEMS_PER_BANK,
        (effectiveBank + 1) * MAX_STEMS_PER_BANK,
      ),
    [laneTracks, effectiveBank],
  );

  const isSingleTrack = laneTracks.length === 0;
  const needsStemSplit = laneTracks.filter((t) => t.type === 'stem').length < 3;
  const effectiveFocusId = guideDisplayId ?? selectedTrackId ?? 'master';
  const isMasterFocused =
    effectiveFocusId === 'master' || !laneTracks.some((t) => t.id === effectiveFocusId);

  const focusedAutoTrackId = isMasterFocused ? 'master' : effectiveFocusId;
  const focusedAutoTrack = isMasterFocused ? masterTrack : selectedLane;
  const focusedAutoParam = activeAutoParamByTrack[focusedAutoTrackId] || 'volume';
  const focusedAutoTargets = useMemo(
    () => buildTrackAutomationTargets(focusedAutoTrack),
    [focusedAutoTrack],
  );
  const focusedAutoTargetMeta =
    focusedAutoTargets.find((t) => t.param === focusedAutoParam) ?? focusedAutoTargets[0];

  const focusedAutoLane = useMemo<AutomationLane | null>(() => {
    const existing = automationLanes.find(
      (l) => l.trackId === focusedAutoTrackId && l.param === focusedAutoParam,
    );
    if (existing) return existing;
    if (!automationVisible) return null;
    return {
      id: `auto-${focusedAutoTrackId}-${focusedAutoParam}`,
      trackId: focusedAutoTrackId,
      param: focusedAutoParam,
      ...(focusedAutoTargetMeta?.deviceId ? { deviceId: focusedAutoTargetMeta.deviceId } : {}),
      ...(focusedAutoTargetMeta?.paramKey ? { paramKey: focusedAutoTargetMeta.paramKey } : {}),
      mode: focusedAutoTrack?.autoMode ?? 'read',
      visible: true,
      trimOffset: 0,
      trimDb: 0,
      points: [
        { id: 'pt-start', time: 0, value: 0.5 },
        { id: 'pt-end', time: totalDuration, value: 0.5 },
      ],
    };
  }, [
    automationLanes,
    focusedAutoTrackId,
    focusedAutoParam,
    focusedAutoTargetMeta?.deviceId,
    focusedAutoTargetMeta?.paramKey,
    focusedAutoTrack?.autoMode,
    automationVisible,
    totalDuration,
  ]);

  const handleSelectAutoTarget = useCallback(
    (trackId: string, target: AutomationTargetOption) => {
      const st = useDawStore.getState();
      let resolvedParam = target.param;
      let resolvedDeviceId = target.deviceId;
      const resolvedParamKey = target.paramKey;

      if (target.autoMountKind && !resolvedDeviceId) {
        const existingDev = st.tracks
          .find((t) => t.id === trackId)
          ?.devices?.find((d) => d.kind === target.autoMountKind);
        let devId = existingDev?.id;
        if (!devId) {
          st.addTrackDevice(trackId, target.autoMountKind);
          const fresh = useDawStore
            .getState()
            .tracks.find((t) => t.id === trackId)
            ?.devices?.find((d) => d.kind === target.autoMountKind);
          devId = fresh?.id;
        }
        if (devId && resolvedParamKey) {
          resolvedDeviceId = devId;
          resolvedParam = `device:${devId}:${resolvedParamKey}`;
        }
      }

      if (resolvedParam.startsWith('spatial:')) {
        const curTrack = useDawStore.getState().tracks.find((t) => t.id === trackId);
        if (curTrack && !curTrack.spatial?.enabled) {
          st.updateTrackSpatial(trackId, { enabled: true });
        }
      }

      setActiveAutoParamByTrack((prev) => ({ ...prev, [trackId]: resolvedParam }));
      const latest = useDawStore.getState();
      const exists = latest.automationLanes.some(
        (l) => l.trackId === trackId && l.param === resolvedParam,
      );
      if (!exists) {
        const track = latest.tracks.find((t) => t.id === trackId);
        upsertAutomationLane({
          id: `auto-${trackId}-${resolvedParam}`,
          trackId,
          param: resolvedParam,
          ...(resolvedDeviceId ? { deviceId: resolvedDeviceId } : {}),
          ...(resolvedParamKey ? { paramKey: resolvedParamKey } : {}),
          mode: track?.autoMode ?? 'read',
          visible: true,
          trimOffset: 0,
          trimDb: 0,
          points: [
            { id: 'pt-start', time: 0, value: 0.5 },
            { id: 'pt-end', time: Number(totalDuration.toFixed(2)), value: 0.5 },
          ],
        });
      }
    },
    [totalDuration, upsertAutomationLane],
  );

  // Seed default automation lane in store once user enables Automation
  const handleToggleAutomation = useCallback(() => {
    const next = !useDawStore.getState().automationVisible;
    setAutomationVisible(next);
    if (next) {
      setStageTool('select');
      const curLanes = useDawStore.getState().automationLanes;
      const exists = curLanes.some(
        (l) => l.trackId === focusedAutoTrackId && l.param === focusedAutoParam,
      );
      if (!exists) {
        upsertAutomationLane({
          id: `auto-${focusedAutoTrackId}-${focusedAutoParam}`,
          trackId: focusedAutoTrackId,
          param: focusedAutoParam,
          ...(focusedAutoTargetMeta?.deviceId ? { deviceId: focusedAutoTargetMeta.deviceId } : {}),
          ...(focusedAutoTargetMeta?.paramKey ? { paramKey: focusedAutoTargetMeta.paramKey } : {}),
          mode: focusedAutoTrack?.autoMode ?? 'read',
          visible: true,
          trimOffset: 0,
          trimDb: 0,
          points: [
            { id: 'pt-start', time: 0, value: 0.5 },
            { id: 'pt-end', time: Number(totalDuration.toFixed(2)), value: 0.5 },
          ],
        });
      }
    }
  }, [
    setAutomationVisible,
    focusedAutoTrackId,
    focusedAutoParam,
    focusedAutoTargetMeta?.deviceId,
    focusedAutoTargetMeta?.paramKey,
    focusedAutoTrack?.autoMode,
    totalDuration,
    upsertAutomationLane,
  ]);

  useEffect(() => {
    if (spectralMode === 'wave' && spectralDraft !== null) {
      setSpectralDraft(null);
    }
  }, [spectralMode, spectralDraft]);

  const handleClearSpectralDraft = useCallback(() => {
    dawEngine.stopAuditionBuffer();
    setSpectralDeltaAudition(false);
    setSpectralDraft(null);
  }, [setSpectralDeltaAudition]);

  const handleToggleSpectral = useCallback(() => {
    const nextMode: SpectralMode = spectralMode === 'wave' ? 'blend' : 'wave';
    setSpectralViewMode(nextMode);
    if (nextMode === 'wave') {
      dawEngine.stopAuditionBuffer();
      setSpectralDeltaAudition(false);
      setSpectralDraft(null);
    } else {
      setStageTool('select');
    }
  }, [spectralMode, setSpectralViewMode, setSpectralDeltaAudition]);

  const phaseGroupTracks = useMemo(() => {
    const withClips = laneTracks.filter((t) => t.clips.length > 0);
    const drumKeywords = ['drum', 'kick', 'snare', 'hat', 'perc', 'overhead', 'oh', 'room', 'tom', 'kit'];
    const drumTracks = withClips.filter((t) => {
      const low = `${t.stemType || ''} ${t.name || ''}`.toLowerCase();
      return t.type === 'sequencer' || drumKeywords.some((k) => low.includes(k));
    });
    if (drumTracks.length >= 2) return drumTracks;
    return withClips.length >= 2 ? withClips : [];
  }, [laneTracks]);

  useEffect(() => {
    setPhaseLockedGroupIds(phaseLocked ? phaseGroupTracks.map((t) => t.id) : []);
    return () => {
      setPhaseLockedGroupIds([]);
    };
  }, [phaseLocked, phaseGroupTracks]);

  const handleTogglePhaseLock = useCallback(() => {
    setPhaseLocked((prev) => {
      const next = !prev;
      toast.message(
        next
          ? `Phase-locked edit group active (${phaseGroupTracks.length} tracks)`
          : 'Phase-locked edit group released',
      );
      return next;
    });
  }, [phaseGroupTracks.length]);

  const handleAlignPhase = useCallback(async () => {
    if (isAligningPhase || phaseGroupTracks.length < 2) return;
    const refTrack =
      phaseGroupTracks.find((t) => t.id === effectiveFocusId) ??
      phaseGroupTracks.find((t) => `${t.stemType || ''} ${t.name || ''}`.toLowerCase().includes('drum')) ??
      phaseGroupTracks[0];
    const refClip = refTrack?.clips[0];
    if (!refTrack || !refClip) return;
    setIsAligningPhase(true);
    try {
      const refKey = `${refTrack.id}:${refClip.id}`;
      const sampleRate = dspHost.getTelemetry().sampleRate || 48000;
      let alignedCount = 0;
      let maxSamples = 0;
      let polarityFlips = 0;
      for (const tgtTrack of phaseGroupTracks) {
        if (tgtTrack.id === refTrack.id) continue;
        const tgtClip = tgtTrack.clips[0];
        if (!tgtClip) continue;
        const res = await dawEngine.alignPhase(refKey, `${tgtTrack.id}:${tgtClip.id}`, 0.05);
        if (res.invertPolarity) {
          updateTrackBus(tgtTrack.id, { polarity: !tgtTrack.bus?.polarity });
          polarityFlips += 1;
        }
        if (Math.abs(res.delaySamples) > 0) {
          const shiftSec = res.delaySamples / sampleRate;
          const nextStart = Math.max(0, Number((tgtClip.startTime - shiftSec).toFixed(5)));
          moveClip(tgtTrack.id, tgtClip.id, nextStart);
          maxSamples = Math.max(maxSamples, Math.abs(Math.round(res.delaySamples)));
        }
        alignedCount += 1;
      }
      toast.success(
        polarityFlips > 0
          ? `Phase aligned ${alignedCount} tracks to ${refTrack.name} (${maxSamples} smp, ${polarityFlips} Ø)`
          : `Phase aligned ${alignedCount} tracks to ${refTrack.name} (${maxSamples} smp)`,
      );
    } catch (err) {
      console.warn('[board] alignPhase failed', err);
      toast.error(sanitizeUiError(err, 'Phase alignment failed'));
    } finally {
      setIsAligningPhase(false);
    }
  }, [isAligningPhase, phaseGroupTracks, effectiveFocusId, updateTrackBus, moveClip]);

  const resolveSpectralDraft = useCallback((): { track: DAWTrack; clip: DAWTrack['clips'][number]; draft: SpectralDraft } | null => {
    const targetTrack =
      (spectralDraft ? tracks.find((t) => t.id === spectralDraft.trackId) : null) ??
      (isMasterFocused ? masterTrack : selectedLane) ??
      masterTrack;
    if (!targetTrack || targetTrack.clips.length === 0) return null;
    const targetClip =
      (spectralDraft ? targetTrack.clips.find((c) => c.id === spectralDraft.clipId) : null) ??
      targetTrack.clips[0];
    if (!targetClip) return null;

    if (spectralDraft && spectralDraft.trackId === targetTrack.id) {
      return { track: targetTrack, clip: targetClip, draft: spectralDraft };
    }
    if (selection && selection.end > selection.start + 0.05) {
      return {
        track: targetTrack,
        clip: targetClip,
        draft: {
          trackId: targetTrack.id,
          clipId: targetClip.id,
          tool: spectralTool,
          box: {
            startSec: selection.start,
            endSec: selection.end,
            lowHz: 250,
            highHz: 6000,
          },
        },
      };
    }
    return null;
  }, [spectralDraft, tracks, isMasterFocused, masterTrack, selectedLane, selection, spectralTool]);

  const handleSpectralAction = useCallback(
    async (mode: 'apply' | 'residual') => {
      if (spectralBusy) return;
      if (mode === 'residual' && spectralDeltaAudition) {
        dawEngine.stopAuditionBuffer();
        setSpectralDeltaAudition(false);
        return;
      }
      const resolved = resolveSpectralDraft();
      if (!resolved) {
        toast.info('Drag across the spectrogram to select a time and frequency region first');
        return;
      }
      setSpectralBusy(true);
      try {
        if (mode === 'residual') {
          setSpectralDeltaAudition(true);
        }
        await executeSpectralSurgery({
          trackId: resolved.track.id,
          clip: resolved.clip,
          draft: { ...resolved.draft, tool: spectralTool },
          gainDb: spectralGainDb,
          fftSize: spectralFftSize,
          combHarmonics,
          mode,
        });
        if (mode === 'apply') {
          dawEngine.stopAuditionBuffer();
          setSpectralDeltaAudition(false);
          setSpectralDraft(null);
          setSpectralRevision((r) => r + 1);
          toast.success(
            `Applied Spectral ${spectralTool.toUpperCase()} (${spectralGainDb > 0 ? '+' : ''}${spectralGainDb} dB)`,
          );
        } else {
          toast.message('Auditioning removed residual');
        }
      } catch (err) {
        if (mode === 'residual') setSpectralDeltaAudition(false);
        toast.error(sanitizeUiError(err, 'Spectral edit failed'));
      } finally {
        setSpectralBusy(false);
      }
    },
    [
      spectralBusy,
      spectralDeltaAudition,
      setSpectralDeltaAudition,
      resolveSpectralDraft,
      spectralTool,
      spectralGainDb,
      spectralFftSize,
      combHarmonics,
    ],
  );

  // Zoom viewport helpers
  const viewSpan = totalDuration / Math.max(1, laneViewport.zoomFactor);
  const viewStart = Math.max(0, Math.min(totalDuration - viewSpan, laneViewport.viewOffset * totalDuration));
  const viewEnd = Math.min(totalDuration, viewStart + viewSpan);

  const setZoomFactor = useCallback((nextZoom: number, anchorRatio = 0.5) => {
    setLaneViewport((prev) => {
      const clamped = Math.max(1, Math.min(8, Number(nextZoom.toFixed(2))));
      const prevSpan = 1 / Math.max(1, prev.zoomFactor);
      const nextSpan = 1 / clamped;
      const anchor = prev.viewOffset + anchorRatio * prevSpan;
      const nextOffset = Math.max(0, Math.min(Math.max(0, 1 - nextSpan), anchor - anchorRatio * nextSpan));
      return { zoomFactor: clamped, viewOffset: nextOffset };
    });
  }, []);

  const handleZoomWheel = useCallback(
    (deltaY: number, anchorRatio: number) => {
      const mult = deltaY < 0 ? 1.25 : 0.8;
      setZoomFactor(laneViewport.zoomFactor * mult, anchorRatio);
    },
    [laneViewport.zoomFactor, setZoomFactor],
  );

  const handleFocusDent = (take: Take, overlayTrack: DAWTrack | undefined) => {
    setIsVaultOpen(false);
    setMasterExpanded(true);
    const isAlreadySelectedOnMaster =
      activeExtractedTake?.id === take.id && isMasterFocused;
    setActiveExtractedTakeId(take.id);
    setSelection(null);
    selectTrack('master');
    clearNonMasterSolos();
    dawEngine.clearAuditionFilter();
    if (!overlayTrack) {
      void toggleTake(take.id);
    } else if (isAlreadySelectedOnMaster) {
      updateTrackMixer(overlayTrack.id, { muted: !overlayTrack.muted });
    }
  };

  const handleFocusMaster = () => {
    setIsVaultOpen(false);
    setMasterExpanded(true);
    selectTrack('master');
    clearNonMasterSolos();
    dawEngine.clearAuditionFilter();
    void dawEngine.switchToMaster();
  };

  const playExtractedTake = async (take: Take) => {
    setActiveExtractedTakeId(take.id);
    selectTrack('master');
    if (!take.url) return;
    let { start, end, overlayTrack } = getExtractedTakeInterval(take, overlays, totalDuration, drag);
    if (!overlayTrack) {
      await toggleTake(take.id);
      const stateAfter = useDawStore.getState();
      overlayTrack = stateAfter.tracks.find((t) => t.id === take.id && t.activeTakeId === take.id);
      const clipAfter = overlayTrack?.clips[0];
      if (clipAfter) {
        start = clipAfter.startTime;
        end = clipAfter.startTime + clipAfter.duration;
      }
    }
    setPlayhead(start, true);
    const currentOriginals = useDawStore.getState().originals;
    const originalEnabled = !isRangeCoveredByIntervals(currentOriginals, start, end);
    const isTakeColored = !overlayTrack || !overlayTrack.muted;
    const layerIds = [
      ...(originalEnabled ? ['master'] : []),
      ...(isTakeColored ? [take.id] : []),
    ];
    await dawEngine.auditionLayer(layerIds.length > 0 ? layerIds : ['master', take.id], start, end);
  };

  const isMasterPlaying =
    isPlaying && !playingTakeId && (selectedTrackId === 'master' || !tracks.some((t) => t.solo));
  const hasMasterLocalEdits = isMasterLocallyModified({ tracks, sectionEdits, duration, automationLanes });
  const originalMasterTake = takes.find((t) => t.task === 'text2music');
  const activeMasterBaseTake = takes.find(
    (t) => isMasterTargetTake(t) && isBase(t, tracks, takes),
  );
  const hasNonOriginalActiveTake = Boolean(
    originalMasterTake && activeMasterBaseTake && activeMasterBaseTake.id !== originalMasterTake.id,
  );
  const canRevertMaster = hasMasterLocalEdits || hasNonOriginalActiveTake;

  // Preserve Guide Owner hooks so tests/guide.test.tsx passes cleanly
  const guideView = {
    masterExpanded,
    isAddMenuOpen,
    isVaultOpen,
    guideDisplayId,
    guideTakeId,
  };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;
  const guideLanesRef = useRef({ tracks, takes });
  guideLanesRef.current = { tracks, takes };

  useGuideOwner({
    id: 'board',
    scope: guideProjectId ?? 'loading',
    handles: (step) =>
      step.owner === 'board' || ['E2', 'E3', 'E6', 'H1', 'I3'].includes(step.id),
    prepare: ({ step, bind }) => {
      const takeId = bind('take', activeExtractedTake?.id ?? allExtractedTakes[0]?.id);
      const isNativeStemLane = (t: DAWTrack) =>
        t.type === 'stem' && t.hasOriginalStem !== false && !t.id.startsWith('layer-');
      const canLaneMerge = (t: DAWTrack) =>
        !isNativeStemLane(t) ||
        Boolean(t.activeVersionTakeId && t.activeVersionTakeId !== 'ORG');
      const preferredLane =
        step.id === 'T6'
          ? (selectedTrackId !== 'master'
              ? tracks.find((track) => track.id === selectedTrackId && canLaneMerge(track))
              : undefined) ??
            tracks.find((track) => track.id !== 'master' && canLaneMerge(track))
          : (selectedTrackId !== 'master' && tracks.some((track) => track.id === selectedTrackId)
              ? tracks.find((track) => track.id === selectedTrackId)
              : undefined) ??
            tracks.find((track) => track.id !== 'master' && track.clips.length);
      const laneId = bind('lane', preferredLane?.id);
      const lane = tracks.find((track) => track.id === laneId);
      const patch: Partial<typeof guideView> = {
        isAddMenuOpen: step.id === 'E3',
        isVaultOpen: step.id === 'T1' && allExtractedTakes.length > 0,
      };
      if (['E2', 'T1', 'T2', 'T4', 'T7', 'T8', 'I9'].includes(step.id)) {
        patch.guideDisplayId = 'master';
        patch.masterExpanded = true;
      }
      if (['T1', 'T2', 'T4'].includes(step.id) && takeId) patch.guideTakeId = takeId;
      if (['T5', 'T6'].includes(step.id) && lane) patch.guideDisplayId = lane.id;
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          masterExpanded: setMasterExpanded,
          isAddMenuOpen: setIsAddMenuOpen,
          isVaultOpen: setIsVaultOpen,
          guideDisplayId: setGuideDisplayId,
          guideTakeId: setGuideTakeId,
        },
        patch,
      );
      if (['T1', 'T2', 'T4'].includes(step.id) && !takeId) {
        return {
          ...result,
          target: 'board.takes-status',
          description: 'AI edits appear here when they finish.',
        };
      }
      if (step.id === 'R5' && sculptMode !== 'curve') {
        return {
          ...result,
          target: 'board.waveform',
          description: 'Drag on the waveform to select or sculpt a range.',
        };
      }
      if (step.id === 'I9' && hasExtractedStems) {
        return {
          ...result,
          target: 'board.stems',
          focus: 'self',
          description: 'Your separated stems are here. Select one to work on it.',
        };
      }
      if (step.id === 'T5' && lane) {
        const layers = takes.filter(
          (take) =>
            isLayerTake(take) &&
            !take.is_active &&
            !take.provenance?.mergedInto &&
            (layerTrackName(take) ?? 'other') ===
              (lane.layerName || lane.name)
                .toLowerCase()
                .trim()
                .split(' ')
                .filter(Boolean)
                .join('_'),
        );
        if (!layers.length) {
          return {
            ...result,
            target: 'board.stems',
            focus: 'self',
            description: 'Generate a Layer take for this lane to reveal its layer controls.',
          };
        }
      }
      return {
        ...result,
        target: step.id === 'T1' ? 'board.take-display' : undefined,
        entity: ['T1', 'T2', 'T4'].includes(step.id)
          ? takeId
          : ['T5', 'T6'].includes(step.id)
            ? laneId
            : undefined,
        focus:
          step.id === 'H1'
            ? canUndo || canRedo
              ? 'button:not(:disabled)'
              : 'self'
            : step.id === 'T2'
              ? '[aria-label^="Original audio for Take"]'
              : undefined,
      };
    },
  });

  // Live neighbor geometry measurement of .c1-lane-wave-area relative to .c1-lanes-stack (0% hardcoding)
  const focusedTrackId = isMasterFocused ? 'master' : effectiveFocusId;
  const measureStackGeometry = useCallback(() => {
    const stackEl = lanesStackRef.current;
    if (!stackEl) return;
    const stackRect = stackEl.getBoundingClientRect();
    if (stackRect.width <= 0 || stackRect.height <= 0) return;

    const laneNodes = stackEl.querySelectorAll<HTMLElement>('.c1-track-lane[data-track-id]');
    const lanes: Array<{ trackId: string; top: number; bottom: number }> = [];
    let waveWidth = 0;
    let waveLeft = 0;
    let waveTop = 0;
    let focusedLaneTop = 0;
    let focusedLaneBottom = stackRect.height;

    laneNodes.forEach((laneEl, idx) => {
      const trackId = laneEl.getAttribute('data-track-id') || '';
      const waveEl = laneEl.querySelector<HTMLElement>('.c1-lane-wave-area') ?? laneEl;
      const waveRect = waveEl.getBoundingClientRect();
      const top = Math.max(0, waveRect.top - stackRect.top);
      const bottom = Math.max(top, waveRect.bottom - stackRect.top);
      lanes.push({ trackId, top, bottom });
      if (idx === 0) {
        waveWidth = waveRect.width;
        waveLeft = Math.max(0, waveRect.left - stackRect.left);
        waveTop = top;
      }
      if (trackId === focusedTrackId) {
        focusedLaneTop = top;
        focusedLaneBottom = bottom;
        waveWidth = waveRect.width;
        waveLeft = Math.max(0, waveRect.left - stackRect.left);
      }
    });

    setStackGeom((prev) => {
      if (
        Math.abs(prev.stackHeight - stackRect.height) < 0.5 &&
        Math.abs(prev.waveWidth - waveWidth) < 0.5 &&
        Math.abs(prev.waveLeft - waveLeft) < 0.5 &&
        Math.abs(prev.waveTop - waveTop) < 0.5 &&
        Math.abs(prev.focusedLaneTop - focusedLaneTop) < 0.5 &&
        Math.abs(prev.focusedLaneBottom - focusedLaneBottom) < 0.5 &&
        prev.lanes.length === lanes.length &&
        prev.lanes.every(
          (l, i) =>
            l.trackId === lanes[i].trackId &&
            Math.abs(l.top - lanes[i].top) < 0.5 &&
            Math.abs(l.bottom - lanes[i].bottom) < 0.5,
        )
      ) {
        return prev;
      }
      return {
        stackHeight: stackRect.height,
        waveWidth,
        waveLeft,
        waveTop,
        focusedLaneTop,
        focusedLaneBottom,
        lanes,
      };
    });
  }, [focusedTrackId]);

  const expandedTakesTrackId = useMemo(() => {
    if (masterTrack?.takeLanesExpanded) return 'master';
    const stem = visibleStemLanes.find((t) => t.takeLanesExpanded);
    return stem?.id ?? null;
  }, [masterTrack?.takeLanesExpanded, visibleStemLanes]);

  useEffect(() => {
    measureStackGeometry();
    const stackEl = lanesStackRef.current;
    if (!stackEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      measureStackGeometry();
    });
    ro.observe(stackEl);
    return () => ro.disconnect();
  }, [
    measureStackGeometry,
    visibleStemLanes.length,
    isSingleTrack,
    automationVisible,
    spectralMode,
    effectiveBank,
    masterExpanded,
    stageWidth,
    activeExtractedTake?.id,
    expandedTakesTrackId,
    wordStripVisible,
  ]);

  const safeTotalDuration = Math.max(totalDuration, 1);
  const overlayWidth = stackGeom.waveWidth;
  const focusedNeighborLayout = useMemo<NeighborLayout>(
    () => ({
      stackHeight: stackGeom.stackHeight,
      laneTop: stackGeom.focusedLaneTop,
      laneBottom: stackGeom.focusedLaneBottom,
    }),
    [stackGeom.stackHeight, stackGeom.focusedLaneTop, stackGeom.focusedLaneBottom],
  );
  const focusedPanBand = useMemo(
    () =>
      !isSingleTrack &&
      stackGeom.stackHeight > 0 &&
      stackGeom.focusedLaneBottom > stackGeom.focusedLaneTop
        ? {
            top: Math.max(0, stackGeom.focusedLaneTop - stackGeom.waveTop),
            height: Math.max(0, stackGeom.focusedLaneBottom - stackGeom.focusedLaneTop),
          }
        : null,
    [isSingleTrack, stackGeom.stackHeight, stackGeom.focusedLaneTop, stackGeom.focusedLaneBottom, stackGeom.waveTop],
  );

  const handleRangeChange = useCallback(
    (next: RatioRange) => {
      const minSpanSec = Math.min(0.2, safeTotalDuration * 0.25);
      const startSec = Number(
        Math.max(0, Math.min(safeTotalDuration - minSpanSec, next.start * safeTotalDuration)).toFixed(2),
      );
      const endSec = Number(
        Math.max(startSec + minSpanSec, Math.min(safeTotalDuration, next.end * safeTotalDuration)).toFixed(2),
      );
      setSelection({ start: startSec, end: endSec });
      if (useDawStore.getState().loop) {
        dawEngine.setLoop(true, startSec, endSec);
      }
    },
    [safeTotalDuration, setSelection],
  );

  const handleOverlayTap = useCallback(
    (clientX: number, clientY: number) => {
      const overlayEl = overlayLayerRef.current;
      const stackEl = lanesStackRef.current;
      if (!overlayEl) return;
      const rect = overlayEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = localXToRatio(clientX - rect.left, rect.width, laneViewport);
      const targetSec = Math.max(0, Math.min(safeTotalDuration, ratio * safeTotalDuration));
      setPlayhead(targetSec, true);

      let targetTrackId = focusedTrackId;
      if (stackEl && stackGeom.lanes.length > 0) {
        const stackRect = stackEl.getBoundingClientRect();
        const localY = clientY - stackRect.top;
        const hitLane = stackGeom.lanes.find(
          (lane) => localY >= lane.top && localY <= lane.bottom,
        );
        if (hitLane?.trackId) {
          targetTrackId = hitLane.trackId;
        }
      }

      if (targetTrackId === 'master') {
        selectTrack('master');
        clearNonMasterSolos();
        if (dawEngine.audition.auditionTrackId) {
          dawEngine.clearAuditionFilter();
        }
        void dawEngine.switchToMaster(targetSec);
      } else {
        selectTrack(targetTrackId);
        void dawEngine.auditionTrack(targetTrackId, targetSec);
      }
    },
    [laneViewport, safeTotalDuration, setPlayhead, focusedTrackId, stackGeom.lanes, selectTrack],
  );

  // Shared multi-track & single-track selection + loop geometry
  const span = Math.max(0.01, viewEnd - viewStart);
  const sharedSelection = useMemo(() => {
    if (!selection || selection.end <= selection.start + 0.05) return null;
    const leftPct = Math.max(0, Math.min(100, ((selection.start - viewStart) / span) * 100));
    const rightPct = Math.max(0, Math.min(100, ((selection.end - viewStart) / span) * 100));
    const widthPct = Math.max(0, rightPct - leftPct);
    if (widthPct <= 0.1) return null;
    const matchedSection = songScore?.sections.find(
      (s) => Math.abs(s.startSec - selection.start) < 1.2 && Math.abs(s.endSec - selection.end) < 1.2,
    );
    const rangeLabel = `${formatTimecode(selection.start, false)} – ${formatTimecode(selection.end, false)}`;
    const barLen = secondsPerBar(bpm, timeSignature);
    const bars = Math.max(1, Math.round((selection.end - selection.start) / Math.max(0.1, barLen)));
    return {
      leftPct,
      widthPct,
      tag: matchedSection ? `${matchedSection.label.toUpperCase()} · ${rangeLabel}` : rangeLabel,
      compactRange: `${formatTimecode(selection.start, false)}–${formatTimecode(selection.end, false)}`,
      barsText: `${bars} BAR${bars === 1 ? '' : 'S'}`,
    };
  }, [selection, viewStart, span, songScore, bpm, timeSignature]);

  const activeLoop = loop
    ? loopEnd > loopStart + 0.05
      ? { start: loopStart, end: loopEnd }
      : selection && selection.end > selection.start + 0.05
        ? selection
        : null
    : null;
  const loopOverlay = activeLoop
    ? {
        leftPct: Math.max(0, Math.min(100, ((activeLoop.start - viewStart) / span) * 100)),
        widthPct: Math.max(
          0,
          Math.min(100, ((activeLoop.end - activeLoop.start) / span) * 100),
        ),
      }
    : null;

  const masterHorizon =
    allExtractedTakes.length > 0 ? (
      <MasterHorizon
        audioUrl={masterTrack?.clips[0]?.url}
        totalDuration={totalDuration}
        segments={masterLayout.segments}
        lanes={masterExpanded ? masterLanes : []}
        selectedTrackId={selectedTrackId}
        highlighted={highlighted}
        allExtractedTakes={allExtractedTakes}
        overlays={overlays}
        drag={drag}
        activeExtractedTakeId={activeExtractedTake?.id ?? null}
        onFocusMaster={handleFocusMaster}
        onFocusDent={handleFocusDent}
      />
    ) : null;

  const [liveSampleRate, setLiveSampleRate] = useState<number>(
    () => dspHost.getTelemetry().sampleRate || 0,
  );
  useEffect(() => {
    const current = dspHost.getTelemetry().sampleRate;
    if (current > 0) {
      setLiveSampleRate(current);
      return;
    }
    let settled = false;
    let unsub: (() => void) | null = null;
    unsub = dspHost.subscribeTelemetry((frame) => {
      if (frame.sampleRate > 0) {
        setLiveSampleRate(frame.sampleRate);
        settled = true;
        unsub?.();
        unsub = null;
      }
    });
    if (settled) {
      unsub?.();
      return;
    }
    return () => {
      unsub?.();
    };
  }, []);
  const sampleRateLabel =
    liveSampleRate > 0
      ? ` · ${(liveSampleRate / 1000).toFixed(liveSampleRate % 1000 === 0 ? 0 : 1)}kHz`
      : '';
  const activeAutoNodes = focusedAutoLane?.points.length ?? 0;
  const activeTrackLabel = isMasterFocused
    ? 'MST'
    : (selectedLane?.name ?? 'TRK').slice(0, 3).toUpperCase();

  const vocalTrack = useMemo(
    () => resolveVocalTrack(tracks, selectedTrackId),
    [tracks, selectedTrackId],
  );
  const allWordSpans = useMemo(
    () => extractWordSpans(lyricsAlignment, totalDuration),
    [lyricsAlignment, totalDuration],
  );
  const visibleWordSpans = useMemo(() => {
    if (!wordStripVisible || allWordSpans.length === 0) return [];
    const span = Math.max(0.05, viewEnd - viewStart);
    const inView = allWordSpans.filter((w) => w.endSec >= viewStart && w.startSec <= viewEnd);
    // Keep non-overlapping crisp chips (min 5% spacing) so words never collide or overflow
    const picked: WordSpan[] = [];
    let lastLeftPct = -10;
    for (const w of inView) {
      const leftPct = ((w.startSec - viewStart) / span) * 100;
      if (leftPct - lastLeftPct >= 6.5 && leftPct >= 0 && leftPct <= 94) {
        picked.push(w);
        lastLeftPct = leftPct;
      }
    }
    return picked;
  }, [wordStripVisible, allWordSpans, viewStart, viewEnd]);

  const focusedPitchDevice = (focusedAutoTrack?.devices ?? []).find((d) => d.kind === 'pitch');
  const vocalTuneActive = Boolean(
    focusedPitchDevice &&
      focusedPitchDevice.enabled &&
      !focusedPitchDevice.bypassed &&
      Boolean(focusedPitchDevice.params?.scaleLock),
  );
  const focusedAbMatchActive = Boolean(abMatchByTrack[focusedAutoTrackId]);
  const focusedAutoPassMode = useTrackAutoPassMode(focusedAutoTrackId);
  const focusedTrimDb = Number.isFinite(focusedAutoLane?.trimDb)
    ? Number(focusedAutoLane!.trimDb)
    : Number(((focusedAutoLane?.trimOffset ?? 0) * 24).toFixed(1));
  const focusedTrimLabel = focusedAutoTargetMeta?.isDb
    ? `${focusedTrimDb >= 0 ? '+' : ''}${focusedTrimDb.toFixed(1)}dB`
    : `${focusedTrimDb >= 0 ? '+' : ''}${Math.round((focusedTrimDb / 24) * 100)}%`;

  // Subscribe to retrospective audio logger + knob/parameter automation gesture ring buffer
  useEffect(() => {
    const unsubAudio = audioLogger.subscribe((sec) => {
      setRetroAudioSec((prev) => (prev === sec ? prev : sec));
    });
    const unsubGestures = subscribeRetrospectiveGestures((count) => {
      setRetroGestureCount((prev) => (prev === count ? prev : count));
    });
    return () => {
      unsubAudio();
      unsubGestures();
    };
  }, []);

  // Capture user mixer, bus, spatial & device parameter moves into the bounded retrospective gesture ring
  useEffect(() => {
    const BUS_KEYS = ['width', 'trimDb', 'hpfHz', 'sendA', 'sendB'] as const;
    const SPATIAL_KEYS = ['azimuth', 'elevation', 'distance', 'roomSize', 'spread'] as const;
    return useDawStore.subscribe((state, prev) => {
      if (isCommittingRetroRef.current) return;
      if (state.tracks === prev.tracks || state.tracks.length !== prev.tracks.length) return;
      if (state.past !== prev.past || state.future !== prev.future) return;

      const tSec = dspHost.isPlaying() ? dspHost.getPlayhead() : state.playhead;
      const nowMs = Date.now();
      for (let i = 0; i < state.tracks.length; i++) {
        const cur = state.tracks[i];
        const old = prev.tracks[i];
        if (!cur || !old || cur.id !== old.id || cur === old) continue;

        const curVol = cur.mixer?.volume ?? cur.volume ?? 1;
        const oldVol = old.mixer?.volume ?? old.volume ?? 1;
        if (Math.abs(curVol - oldVol) > 1e-4) {
          recordAutomationGesture({
            trackId: cur.id,
            param: 'volume',
            valueNorm: volumeToAutomationNorm(curVol),
            timeSec: tSec,
            wallMs: nowMs,
          });
        }

        const curPan = cur.mixer?.pan ?? cur.pan ?? 0;
        const oldPan = old.mixer?.pan ?? old.pan ?? 0;
        if (Math.abs(curPan - oldPan) > 1e-4) {
          recordAutomationGesture({
            trackId: cur.id,
            param: 'pan',
            valueNorm: automationValueToNorm('pan', curPan),
            timeSec: tSec,
            wallMs: nowMs,
          });
        }

        if (cur.bus && old.bus && cur.bus !== old.bus) {
          for (const key of BUS_KEYS) {
            const cv = cur.bus[key];
            const ov = old.bus[key];
            if (typeof cv === 'number' && typeof ov === 'number' && Math.abs(cv - ov) > 1e-4) {
              recordAutomationGesture({
                trackId: cur.id,
                param: key,
                valueNorm: automationValueToNorm(key, cv),
                timeSec: tSec,
                wallMs: nowMs,
              });
            }
          }
        }

        if (cur.spatial && old.spatial && cur.spatial !== old.spatial) {
          for (const key of SPATIAL_KEYS) {
            const cv = cur.spatial[key];
            const ov = old.spatial[key];
            if (typeof cv === 'number' && typeof ov === 'number' && Math.abs(cv - ov) > 1e-4) {
              recordAutomationGesture({
                trackId: cur.id,
                param: `spatial:${key}`,
                paramKey: key,
                valueNorm: normalizeDeviceParam('spatial', key, cv),
                timeSec: tSec,
                wallMs: nowMs,
              });
            }
          }
        }

        const curDevs = cur.devices ?? [];
        const oldDevs = old.devices ?? [];
        if (curDevs !== oldDevs && curDevs.length === oldDevs.length) {
          for (let d = 0; d < curDevs.length; d++) {
            const cd = curDevs[d];
            const od = oldDevs[d];
            if (!cd || !od || cd.id !== od.id || cd.params === od.params) continue;
            for (const [k, rawVal] of Object.entries(cd.params ?? {})) {
              if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) continue;
              const prevVal = od.params?.[k];
              if (typeof prevVal !== 'number' || Math.abs(rawVal - prevVal) <= 1e-4) continue;
              const spec =
                cd.kind === 'wclap' ? resolveWclapParamDescriptor(cd.pluginId, k) : null;
              const pKey = spec ? String(spec.id) : k;
              if (!isDeviceParamAutomatable(cd.kind, pKey)) continue;
              recordAutomationGesture({
                trackId: cur.id,
                param: `device:${cd.id}:${pKey}`,
                deviceId: cd.id,
                paramKey: pKey,
                valueNorm: normalizeDeviceParam(cd.kind, pKey, rawVal, cd.pluginId),
                timeSec: tSec,
                wallMs: nowMs,
              });
            }
          }
        }
      }
    });
  }, []);

  const commitCapturedAutomationGestures = useCallback(
    (preferredTrackId?: string): { capturedPoints: number; laneCount: number } => {
      const st = useDawStore.getState();
      const targetId = preferredTrackId || focusedAutoTrackId;
      const trackSummary = getRetrospectiveGestureSummary(targetId);
      const scopeTrackId = trackSummary.count > 0 ? targetId : undefined;
      const built = buildRetrospectiveAutomationLanes({
        trackId: scopeTrackId,
        existingLanes: st.automationLanes,
        tracks: st.tracks,
        totalDuration,
      });
      if (built.lanes.length === 0) {
        return { capturedPoints: 0, laneCount: 0 };
      }
      isCommittingRetroRef.current = true;
      try {
        st.pushHistory();
        for (const lane of built.lanes) {
          st.upsertAutomationLane(lane);
          const tr = st.tracks.find((t) => t.id === lane.trackId);
          const dev = lane.deviceId
            ? tr?.devices?.find((d) => d.id === lane.deviceId)
            : undefined;
          dawEngine.setAutomationLane(lane, dev?.kind, dev?.pluginId);
        }
        st.setAutomationVisible(true);
        const firstLane = built.lanes[0];
        if (firstLane) {
          setActiveAutoParamByTrack((prev) => ({
            ...prev,
            [firstLane.trackId]: firstLane.param,
          }));
        }
        clearRetrospectiveGestures(scopeTrackId);
      } finally {
        isCommittingRetroRef.current = false;
      }
      return { capturedPoints: built.capturedPoints, laneCount: built.lanes.length };
    },
    [focusedAutoTrackId, totalDuration],
  );

  // Sync header .c1-retro-btn clicks so header capture ALSO commits buffered knob/parameter gestures
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onHeaderRetroClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const btn = target?.closest?.('header .c1-retro-btn');
      if (!btn) return;
      const summary = getRetrospectiveGestureSummary();
      if (summary.count <= 0) return;
      const committed = commitCapturedAutomationGestures(focusedAutoTrackId);
      if (committed.capturedPoints > 0) {
        toast.success(
          `Captured ${committed.capturedPoints} automation point${committed.capturedPoints === 1 ? '' : 's'} (${committed.laneCount} lane${committed.laneCount === 1 ? '' : 's'})`,
        );
      }
    };
    document.addEventListener('click', onHeaderRetroClick, true);
    return () => {
      document.removeEventListener('click', onHeaderRetroClick, true);
    };
  }, [commitCapturedAutomationGestures, focusedAutoTrackId]);

  const handleRetrospectiveCapture = useCallback(async () => {
    if (isCapturingRetro) return;
    setIsCapturingRetro(true);
    try {
      const st = useDawStore.getState();
      const armed = st.tracks.find((t) => t.id !== 'master' && Boolean(t.armed ?? t.recordArmed));
      const selected = st.tracks.find((t) => t.id === st.selectedTrackId && t.id !== 'master');
      const audioTarget =
        armed ?? selected ?? st.tracks.find((t) => t.id !== 'master') ?? st.tracks[0];
      const [capturedAudio, capturedAuto] = await Promise.all([
        dawEngine.commitRetrospectiveAudio(audioTarget?.id, 60),
        Promise.resolve(commitCapturedAutomationGestures(focusedAutoTrackId)),
      ]);
      const parts: string[] = [];
      if (capturedAudio) {
        const secs =
          capturedAudio.duration >= 10
            ? Math.round(capturedAudio.duration)
            : Number(capturedAudio.duration.toFixed(1));
        parts.push(`${secs}s audio`);
      }
      if (capturedAuto.capturedPoints > 0) {
        parts.push(
          `${capturedAuto.capturedPoints} automation point${capturedAuto.capturedPoints === 1 ? '' : 's'}`,
        );
      }
      if (parts.length > 0) {
        toast.success(`Captured ${parts.join(' + ')}`);
      } else {
        toast.info('No recent live audio or parameter gestures to capture yet');
      }
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not capture recent audio or automation'));
    } finally {
      setIsCapturingRetro(false);
    }
  }, [isCapturingRetro, commitCapturedAutomationGestures, focusedAutoTrackId]);

  const applyFocusedTrimDb = useCallback(
    (nextRawDb: number) => {
      const clamped = Math.max(-24, Math.min(24, Number(nextRawDb.toFixed(1))));
      const st = useDawStore.getState();
      const exists = st.automationLanes.some(
        (l) => l.trackId === focusedAutoTrackId && l.param === focusedAutoParam,
      );
      if (!exists) {
        const baseNorm = focusedAutoTrack
          ? readTrackParamNorm(focusedAutoTrack, focusedAutoParam)
          : 0.5;
        st.upsertAutomationLane({
          id: `auto-${focusedAutoTrackId}-${focusedAutoParam}`,
          trackId: focusedAutoTrackId,
          param: focusedAutoParam,
          ...(focusedAutoTargetMeta?.deviceId ? { deviceId: focusedAutoTargetMeta.deviceId } : {}),
          ...(focusedAutoTargetMeta?.paramKey ? { paramKey: focusedAutoTargetMeta.paramKey } : {}),
          mode: focusedAutoTrack?.autoMode ?? 'read',
          visible: true,
          trimOffset: Number((clamped / 24).toFixed(4)),
          trimDb: clamped,
          points: [
            { id: 'pt-start', time: 0, value: baseNorm },
            { id: 'pt-end', time: Number(totalDuration.toFixed(2)), value: baseNorm },
          ],
        });
        return;
      }
      st.trimAutomationLane(focusedAutoTrackId, focusedAutoParam, clamped);
    },
    [
      focusedAutoTrackId,
      focusedAutoParam,
      focusedAutoTrack,
      focusedAutoTargetMeta?.deviceId,
      focusedAutoTargetMeta?.paramKey,
      totalDuration,
    ],
  );

  const startBoardTrimDrag = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const startY = e.clientY;
      const originDb = focusedTrimDb;
      const onMove = (ev: PointerEvent) => {
        applyFocusedTrimDb(originDb + (startY - ev.clientY) * 0.25);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [focusedTrimDb, applyFocusedTrimDb],
  );

  const handleToggleVocalTune = useCallback(() => {
    const targetId = focusedAutoTrackId;
    const enabled = toggleTrackVocalTune(targetId);
    if (enabled) {
      useDawStore.getState().setActiveWorkbenchTab('fx');
      onOpenTool?.('dsp');
    }
    toast.success(enabled ? 'Vocal Tune enabled' : 'Vocal Tune bypassed');
  }, [focusedAutoTrackId, onOpenTool]);

  const handleSplitSelection = useCallback(() => {
    const st = useDawStore.getState();
    const sel = st.selection;
    if (!sel || sel.end <= sel.start + 0.05) return;
    const locked = getPhaseLockedGroupIds();
    const targetIds = locked.includes(focusedAutoTrackId) ? locked : [focusedAutoTrackId];
    let cuts = 0;
    for (const tid of targetIds) {
      if (st.splitClipAt(tid, null, sel.end)) cuts += 1;
      if (st.splitClipAt(tid, null, sel.start)) cuts += 1;
    }
    if (cuts > 0) {
      toast.success(`Split clips at selection edges (${cuts} cut${cuts === 1 ? '' : 's'})`);
    } else {
      toast.info('No clip spans the selection edges');
    }
  }, [focusedAutoTrackId]);

  const handleReverseSelection = useCallback(() => {
    const st = useDawStore.getState();
    const sel = st.selection;
    const tr = st.tracks.find((t) => t.id === focusedAutoTrackId);
    if (!sel || !tr) return;
    const overlapping = tr.clips.filter(
      (c) => c.startTime < sel.end - 0.01 && c.startTime + c.duration > sel.start + 0.01,
    );
    if (overlapping.length === 0) {
      toast.info('No audio clip inside selection to reverse');
      return;
    }
    const nextReversed = !overlapping.every((c) => Boolean(c.reversed));
    st.pushHistory();
    for (const clip of overlapping) {
      st.updateClip(tr.id, clip.id, { reversed: nextReversed });
    }
    toast.success(
      nextReversed
        ? `Reversed ${overlapping.length} clip${overlapping.length === 1 ? '' : 's'} on ${tr.name}`
        : `Restored forward playback on ${tr.name}`,
    );
  }, [focusedAutoTrackId]);

  const handleToggleMatchRef = useCallback(() => {
    const next = !abMatchByTrack[focusedAutoTrackId];
    dawEngine.setTrackAbMatch(focusedAutoTrackId, next);
    setAbMatchByTrack((prev) => ({ ...prev, [focusedAutoTrackId]: next }));
    toast.success(next ? 'Match Reference ON' : 'Match Reference OFF');
  }, [abMatchByTrack, focusedAutoTrackId]);

  const handleRepaintSelection = useCallback(() => {
    if (onEditSection) {
      onEditSection();
      return;
    }
    useDawStore.getState().setActiveRightTab('create');
    onOpenTool?.('studio', 'edit');
  }, [onEditSection, onOpenTool]);

  const handleAddLayerSelection = useCallback(() => {
    useDawStore.getState().setActiveRightTab('create');
    onOpenTool?.('studio', 'lego');
  }, [onOpenTool]);

  const handleExtractSelectionToMidi = useCallback(async () => {
    if (isExtractingMidi) return;
    const st = useDawStore.getState();
    const sel = st.selection;
    if (!sel || sel.end <= sel.start + 0.05) return;

    const sourceTrack =
      st.tracks.find(
        (t) =>
          t.id === focusedAutoTrackId &&
          t.clips.some((c) => c.startTime < sel.end && c.startTime + c.duration > sel.start),
      ) ??
      st.tracks.find(
        (t) =>
          t.id === 'master' &&
          t.clips.some((c) => c.startTime < sel.end && c.startTime + c.duration > sel.start),
      ) ??
      st.tracks.find((t) => t.clips.length > 0);
    const sourceClip =
      sourceTrack?.clips.find((c) => c.startTime < sel.end && c.startTime + c.duration > sel.start) ??
      sourceTrack?.clips[0];
    if (!sourceTrack || !sourceClip) {
      toast.info('No audio clip available in selection for note extraction');
      return;
    }

    setIsExtractingMidi(true);
    try {
      let fullBuf =
        sourceClip.buffer ?? dawEngine.getClipAudioBuffer(sourceTrack.id, sourceClip.id);
      if (!fullBuf && sourceClip.url) {
        fullBuf =
          getCachedDecodedAudioBuffer(sourceClip.url) ??
          (await getDecodedAudioBuffer(sourceClip.url, 'high'));
      }
      if (!fullBuf || fullBuf.length === 0) {
        toast.error('Audio clip is still loading — try again in a moment');
        return;
      }

      const sr = fullBuf.sampleRate || 48000;
      const clipOffset = Math.max(0, sourceClip.offset || 0);
      const localStartSec = Math.max(0, sel.start - sourceClip.startTime);
      const localEndSec = Math.min(sourceClip.duration, sel.end - sourceClip.startTime);
      const startSample = Math.max(0, Math.min(fullBuf.length - 1, Math.floor((clipOffset + localStartSec) * sr)));
      const endSample = Math.max(startSample + 1, Math.min(fullBuf.length, Math.ceil((clipOffset + localEndSec) * sr)));
      const srcL = fullBuf.getChannelData(0);
      const srcR = fullBuf.numberOfChannels > 1 ? fullBuf.getChannelData(1) : srcL;
      const slicedBuf = createStereoAudioBuffer(
        srcL.subarray(startSample, endSample),
        srcR.subarray(startSample, endSample),
        sr,
      );

      const instrumentHint = sourceTrack.stemType || sourceTrack.instrumentKind;
      const { notes } = await transcribePolyphonicOnnx(
        slicedBuf,
        st.bpm || 120,
        instrumentHint ? { instrument: instrumentHint } : undefined,
      );

      if (notes.length === 0) {
        toast.info('No pitched notes detected in selection');
        return;
      }

      const stepsPerSec = ((st.bpm || 120) / 60) * 4;
      const offsetSteps = sel.start * stepsPerSec;
      const positionedNotes = notes.slice(0, 128).map((n, idx) => ({
        ...n,
        id: `sel-midi-${Date.now().toString(36)}-${idx}`,
        startTime: Number((n.startTime + offsetSteps).toFixed(2)),
      }));

      const latest = useDawStore.getState();
      latest.pushHistory();
      let targetMidi = latest.tracks.find((t) => t.type === 'pianoroll' || t.instrumentKind === 'keys');
      if (!targetMidi) {
        targetMidi = latest.addInstrumentTrack('keys', `${sourceTrack.name} MIDI`);
      }
      const targetMidiId = targetMidi.id;
      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) => {
          if (t.id !== targetMidiId) return t;
          const nextNotes = [...(t.pianoRollNotes ?? t.midiNotes ?? []), ...positionedNotes];
          return {
            ...t,
            isWip: true,
            mounted: true,
            muted: false,
            mixer: t.mixer ? { ...t.mixer, muted: false } : undefined,
            pianoRollNotes: nextNotes,
            midiNotes: nextNotes,
          };
        }),
      }));
      const updatedMidi = useDawStore.getState().tracks.find((t) => t.id === targetMidiId);
      if (updatedMidi) {
        dawEngine.scheduleTrack(updatedMidi);
        dawEngine.updateTrackMixer(targetMidiId, updatedMidi.mixer);
      }
      selectTrack(targetMidiId);
      useDawStore.getState().setActiveWorkbenchTab('instruments');
      onOpenTool?.('keys');
      toast.success(`Extracted ${positionedNotes.length} notes to ${targetMidi.name}`);
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not extract notes from selection'));
    } finally {
      setIsExtractingMidi(false);
    }
  }, [isExtractingMidi, focusedAutoTrackId, selectTrack, onOpenTool]);

  const handleWordPresetClick = useCallback(
    (word: WordSpan, preset: (typeof WORD_FX_PRESETS)[number]['id']) => {
      const targetId = vocalTrack?.id ?? focusedAutoTrackId;
      const targetTrack = tracks.find((t) => t.id === targetId);
      applyWordFxThrow({
        trackId: targetId,
        word: word.word,
        startSec: word.startSec,
        endSec: word.endSec,
        preset,
        clipId: targetTrack?.clips[0]?.id,
      });
      setActiveWordSpan(null);
      const spec = WORD_FX_PRESETS.find((p) => p.id === preset);
      toast.success(`${spec?.label ?? preset} added on "${word.word}"`);
    },
    [vocalTrack?.id, focusedAutoTrackId, tracks],
  );

  const handleWordRepaintClick = useCallback(
    (word: WordSpan) => {
      selectWordForRepaint(word, totalDuration, () => onEditSection?.());
      setActiveWordSpan(null);
      toast.message(`Selected "${word.word}" for repaint`);
    },
    [totalDuration, onEditSection],
  );

  const showManualRange = Boolean(
    isManualSelection && !activeExtractedTake && selection && selection.end > selection.start + 0.05,
  );
  const showLiftedHud = Boolean(
    (isMasterFocused && activeExtractedTake) ||
      (isManualSelection && selection && selection.end > selection.start),
  );
  const overlayLayerStyle =
    stackGeom.waveWidth > 0
      ? ({ left: `${stackGeom.waveLeft}px`, top: `${stackGeom.waveTop}px` } as React.CSSProperties)
      : undefined;
  const hudAnchorStyle =
    stackGeom.waveWidth > 0
      ? ({ left: `${stackGeom.waveLeft}px` } as React.CSSProperties)
      : undefined;
  const selectionTagStyle = sharedSelection
    ? overlayWidth > 0
      ? ({
          left: `${Math.max(4, Math.min(Math.max(4, overlayWidth - 148), (sharedSelection.leftPct / 100) * overlayWidth + 5))}px`,
        } as React.CSSProperties)
      : ({ left: `${sharedSelection.leftPct}%` } as React.CSSProperties)
    : undefined;

  const isSpectralActive = spectralMode !== 'wave';
  const activeSpectralToolMeta = SPECTRAL_TOOLS.find((t) => t.id === spectralTool) ?? SPECTRAL_TOOLS[0];
  const isTakesFocusMode = expandedTakesTrackId !== null;
  const isMobileAutoFocus = isMobileViewport && !isSingleTrack && !isSpectralActive && automationVisible;
  const showMobileTrackBar = !isSingleTrack && (isSpectralActive || isTakesFocusMode || isMobileAutoFocus);
  const collapseNeighborsForTakes =
    isMobileViewport && !isSingleTrack && !isSpectralActive && isTakesFocusMode;
  const showMasterStage = !collapseNeighborsForTakes || expandedTakesTrackId === 'master';
  const renderedStemLanes = collapseNeighborsForTakes
    ? visibleStemLanes.filter((t) => t.id === expandedTakesTrackId)
    : visibleStemLanes;
  const activeMobileBarTrackId = isSpectralActive || isMobileAutoFocus
    ? isMasterFocused
      ? 'master'
      : effectiveFocusId
    : (expandedTakesTrackId ?? (isMasterFocused ? 'master' : effectiveFocusId));

  const hasLaneLayerTakes = useCallback(
    (track: DAWTrack | undefined): boolean => {
      if (!track) return false;
      const slug = (track.layerName || track.name || '')
        .trim()
        .toLowerCase()
        .split(' ')
        .filter(Boolean)
        .join('_');
      return takes.some(
        (t) =>
          isLayerTake(t) &&
          !t.provenance?.mergedInto &&
          !t.is_active &&
          (layerTrackName(t) ?? 'other') === slug,
      );
    },
    [takes],
  );

  const handleMobileBarTrackClick = useCallback(
    (targetId: string) => {
      selectTrack(targetId);
      if (!isSpectralActive && expandedTakesTrackId && expandedTakesTrackId !== targetId) {
        toggleTakeLanes(expandedTakesTrackId);
        const targetTrack =
          targetId === 'master'
            ? masterTrack
            : visibleStemLanes.find((t) => t.id === targetId);
        if (targetTrack && !targetTrack.takeLanesExpanded) {
          const hasLanes =
            targetId === 'master'
              ? masterRemixTakes.length > 0 || (targetTrack.takeLanes?.length ?? 0) > 1
              : (targetTrack.takeLanes?.length ?? 0) > 1 || hasLaneLayerTakes(targetTrack);
          if (hasLanes) {
            toggleTakeLanes(targetId);
          }
        }
      }
    },
    [
      selectTrack,
      isSpectralActive,
      expandedTakesTrackId,
      toggleTakeLanes,
      masterTrack,
      visibleStemLanes,
      masterRemixTakes.length,
      hasLaneLayerTakes,
    ],
  );

  const focusedCanToggleTakeComp = useMemo(() => {
    if (isMasterFocused) {
      return masterRemixTakes.length > 0 || (masterTrack?.takeLanes?.length ?? 0) > 1;
    }
    return (selectedLane?.takeLanes?.length ?? 0) > 1 || hasLaneLayerTakes(selectedLane);
  }, [
    isMasterFocused,
    masterRemixTakes.length,
    masterTrack?.takeLanes?.length,
    selectedLane,
    hasLaneLayerTakes,
  ]);

  const wordDockStemId =
    !isSingleTrack && vocalTrack && renderedStemLanes.some((t) => t.id === vocalTrack.id)
      ? vocalTrack.id
      : null;

  const renderWordAutoStrip = () => (
    <div
      className="c1-word-auto-strip"
      role="toolbar"
      aria-label="Word-synced vocal automation"
      style={
        {
          '--word-pad-left': !isSingleTrack && stackGeom.waveLeft > 0 ? `${stackGeom.waveLeft}px` : '0px',
        } as React.CSSProperties
      }
      onClick={(e) => e.stopPropagation()}
    >
      <div className="c1-word-auto-track">
        {activeWordSpan ? (
          <div className="c1-word-auto-actions">
            <span className="c1-word-auto-label">
              &ldquo;{activeWordSpan.word}&rdquo;
            </span>
            {WORD_FX_PRESETS.map((p) => (
              <Tooltip key={p.id} title={p.label} description={p.description}>
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  onClick={() => handleWordPresetClick(activeWordSpan, p.id)}
                >
                  {p.label}
                </button>
              </Tooltip>
            ))}
            <Tooltip
              title="Repaint Word"
              description="Select ±150 ms around this word and route to AI Edit repaint"
            >
              <button
                type="button"
                className="c1-btn c1-btn-xs c1-btn-cyan"
                onClick={() => handleWordRepaintClick(activeWordSpan)}
              >
                <Sparkles size={10} />
                <span>Repaint</span>
              </button>
            </Tooltip>
            <button
              type="button"
              className="c1-btn c1-btn-xs"
              aria-label="Cancel word action"
              onClick={() => setActiveWordSpan(null)}
            >
              <X size={10} />
            </button>
          </div>
        ) : (
          visibleWordSpans.map((w) => {
            const leftPct = ((w.startSec - viewStart) / Math.max(0.05, viewEnd - viewStart)) * 100;
            return (
              <button
                key={w.id}
                type="button"
                className="c1-btn c1-btn-xs c1-word-chip"
                style={{ left: `${leftPct}%` }}
                onClick={() => setActiveWordSpan(w)}
              >
                {w.word}
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  return (
    <div
      ref={stageRef}
      className={`c1-board-stage ${isSpectralActive ? 'is-spectral' : ''} ${isMobileAutoFocus ? 'is-auto-mobile' : ''}`}
      data-guide="board.stems"
    >
      {/* MOBILE TOP TRACK SWITCHER (44px — Collapses Neighbor Lanes for Spectral OR Expanded TAKES) */}
      {showMobileTrackBar && (
        <div
          className="c1-spec-track-bar c1-mobile-only"
          role="tablist"
          aria-label={isSpectralActive ? 'Select track for spectrogram' : 'Select track for takes'}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeMobileBarTrackId === 'master'}
            className={`c1-spec-track-btn ${activeMobileBarTrackId === 'master' ? 'is-active' : ''}`}
            onClick={() => handleMobileBarTrackClick('master')}
          >
            MST
          </button>
          {visibleStemLanes.map((tk) => {
            const active = activeMobileBarTrackId === tk.id;
            return (
              <button
                key={tk.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`c1-spec-track-btn ${active ? 'is-active' : ''}`}
                onClick={() => handleMobileBarTrackClick(tk.id)}
              >
                {shortTrackBadge(tk)}
              </button>
            );
          })}
        </div>
      )}

      {/* MOBILE COMPACT 1-ROW SPECTRAL HUD (44px — BLEND | Tool | Δ Hear | ✓ Apply) */}
      {isSpectralActive && (
        <div
          className="c1-spectral-hud-mobile c1-mobile-only"
          role="toolbar"
          aria-label="Mobile spectral controls"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="c1-btn c1-btn-sm c1-btn-cyan"
            aria-label={`Spectrogram view ${spectralMode}`}
            onClick={() => setSpectralViewMode(spectralMode === 'blend' ? 'spec' : 'blend')}
          >
            {spectralMode === 'spec' ? 'SPEC' : 'BLEND'}
          </button>

          <button
            ref={spectralToolBtnRef}
            type="button"
            className="c1-btn c1-btn-sm c1-btn-green"
            aria-label={`Spectral tool ${activeSpectralToolMeta.title}`}
            aria-haspopup="menu"
            aria-expanded={isSpectralToolOpen}
            onClick={() => setIsSpectralToolOpen((prev) => !prev)}
          >
            {activeSpectralToolMeta.label} {spectralGainDb > 0 ? '+' : ''}
            {Math.round(spectralGainDb)}
          </button>

          <button
            type="button"
            className={`c1-btn c1-btn-sm ${spectralDeltaAudition ? 'c1-btn-amber' : ''}`}
            aria-label="Audition removed spectral residual"
            aria-pressed={spectralDeltaAudition}
            disabled={spectralBusy}
            onClick={() => void handleSpectralAction('residual')}
          >
            Δ Hear
          </button>

          <button
            type="button"
            className="c1-btn c1-btn-sm c1-btn-green c1-spec-apply-mobile"
            aria-label="Apply spectral edit"
            disabled={spectralBusy}
            onClick={() => void handleSpectralAction('apply')}
          >
            {spectralBusy ? <Loader2 size={12} className="spin-icon" /> : <Sparkles size={12} />}
            <span>Apply</span>
          </button>

          <button
            type="button"
            className="c1-btn c1-btn-sm c1-spec-close-mobile"
            aria-label="Close Spectral Editor"
            onClick={() => {
              setIsSpectralToolOpen(false);
              dawEngine.stopAuditionBuffer();
              setSpectralDeltaAudition(false);
              setSpectralDraft(null);
              setSpectralViewMode('wave');
            }}
          >
            <X size={14} />
          </button>

          <Popover
            open={isSpectralToolOpen}
            onClose={() => setIsSpectralToolOpen(false)}
            anchorRef={spectralToolBtnRef}
            placement="bottom"
            align="center"
            mobileSheet
            sheetTitle="SPECTRAL TOOL"
            className="board-mobile-tools-sheet c1-spec-mobile-sheet"
            role="menu"
            ariaLabel="Spectral editing tools"
          >
            <div className="c1-spec-sheet-tools">
              {SPECTRAL_TOOLS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={spectralTool === t.id}
                  className={`board-mobile-tool-item ${spectralTool === t.id ? 'active' : ''}`}
                  onClick={() => setSpectralTool(t.id)}
                >
                  <span>{t.title}</span>
                  <span className="board-take-sheet-meta">{t.desc}</span>
                </button>
              ))}
            </div>
            <div className="c1-spec-sheet-row">
              <span className="c1-spec-gain-lbl">GAIN</span>
              <input
                type="range"
                aria-label="Spectral gain in dB"
                className="c1-spec-gain-slider"
                min={-30}
                max={12}
                step={1}
                value={Math.max(-30, Math.min(12, spectralGainDb))}
                onChange={(e) => setSpectralGainDb(parseFloat(e.target.value))}
              />
              <span className="c1-spec-gain-val">
                {spectralGainDb > 0 ? '+' : ''}
                {Math.round(spectralGainDb)}dB
              </span>
            </div>
            {spectralTool === 'brush' && (
              <div className="c1-spec-sheet-row">
                <span className="c1-spec-gain-lbl">SIZE</span>
                <input
                  type="range"
                  aria-label="Spectral brush size"
                  className="c1-spec-gain-slider"
                  min={8}
                  max={64}
                  step={2}
                  value={Math.max(8, Math.min(64, spectralBrushSize))}
                  onChange={(e) => setSpectralBrushSize(parseInt(e.target.value, 10))}
                />
                <span className="c1-spec-gain-val">{spectralBrushSize}px</span>
              </div>
            )}
            {spectralTool === 'comb' && (
              <div className="c1-spec-sheet-row">
                <span className="c1-spec-gain-lbl">HARM</span>
                <input
                  type="range"
                  aria-label="Spectral comb harmonics"
                  className="c1-spec-gain-slider"
                  min={1}
                  max={12}
                  step={1}
                  value={combHarmonics}
                  onChange={(e) => setCombHarmonics(parseInt(e.target.value, 10))}
                />
                <span className="c1-spec-gain-val">{combHarmonics}×</span>
              </div>
            )}
            <div className="c1-spec-sheet-footer">
              <div className="c1-spec-group" role="group" aria-label="Spectral resolution">
                <span className="c1-spec-gain-lbl">RES</span>
                {([2048, 4096] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    className={`c1-btn c1-btn-sm daw-ctrl-btn ${spectralFftSize === sz ? 'c1-btn-cyan' : ''}`}
                    aria-pressed={spectralFftSize === sz}
                    onClick={() => setSpectralFftSize(sz)}
                  >
                    {sz === 2048 ? '2K' : '4K'}
                  </button>
                ))}
              </div>
              {spectralDraft && (
                <button
                  type="button"
                  className="c1-btn c1-btn-sm daw-ctrl-btn"
                  aria-label="Clear spectral selection"
                  onClick={() => {
                    handleClearSpectralDraft();
                    setIsSpectralToolOpen(false);
                  }}
                >
                  <span>Clear</span>
                </button>
              )}
              <button
                type="button"
                className="c1-btn c1-btn-sm daw-ctrl-btn"
                onClick={() => {
                  setIsSpectralToolOpen(false);
                  dawEngine.stopAuditionBuffer();
                  setSpectralDeltaAudition(false);
                  setSpectralDraft(null);
                  setSpectralViewMode('wave');
                }}
              >
                <X size={13} />
                <span>Close</span>
              </button>
            </div>
          </Popover>
        </div>
      )}

      {/* 2-STRIP NON-OVERLAPPING RULER */}
      <BoardRuler
        totalDuration={totalDuration}
        viewStart={viewStart}
        viewEnd={viewEnd}
        zoomFactor={laneViewport.zoomFactor}
        laneWidth={stageWidth}
        selectedTrackId={selectedTrackId}
        laneTrackIds={laneTrackIds}
        isSingleTrack={isSingleTrack}
        stemCount={laneTracks.length + 1}
      />

      {/* ADAPTIVE TRACK LANES STACK (3-STRATUM LAYERING: z=2 lanes < z=10 overlay < z=25 HUD) */}
      <div
        ref={lanesStackRef}
        className={`c1-lanes-stack ${isSingleTrack ? 'is-single' : 'is-multi'}`}
      >
        {/* STRATUM 2 (z=10): Unified Selection Range / Loop / Playhead layer */}
        <div
          ref={overlayLayerRef}
          className={`c1-shared-overlay-layer${
            isSpectralActive || automationVisible || stageTool !== 'select' ? ' is-canvas-priority' : ''
          }`}
          style={overlayLayerStyle}
        >
          {loopOverlay && loopOverlay.widthPct > 0.4 && (
            <div
              className="c1-loop-overlay"
              aria-hidden="true"
              style={{ left: `${loopOverlay.leftPct}%`, width: `${loopOverlay.widthPct}%` }}
            />
          )}
          {showManualRange && selection && (
            <Range
              selection={{
                start: Math.max(0, Math.min(1, selection.start / safeTotalDuration)),
                end: Math.max(0, Math.min(1, selection.end / safeTotalDuration)),
              }}
              viewport={laneViewport}
              laneWidth={overlayWidth}
              isCoarse={isCoarse}
              containerRef={overlayLayerRef}
              className="c1-range-selection"
              panBand={focusedPanBand}
              minSpan={Math.min(0.2 / safeTotalDuration, 0.01)}
              onChange={handleRangeChange}
              onTap={handleOverlayTap}
            />
          )}
          {showManualRange && sharedSelection && (
            <div className="c1-selection-tag" style={selectionTagStyle} aria-hidden="true">
              <span>{sharedSelection.tag}</span>
              {isSingleTrack && <span className="c1-sel-bars">· {sharedSelection.barsText}</span>}
            </div>
          )}
          <BoardPlayheadLine
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={viewEnd}
            showCap={isSingleTrack}
          />
        </div>

        {/* STRATUM 1 (z=1..2): Master & Stem Track Lanes */}
        {showMasterStage && (
          <MasterStage
            song={song}
            masterTrack={masterTrack}
            liveMasterClips={liveMasterClips}
            masterSegments={masterLayout.segments}
            masterLanes={masterLanes}
            mountableLanes={mountableLanes}
            masterRemixTakes={masterRemixTakes}
            allExtractedTakes={allExtractedTakes}
            activeExtractedTake={activeExtractedTake}
            overlays={overlays}
            highlighted={highlighted}
            selectedTrackId={selectedTrackId}
            duration={duration}
            totalDuration={totalDuration}
            viewStart={viewStart}
            viewEnd={viewEnd}
            laneWidth={stageWidth}
            laneViewport={laneViewport}
            isSingleTrack={isSingleTrack}
            isMasterFocused={isMasterFocused}
            isCompactPro={!isSingleTrack && (automationVisible || isSpectralActive) && !isMasterFocused}
            isAutoExpanded={automationVisible && isMasterFocused}
            spectralMode={isMasterFocused ? spectralMode : 'wave'}
            stageTool={stageTool}
            automationLane={focusedAutoTrackId === 'master' ? focusedAutoLane : null}
            activeAutoParam={activeAutoParamByTrack['master'] || 'volume'}
            onSelectAutoTarget={handleSelectAutoTarget}
            spectralDraft={spectralDraft}
            spectralRevision={spectralRevision}
            combHarmonics={combHarmonics}
            onSpectralDraftChange={setSpectralDraft}
            onSpectralApplied={() => setSpectralRevision((r) => r + 1)}
            masterExpanded={masterExpanded}
            hasExtractedStems={hasExtractedStems}
            isSeparating={isSeparating}
            isMasterPlaying={isMasterPlaying}
            isManualSelection={isManualSelection}
            selectionMatchesTake={Boolean(selectionMatchesTake)}
            hasMasterLocalEdits={hasMasterLocalEdits}
            hasNonOriginalActiveTake={hasNonOriginalActiveTake}
            canRevertMaster={canRevertMaster}
            mergeableMountedIds={mergeableMountedIds}
            drag={drag}
            clipDrag={clipDrag}
            onSelectTrack={selectTrack}
            onIsolateStems={onIsolateStems}
            onToggleMasterExpanded={() => setMasterExpanded((prev) => !prev)}
            onExpandMaster={() => setMasterExpanded(true)}
            onEditSection={onEditSection}
            onViewportChange={setLaneViewport}
            onZoomWheel={handleZoomWheel}
            onDragChange={setDrag}
            onClipDragChange={setClipDrag}
            onFocusDent={handleFocusDent}
            onSelectActiveExtracted={setActiveExtractedTakeId}
          />
        )}

        {/* Word-Synced 30px Lyric Strip in Single-Track Mode (or when Vocal lane is off-bank) */}
        {wordStripVisible && visibleWordSpans.length > 0 && !wordDockStemId && renderWordAutoStrip()}

        {renderedStemLanes.map((trackItem) => {
          const isFocusedLane = effectiveFocusId === trackItem.id;
          const showWordDockAbove =
            wordStripVisible &&
            visibleWordSpans.length > 0 &&
            wordDockStemId === trackItem.id;
          return (
            <React.Fragment key={trackItem.id}>
              {showWordDockAbove && renderWordAutoStrip()}
              <LaneStage
                songId={song.id}
                trackItem={trackItem}
                selectedTrackId={selectedTrackId}
                laneTracks={laneTracks}
                playingTakeId={playingTakeId}
                totalDuration={totalDuration}
                viewStart={viewStart}
                viewEnd={viewEnd}
                laneWidth={stageWidth}
                laneViewport={laneViewport}
                isCoarse={isCoarse}
                isManualSelection={isManualSelection}
                isCompactPro={(automationVisible || isSpectralActive) && !isFocusedLane}
                isAutoExpanded={automationVisible && isFocusedLane}
                spectralMode={isFocusedLane ? spectralMode : 'wave'}
                stageTool={stageTool}
                automationLane={focusedAutoTrackId === trackItem.id ? focusedAutoLane : null}
                activeAutoParam={activeAutoParamByTrack[trackItem.id] || 'volume'}
                onSelectAutoTarget={handleSelectAutoTarget}
                spectralDraft={spectralDraft}
                spectralRevision={spectralRevision}
                combHarmonics={combHarmonics}
                onSpectralDraftChange={setSpectralDraft}
                onSpectralApplied={() => setSpectralRevision((r) => r + 1)}
                clipDrag={clipDrag}
                masterHorizon={isFocusedLane ? masterHorizon : null}
                onSelectTrack={selectTrack}
                onEditSection={onEditSection}
                onViewportChange={setLaneViewport}
                onZoomWheel={handleZoomWheel}
                onClipDragChange={setClipDrag}
                onClearActiveExtracted={() => setActiveExtractedTakeId(null)}
              />
            </React.Fragment>
          );
        })}

        {/* STRATUM 3 (z=25): Lifted neighbor-aware A/B Take & Selection Action HUD (SSR-safe, never clipped or behind selectors) */}
        {showLiftedHud && (
          <div className="board-hud-anchor c1-hud-anchor" style={hudAnchorStyle}>
            {isMasterFocused && activeExtractedTake && (
              <ExtractedSelector
                part="hud"
                activeExtractedTake={activeExtractedTake}
                allExtractedTakes={allExtractedTakes}
                overlays={overlays}
                totalDuration={totalDuration}
                laneWidth={overlayWidth}
                laneViewport={laneViewport}
                neighborLayout={focusedNeighborLayout}
                drag={drag}
                onDragChange={setDrag}
                isMasterPlaying={isMasterPlaying}
                selectionMatchesTake={Boolean(selectionMatchesTake)}
                onSelectMaster={() => selectTrack('master')}
                onSelectActiveExtracted={setActiveExtractedTakeId}
              />
            )}
            {isManualSelection && selection && selection.end > selection.start && (
              <SegmentHud
                totalDuration={totalDuration}
                laneWidth={overlayWidth}
                laneViewport={laneViewport}
                neighborLayout={focusedNeighborLayout}
                laneKind={isMasterFocused ? 'master' : 'stem'}
                isSpectral={isSpectralActive}
                targetTrackId={focusedAutoTrackId}
                abMatchActive={focusedAbMatchActive}
                vocalTuneActive={vocalTuneActive}
                isExtractingMidi={isExtractingMidi}
                onEditSection={handleRepaintSelection}
                onCaptureVoice={onCaptureVoice}
                onSplitSelection={handleSplitSelection}
                onExtractToMidi={() => void handleExtractSelectionToMidi()}
                onToggleVocalTune={handleToggleVocalTune}
                onToggleMatchRef={handleToggleMatchRef}
                onReverseSelection={handleReverseSelection}
                onAddLayer={handleAddLayerSelection}
              />
            )}
          </div>
        )}
      </div>

      {/* DESKTOP FULL SPECTRAL SURGERY HUD (Active when SPECTRAL view enabled on >= 769px) */}
      {spectralMode !== 'wave' && (
        <div
          className="c1-spectral-hud c1-desktop-only"
          role="toolbar"
          aria-label="Spectral editing controls"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="c1-spec-group" role="group" aria-label="Spectrogram view mode">
            {SPECTRAL_VIEW_MODES.map((m) => (
              <Tooltip key={m.id} title={m.label} description={m.desc}>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${spectralMode === m.id ? 'c1-btn-cyan' : ''}`}
                  aria-pressed={spectralMode === m.id}
                  onClick={() => {
                    setSpectralViewMode(m.id);
                    if (m.id === 'wave') {
                      dawEngine.stopAuditionBuffer();
                      setSpectralDeltaAudition(false);
                      setSpectralDraft(null);
                    }
                  }}
                >
                  {m.label}
                </button>
              </Tooltip>
            ))}
          </div>

          <span className="c1-hdr-div" aria-hidden="true" />

          <div className="c1-spec-group" role="group" aria-label="Spectral tools">
            {SPECTRAL_TOOLS.map((t) => (
              <Tooltip key={t.id} title={t.title} description={t.desc}>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${spectralTool === t.id ? 'c1-btn-green' : ''}`}
                  aria-pressed={spectralTool === t.id}
                  onClick={() => setSpectralTool(t.id)}
                >
                  {t.label}
                </button>
              </Tooltip>
            ))}
          </div>

          <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />

          <div className="c1-spec-gain-group">
            <span className="c1-spec-gain-lbl c1-desktop-only">GAIN</span>
            <Tooltip
              title={`Spectral Gain (${spectralGainDb > 0 ? '+' : ''}${spectralGainDb.toFixed(0)} dB)`}
              description="Adjust cut or boost amount from -30 dB to +12 dB"
            >
              <input
                type="range"
                aria-label="Spectral gain in dB"
                className="c1-spec-gain-slider"
                min={-30}
                max={12}
                step={1}
                value={Math.max(-30, Math.min(12, spectralGainDb))}
                onChange={(e) => setSpectralGainDb(parseFloat(e.target.value))}
              />
            </Tooltip>
            <span className="c1-spec-gain-val">
              {spectralGainDb > 0 ? '+' : ''}
              {Math.round(spectralGainDb)}dB
            </span>
          </div>

          {spectralTool === 'brush' && (
            <div className="c1-spec-gain-group">
              <span className="c1-spec-gain-lbl c1-desktop-only">SIZE</span>
              <Tooltip title={`Brush Size (${spectralBrushSize} px)`} description="Adjust spectral brush radius">
                <input
                  type="range"
                  aria-label="Spectral brush size"
                  className="c1-spec-gain-slider"
                  min={8}
                  max={64}
                  step={2}
                  value={Math.max(8, Math.min(64, spectralBrushSize))}
                  onChange={(e) => setSpectralBrushSize(parseInt(e.target.value, 10))}
                />
              </Tooltip>
              <span className="c1-spec-gain-val">{spectralBrushSize}px</span>
            </div>
          )}

          {spectralTool === 'comb' && (
            <div className="c1-spec-gain-group">
              <span className="c1-spec-gain-lbl c1-desktop-only">HARM</span>
              <Tooltip title={`Comb Harmonics (${combHarmonics})`} description="Number of harmonic overtones targeted">
                <input
                  type="range"
                  aria-label="Spectral comb harmonics"
                  className="c1-spec-gain-slider"
                  min={1}
                  max={12}
                  step={1}
                  value={combHarmonics}
                  onChange={(e) => setCombHarmonics(parseInt(e.target.value, 10))}
                />
              </Tooltip>
              <span className="c1-spec-gain-val">{combHarmonics}×</span>
            </div>
          )}

          <div className="c1-spec-group c1-desktop-only" role="group" aria-label="Spectral resolution">
            <span className="c1-spec-gain-lbl c1-desktop-only">RES</span>
            {([2048, 4096] as const).map((sz) => (
              <Tooltip
                key={sz}
                title={`RES ${sz === 2048 ? '2K' : '4K'}`}
                description={sz === 2048 ? 'Balanced time & frequency resolution' : 'High frequency resolution for tonal surgery'}
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${spectralFftSize === sz ? 'c1-btn-cyan' : ''}`}
                  aria-pressed={spectralFftSize === sz}
                  onClick={() => setSpectralFftSize(sz)}
                >
                  {sz === 2048 ? '2K' : '4K'}
                </button>
              </Tooltip>
            ))}
          </div>

          <div className="c1-spec-actions">
            {spectralDraft && (
              <Tooltip
                title="Clear Selection"
                description="Clear active spectral box, brush, lasso, or comb selection"
              >
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  aria-label="Clear spectral selection"
                  disabled={spectralBusy}
                  onClick={handleClearSpectralDraft}
                >
                  <span>CLEAR</span>
                </button>
              </Tooltip>
            )}
            <Tooltip
              title="Delta Residual Audition"
              description="Listen only to the audio being removed or changed by your spectral edit"
            >
              <button
                type="button"
                className={`c1-btn c1-btn-xs ${spectralDeltaAudition ? 'c1-btn-amber' : ''}`}
                aria-pressed={spectralDeltaAudition}
                disabled={spectralBusy}
                onClick={() => void handleSpectralAction('residual')}
              >
                <Volume2 size={10} />
                <span>Δ RESIDUAL</span>
              </button>
            </Tooltip>

            <Tooltip
              title="Apply Spectral Edit"
              description="Commit your spectral edit directly to the clip in real time"
            >
              <button
                type="button"
                className="c1-btn c1-btn-xs c1-btn-green"
                disabled={spectralBusy}
                onClick={() => void handleSpectralAction('apply')}
              >
                {spectralBusy ? <Loader2 size={10} className="song-spin" /> : <Sparkles size={10} />}
                <span>APPLY</span>
              </button>
            </Tooltip>

            <Tooltip title="Close Spectrogram" description="Return to standard waveform view">
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                aria-label="Close spectral toolbar"
                onClick={() => {
                  dawEngine.stopAuditionBuffer();
                  setSpectralDeltaAudition(false);
                  setSpectralDraft(null);
                  setSpectralViewMode('wave');
                }}
              >
                <X size={10} />
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {/* EMBEDDED 36PX (44PX TOUCH) TRACK ACTION STRIP */}
      <div className="c1-track-strip">
        <div className="c1-track-strip-left">
          {needsStemSplit && (
            <>
              <Tooltip
                title="Split Stems"
                description="Separate full mix into isolated vocal and instrumental stems"
              >
                <button
                  type="button"
                  data-guide="board.separate"
                  className="c1-btn c1-btn-sm c1-btn-cyan c1-split-btn"
                  disabled={isSeparating}
                  aria-label={isSeparating ? 'Splitting stems' : 'Split Stems'}
                  onClick={() => onIsolateStems?.()}
                >
                  {isSeparating ? <Loader2 size={13} className="spin-icon" /> : <Split size={13} />}
                  <span>{isSeparating ? 'SPLITTING…' : 'SPLIT STEMS'}</span>
                </button>
              </Tooltip>
              <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />
            </>
          )}
          <AddLanePopover
            open={isAddMenuOpen}
            onOpenChange={setIsAddMenuOpen}
            onAddTrack={onAddTrack}
            onOpenTool={onOpenTool}
            label={isSingleTrack ? undefined : 'TRACK'}
          />

          <Tooltip
            title="Keys Synth"
            description={hasSynthTrack ? 'Focus Keys synthesizer tool' : 'Open Keys synthesizer tool'}
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm ${hasSynthTrack ? 'c1-btn-cyan' : ''}`}
              onClick={() => (onAddTrack ? onAddTrack('pianoroll') : onOpenTool?.('keys'))}
            >
              {hasSynthTrack && <span className="c1-dot-cyan" />}
              <span>+ SYNTH</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Drum Sequencer"
            description={hasDrumTrack ? 'Focus Drum Sequencer tool' : 'Open Drum Sequencer tool'}
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-desktop-only ${hasDrumTrack ? 'c1-btn-cyan' : ''}`}
              onClick={() => (onAddTrack ? onAddTrack('sequencer') : onOpenTool?.('drums'))}
            >
              {hasDrumTrack && <span className="c1-dot-cyan" />}
              <span>+ DRUMS</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Sampler"
            description={hasSamplerTrack ? 'Focus Sampler tool' : 'Open Sampler tool'}
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-desktop-only c1-hide-compact-desktop ${hasSamplerTrack ? 'c1-btn-cyan' : ''}`}
              onClick={() => (onAddTrack ? onAddTrack('sample') : onOpenTool?.('sample'))}
            >
              {hasSamplerTrack && <span className="c1-dot-cyan" />}
              <span>+ SAMPLER</span>
            </button>
          </Tooltip>

          <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />

          <div className="c1-spec-group c1-desktop-only" role="group" aria-label="Stage clip tools">
            {STAGE_TOOLS.map((tool) => (
              <Tooltip key={tool.id} title={tool.label} description={tool.desc}>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${
                    stageTool === tool.id
                      ? tool.id === 'warp'
                        ? 'c1-btn-amber'
                        : 'c1-btn-cyan'
                      : ''
                  }`}
                  aria-pressed={stageTool === tool.id}
                  onClick={() => {
                    setStageTool(tool.id);
                    if (tool.id !== 'select' && spectralMode !== 'wave') {
                      setSpectralViewMode('wave');
                    }
                  }}
                >
                  <span>{tool.label}</span>
                </button>
              </Tooltip>
            ))}
          </div>

          {(() => {
            const sculptTargetTrack =
              tracks.find((t) => t.id === (selectedTrackId || 'master')) ?? tracks[0];
            const hasActiveSculpt = Boolean(
              sculptTargetTrack &&
                (!isIdentityWaveSculpt(sculptTargetTrack.sculpt) ||
                  sculptTargetTrack.clips.some((c) => !isIdentityWaveSculpt(c.sculpt))),
            );
            if (stageTool !== 'sculpt' && !hasActiveSculpt) return null;
            return (
              <div
                className="c1-spec-group"
                role="group"
                data-guide="board.sculpt-mode"
                aria-label="Wave sculpt mode"
              >
                <Tooltip
                  title="Granular Peak Sculpt"
                  description="Grab and shape individual waveform peaks directly"
                >
                  <button
                    type="button"
                    className={`c1-btn c1-btn-xs ${sculptMode === 'granular' ? 'c1-btn-cyan' : ''}`}
                    aria-pressed={sculptMode === 'granular'}
                    onClick={() => setSculptMode('granular')}
                  >
                    G
                  </button>
                </Tooltip>
                <Tooltip
                  title="Smooth Curve Sculpt"
                  description="Shape macro 4-node gain and timing contour"
                >
                  <button
                    type="button"
                    className={`c1-btn c1-btn-xs ${sculptMode === 'curve' ? 'c1-btn-cyan' : ''}`}
                    aria-pressed={sculptMode === 'curve'}
                    onClick={() => setSculptMode('curve')}
                  >
                    C
                  </button>
                </Tooltip>
                {hasActiveSculpt && sculptTargetTrack && (
                  <Tooltip
                    title={`Reset ${sculptTargetTrack.name} Wave Sculpt`}
                    description="Restore sculpted waveform peaks and curve to neutral"
                  >
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      aria-label={`Reset ${sculptTargetTrack.name} wave sculpt`}
                      onClick={() => resetTrackSculpt(sculptTargetTrack.id)}
                    >
                      <RotateCcw size={10} />
                    </button>
                  </Tooltip>
                )}
              </div>
            );
          })()}

          <Tooltip
            title={vocalTuneActive ? 'Vocal Tune (ON)' : 'Vocal Tune'}
            description="Toggle formant-preserving scale-locked vocal pitch correction"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-desktop-only ${vocalTuneActive ? 'c1-btn-green' : ''}`}
              aria-label={vocalTuneActive ? 'Vocal Tune On' : 'Vocal Tune'}
              aria-pressed={vocalTuneActive}
              onClick={handleToggleVocalTune}
            >
              <Music2 size={13} />
              <span>TUNE</span>
            </button>
          </Tooltip>

          {allWordSpans.length > 0 && (
            <Tooltip
              title="Word-Synced Automation Strip"
              description="Show docked 30px lyric strip for 1-click word FX throws & repaint"
            >
              <button
                type="button"
                className={`c1-btn c1-btn-sm c1-desktop-only ${wordStripVisible ? 'c1-btn-cyan' : ''}`}
                aria-label="Word-Synced Automation Strip"
                aria-pressed={wordStripVisible}
                onClick={() => {
                  setWordStripVisible((v) => !v);
                  setActiveWordSpan(null);
                }}
              >
                <Type size={13} />
                <span>WORDS</span>
              </button>
            </Tooltip>
          )}

          {!isSingleTrack && phaseGroupTracks.length >= 2 && (
            <>
              <Tooltip
                title={phaseLocked ? 'Phase-Locked Group Active' : 'Phase-Locked Drum Edit Group'}
                description="Lock split and move edits sample-synchronously across grouped drum and stem tracks"
              >
                <button
                  type="button"
                  className={`c1-phase-lock-pill c1-desktop-only ${phaseLocked ? 'active' : ''}`}
                  aria-label="Phase-Locked Edit Group"
                  aria-pressed={phaseLocked}
                  onClick={handleTogglePhaseLock}
                >
                  <Link2 size={10} />
                  <span>PHASE</span>
                </button>
              </Tooltip>
              <Tooltip
                title="Align Phase"
                description="Sub-sample cross-correlation time and polarity alignment across grouped tracks"
              >
                <button
                  type="button"
                  className="c1-phase-lock-pill c1-desktop-only"
                  aria-label="Align Phase"
                  disabled={isAligningPhase}
                  onClick={() => void handleAlignPhase()}
                >
                  {isAligningPhase ? <Loader2 size={10} className="spin-icon" /> : <Crosshair size={10} />}
                  <span>ALIGN</span>
                </button>
              </Tooltip>
            </>
          )}

          <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />

          <Tooltip
            title="Spectrogram Editor"
            description="Inspect frequencies and sculpt audio with Spectral Box, Brush, Lasso, Harmonic Comb, and Heal"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-desktop-only ${spectralMode !== 'wave' ? 'c1-btn-cyan' : ''}`}
              aria-label="Spectrogram Editor"
              aria-pressed={spectralMode !== 'wave'}
              onClick={handleToggleSpectral}
            >
              <Activity size={13} />
              <span>SPECTRAL</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Track Automation"
            description="Edit automation curves for Volume, Pan, Width, Sends, and any device parameter with Bezier tension handles"
            shortcut="A"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm ${automationVisible ? 'c1-btn-amber' : ''}`}
              aria-label="Track Automation"
              aria-pressed={automationVisible}
              onClick={handleToggleAutomation}
            >
              <TrendingUp size={13} />
              <span>{automationVisible ? 'AUTO ●' : 'AUTO'}</span>
            </button>
          </Tooltip>

          {automationVisible && (
            <div className="c1-strip-trim-group c1-desktop-only" role="group" aria-label="Trim automation">
              <Tooltip
                title={focusedAutoPassMode === 'trim' ? 'Trim Mode Active' : 'Trim Automation Mode'}
                description="Toggle relative Trim mode to offset curves without flattening shape"
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${focusedAutoPassMode === 'trim' ? 'c1-btn-cyan' : ''}`}
                  aria-label="Toggle Trim Automation Mode"
                  aria-pressed={focusedAutoPassMode === 'trim'}
                  onClick={() =>
                    setTrackAutoPassMode(
                      focusedAutoTrackId,
                      focusedAutoPassMode === 'trim' ? null : 'trim',
                    )
                  }
                >
                  TR
                </button>
              </Tooltip>
              <Tooltip
                title={`Trim Offset (${focusedTrimLabel})`}
                description="Drag up or down to offset automation curve · Double-click to reset"
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs c1-auto-trim-btn ${Math.abs(focusedTrimDb) >= 0.1 ? 'c1-btn-cyan' : ''}`}
                  aria-label={`Trim ${focusedAutoParam} lane (${focusedTrimLabel})`}
                  onPointerDown={startBoardTrimDrag}
                  onDoubleClick={() => applyFocusedTrimDb(0)}
                >
                  {focusedTrimLabel}
                </button>
              </Tooltip>
            </div>
          )}

          {(automationVisible || retroGestureCount > 0 || retroAudioSec > 0) && (
            <Tooltip
              title="Retrospective Capture"
              description={
                retroGestureCount > 0 && retroAudioSec > 0
                  ? `Commit ${Math.min(60, retroAudioSec)}s audio + ${retroGestureCount} parameter moves`
                  : retroGestureCount > 0
                    ? `Commit ${retroGestureCount} recent knob/parameter moves into automation`
                    : `Commit last ${Math.min(60, retroAudioSec)}s of live audio`
              }
            >
              <button
                type="button"
                className={`c1-btn c1-btn-xs c1-retro-btn c1-desktop-only ${
                  retroGestureCount > 0 || retroAudioSec > 0 ? 'c1-btn-green' : ''
                }`}
                disabled={isCapturingRetro}
                aria-label="Capture recent audio and automation gestures"
                onClick={() => void handleRetrospectiveCapture()}
              >
                <History size={11} />
                <span>
                  {retroGestureCount > 0
                    ? `CAP (${retroGestureCount})`
                    : retroAudioSec > 0
                      ? `CAP ${Math.min(60, retroAudioSec)}s`
                      : 'CAP'}
                </span>
              </button>
            </Tooltip>
          )}

          <div className="c1-mobile-only c1-stage-tool-wrap">
            <Tooltip
              title="Stage Tools"
              description="Spectrogram, clip tools (Sculpt, Split, Warp, Slip), and Vocal Tune"
            >
              <button
                ref={stageToolBtnRef}
                type="button"
                className={`c1-btn c1-btn-sm c1-stage-more-btn ${
                  spectralMode !== 'wave' || stageTool !== 'select' || vocalTuneActive || wordStripVisible
                    ? 'c1-btn-cyan'
                    : ''
                }`}
                aria-label="Stage tools: Spectral, Clip Tools, Vocal Tune"
                aria-haspopup="menu"
                aria-expanded={isStageToolMenuOpen}
                onClick={() => setIsStageToolMenuOpen((prev) => !prev)}
              >
                <MoreHorizontal size={14} />
              </button>
            </Tooltip>
            <Popover
              open={isStageToolMenuOpen}
              onClose={() => setIsStageToolMenuOpen(false)}
              anchorRef={stageToolBtnRef}
              placement="top"
              align="end"
              mobileSheet
              sheetTitle="STAGE TOOLS"
              className="board-mobile-tools-sheet"
              role="menu"
              ariaLabel="Stage tools"
            >
              <div className="board-mobile-tools-list">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={spectralMode !== 'wave'}
                  className={`board-mobile-tool-item ${spectralMode !== 'wave' ? 'active' : ''}`}
                  onClick={() => {
                    handleToggleSpectral();
                    setIsStageToolMenuOpen(false);
                  }}
                >
                  <Activity size={14} />
                  <span>Spectral Editor</span>
                  <span className="board-take-sheet-meta">
                    {spectralMode !== 'wave' ? 'Active' : 'Sculpt frequencies'}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={isCapturingRetro}
                  className={`board-mobile-tool-item ${
                    retroGestureCount > 0 || retroAudioSec > 0 ? 'active' : ''
                  }`}
                  onClick={() => {
                    setIsStageToolMenuOpen(false);
                    void handleRetrospectiveCapture();
                  }}
                >
                  <History size={14} />
                  <span>Retrospective Capture</span>
                  <span className="board-take-sheet-meta">
                    {retroGestureCount > 0
                      ? `${retroGestureCount} moves`
                      : retroAudioSec > 0
                        ? `${Math.min(60, retroAudioSec)}s audio`
                        : 'Audio & automation'}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={vocalTuneActive}
                  className={`board-mobile-tool-item ${vocalTuneActive ? 'active' : ''}`}
                  onClick={() => {
                    handleToggleVocalTune();
                    setIsStageToolMenuOpen(false);
                  }}
                >
                  <Music2 size={14} />
                  <span>Vocal Tune</span>
                  <span className="board-take-sheet-meta">
                    {vocalTuneActive ? 'On' : 'Scale pitch lock'}
                  </span>
                </button>
                {allWordSpans.length > 0 && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={wordStripVisible}
                    className={`board-mobile-tool-item ${wordStripVisible ? 'active' : ''}`}
                    onClick={() => {
                      setWordStripVisible((v) => !v);
                      setActiveWordSpan(null);
                      setIsStageToolMenuOpen(false);
                    }}
                  >
                    <Type size={14} />
                    <span>Word Automation</span>
                    <span className="board-take-sheet-meta">
                      {wordStripVisible ? 'Visible' : 'Lyric FX strip'}
                    </span>
                  </button>
                )}
                {focusedCanToggleTakeComp && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(focusedAutoTrack?.takeLanesExpanded)}
                    className={`board-mobile-tool-item ${focusedAutoTrack?.takeLanesExpanded ? 'active' : ''}`}
                    onClick={() => {
                      toggleTakeLanes(focusedAutoTrackId);
                      setIsStageToolMenuOpen(false);
                    }}
                  >
                    <Layers size={14} />
                    <span>Take Comp Lanes</span>
                    <span className="board-take-sheet-meta">
                      {focusedAutoTrack?.takeLanesExpanded ? 'Expanded' : 'Swipe comping'}
                    </span>
                  </button>
                )}
                {!isSingleTrack && phaseGroupTracks.length >= 2 && (
                  <>
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={phaseLocked}
                      className={`board-mobile-tool-item ${phaseLocked ? 'active' : ''}`}
                      onClick={() => {
                        handleTogglePhaseLock();
                        setIsStageToolMenuOpen(false);
                      }}
                    >
                      <Link2 size={14} />
                      <span>Phase-Locked Group</span>
                      <span className="board-take-sheet-meta">
                        {phaseLocked ? `${phaseGroupTracks.length} locked` : 'Sync drum edits'}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isAligningPhase}
                      className="board-mobile-tool-item"
                      onClick={() => {
                        setIsStageToolMenuOpen(false);
                        void handleAlignPhase();
                      }}
                    >
                      <Crosshair size={14} />
                      <span>Align Phase</span>
                      <span className="board-take-sheet-meta">Auto delay &amp; polarity</span>
                    </button>
                  </>
                )}
                {STAGE_TOOLS.map((tool) => (
                  <button
                    key={tool.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={stageTool === tool.id}
                    className={`board-mobile-tool-item ${stageTool === tool.id ? 'active' : ''}`}
                    onClick={() => {
                      setStageTool(tool.id);
                      if (tool.id !== 'select' && spectralMode !== 'wave') {
                        setSpectralViewMode('wave');
                      }
                      setIsStageToolMenuOpen(false);
                    }}
                  >
                    {tool.id === 'sculpt' ? (
                      <Waves size={14} />
                    ) : tool.id === 'split' ? (
                      <Scissors size={14} />
                    ) : tool.id === 'warp' ? (
                      <SlidersHorizontal size={14} />
                    ) : tool.id === 'slip' ? (
                      <MoveHorizontal size={14} />
                    ) : (
                      <MousePointer2 size={14} />
                    )}
                    <span>{tool.label}</span>
                    <span className="board-take-sheet-meta">{tool.desc}</span>
                  </button>
                ))}
                {allExtractedTakes.length > 0 && (
                  <>
                    {allExtractedTakes.map((tk) => (
                      <button
                        key={tk.id}
                        type="button"
                        role="menuitem"
                        className={`board-mobile-tool-item ${activeExtractedTake?.id === tk.id ? 'active' : ''}`}
                        onClick={() => {
                          setIsStageToolMenuOpen(false);
                          void playExtractedTake(tk);
                        }}
                      >
                        <Layers size={14} />
                        <span>
                          Take: {taskBadgeLabel(tk.task)} #{tk.take_number}
                        </span>
                        <span className="board-take-sheet-meta">
                          {activeExtractedTake?.id === tk.id ? 'Active' : 'Audition'}
                        </span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            </Popover>
          </div>

          {allExtractedTakes.length > 0 &&
            !(isMasterFocused && activeExtractedTake && allExtractedTakes.length > 2) && (
            <>
              <Tooltip
                title="Pending Takes"
                description="Browse and audition extracted takes"
              >
                <button
                  ref={vaultBtnRef}
                  type="button"
                  data-guide="board.take-vault"
                  className="c1-btn c1-btn-xs c1-btn-cyan"
                  onClick={() => setIsVaultOpen((prev) => !prev)}
                >
                  <Layers size={10} />
                  <span className="c1-desktop-only">TAKES ({allExtractedTakes.length})</span>
                  <span className="c1-mobile-only">T({allExtractedTakes.length})</span>
                </button>
              </Tooltip>
              <Popover
                open={isVaultOpen}
                onClose={() => setIsVaultOpen(false)}
                anchorRef={vaultBtnRef}
                placement="top"
                align="start"
                className="c1-takes-popover"
                role="menu"
                ariaLabel="Pending AI Takes"
              >
                {allExtractedTakes.map((tk) => (
                  <button
                    key={tk.id}
                    type="button"
                    role="menuitem"
                    data-guide="board.take-display"
                    data-guide-entity={tk.id}
                    className={`c1-hdr-menu-item ${activeExtractedTake?.id === tk.id ? 'active' : ''}`}
                    onClick={() => {
                      setIsVaultOpen(false);
                      void playExtractedTake(tk);
                    }}
                  >
                    <span>
                      {taskBadgeLabel(tk.task)} #{tk.take_number}
                    </span>
                  </button>
                ))}
              </Popover>
            </>
          )}
        </div>

        <div className="c1-track-strip-right">
          <span
            data-guide="board.takes-status"
            title={
              stageTool === 'sculpt'
                ? sculptMode === 'curve'
                  ? 'Wave Sculpt (Curve) · Drag 4 nodes · Double-click to reset'
                  : 'Wave Sculpt · Drag peaks · Alt+drag Smash · Alt+wheel Radius · Double-click Delete'
                : stageTool === 'split'
                  ? 'Razor Split · Click clip or press S'
                  : stageTool === 'warp'
                    ? 'Warp Pins · Double-click to add · Drag to snap · Right-click to delete'
                    : stageTool === 'slip'
                      ? 'Slip Content · Drag clip waveform left or right'
                      : undefined
            }
            className={`c1-strip-meta ${automationVisible || stageTool === 'warp' ? 'is-amber' : stageTool === 'split' || stageTool === 'sculpt' ? 'c1-text-cyan' : ''}`}
          >
            {stageTool === 'sculpt' ? (
              <span className="c1-desktop-only">
                <span className="c1-strip-meta-full">
                  {sculptMode === 'curve' ? 'CURVE · DRAG NODES' : 'SCULPT · DRAG PEAKS'}
                </span>
                <span className="c1-strip-meta-short">
                  {sculptMode === 'curve' ? 'CURVE' : 'SCULPT'}
                </span>
              </span>
            ) : stageTool === 'split' ? (
              <span className="c1-desktop-only">
                <span className="c1-strip-meta-full">SPLIT · CLICK OR S</span>
                <span className="c1-strip-meta-short">SPLIT</span>
              </span>
            ) : stageTool === 'warp' ? (
              <span className="c1-desktop-only">
                <span className="c1-strip-meta-full">WARP · DBL-CLICK PIN</span>
                <span className="c1-strip-meta-short">WARP</span>
              </span>
            ) : stageTool === 'slip' ? (
              <span className="c1-desktop-only">
                <span className="c1-strip-meta-full">SLIP · DRAG AUDIO</span>
                <span className="c1-strip-meta-short">SLIP</span>
              </span>
            ) : automationVisible ? (
              `${activeTrackLabel} ${focusedAutoTargetMeta?.shortLabel ?? 'VOL'} AUTO · ${activeAutoNodes} NODES${
                activeLoop
                  ? ` · LOOP ${formatTimecode(activeLoop.start, false)}–${formatTimecode(activeLoop.end, false)}`
                  : ''
              }`
            ) : isSingleTrack ? (
              <span className="c1-desktop-only">
                <span className="c1-strip-meta-full">
                  1 TRACK · FULL MIX{sampleRateLabel}
                </span>
                <span className="c1-strip-meta-short">
                  MIX{sampleRateLabel}
                </span>
              </span>
            ) : (
              <>
                <span className="c1-desktop-only">
                  <span className="c1-strip-meta-full">
                    {laneTracks.length + 1} STEMS ACTIVE
                  </span>
                  <span className="c1-strip-meta-short">
                    {laneTracks.length + 1}S
                  </span>
                  {sharedSelection ? ` · ${sharedSelection.tag}` : ''}
                </span>
                {sharedSelection && (
                  <span className="c1-mobile-only c1-text-cyan">{sharedSelection.compactRange}</span>
                )}
              </>
            )}
          </span>

          {totalBanks > 1 && (
            <div className="c1-bank-pager">
              <Tooltip title="Previous Track Bank" description="Show previous group of tracks">
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  disabled={effectiveBank <= 0}
                  onClick={() => setBankIndex((b) => Math.max(0, b - 1))}
                  aria-label="Previous track bank"
                >
                  <ChevronLeft size={10} />
                </button>
              </Tooltip>
              <span className="c1-bank-label">
                {effectiveBank + 1}/{totalBanks}
              </span>
              <Tooltip title="Next Track Bank" description="Show next group of tracks">
                <button
                  type="button"
                  className="c1-btn c1-btn-xs"
                  disabled={effectiveBank >= totalBanks - 1}
                  onClick={() => setBankIndex((b) => Math.min(totalBanks - 1, b + 1))}
                  aria-label="Next track bank"
                >
                  <ChevronRight size={10} />
                </button>
              </Tooltip>
            </div>
          )}

          <div className="c1-zoom-group c1-desktop-only">
            <span className="c1-hdr-div" aria-hidden="true" />
            <Tooltip title="Zoom Out" description="Show more of the arrangement timeline">
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={laneViewport.zoomFactor <= 1.01}
                onClick={() => setZoomFactor(laneViewport.zoomFactor / 1.5)}
                aria-label="Zoom out timeline"
              >
                <Minus size={10} />
              </button>
            </Tooltip>
            <span className="c1-zoom-val">{laneViewport.zoomFactor.toFixed(1)}×</span>
            <Tooltip title="Zoom In" description="Inspect waveform detail more closely">
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={laneViewport.zoomFactor >= 8}
                onClick={() => setZoomFactor(laneViewport.zoomFactor * 1.5)}
                aria-label="Zoom in timeline"
              >
                <Plus size={10} />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  );
};
