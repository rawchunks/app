import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Layers,
  Minus,
  Plus,
  Split,
  TrendingUp,
} from 'lucide-react';
import type { Viewport } from '@/components/wave/geometry';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { useCoarse, useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { formatTimecode } from '@/lib/daw/snap';
import { isMasterLocallyModified, useDawStore } from '@/lib/daw/store';
import {
  interval,
  isBase,
  isFullSongRemixTake,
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
  type Take,
  type TrackType,
} from '@/lib/daw/types';
import type { Risk, Song, Task } from '@/lib/schema';
import { prepareViews, useGuideOwner } from '../../guide/owners';
import { BoardPlayheadLine, BoardRuler } from './chrome';
import { LaneStage } from './lane';
import { MasterStage } from './master';
import { AddLanePopover } from './matrix';
import {
  MasterHorizon,
  clearNonMasterSolos,
  getExtractedTakeInterval,
  type ClipDragState,
  type ExtractedTakeDrag,
} from './overlays';

const MAX_STEMS_PER_BANK = 4; // + Master = 5 lanes visible simultaneously, zero scroll!

export interface BoardProps {
  song: Song;
  selectedTrackId: string;
  onSelectTrack?: (trackId: string) => void;
  onAddTrack?: (type: TrackType) => void;
  onOpenTool?: (
    tool: 'studio' | 'mixer' | 'keys' | 'drums' | 'strudel' | 'dsp' | 'sample' | 'history',
    studioTask?: Task,
  ) => void;
  onIsolateStems?: () => void;
  isSeparating?: boolean;
  onEditSection?: () => void;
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
  canUndo = false,
  canRedo = false,
}) => {
  const tracks = useDawStore((s) => s.tracks);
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
  const spectralMode = useDawStore((s) => s.spectralMode);
  const setSpectralMode = useDawStore((s) => s.setSpectralMode);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const upsertAutomationLane = useDawStore((s) => s.upsertAutomationLane);
  const guideProjectId = useDawStore((s) => s.songId);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const toggleTake = useDawStore((s) => s.toggleTake);

  const selectTrack = useCallback(
    (trackId: string) => {
      setSelectedTrackId(trackId);
      onSelectTrack?.(trackId);
    },
    [setSelectedTrackId, onSelectTrack],
  );

  const [masterExpanded, setMasterExpanded] = useState(true);
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [isVaultOpen, setIsVaultOpen] = useState(false);
  const [bankIndex, setBankIndex] = useState(0);
  const [activeExtractedTakeId, setActiveExtractedTakeId] = useState<string | null | false>(null);
  const [laneViewport, setLaneViewport] = useState<Viewport>({ zoomFactor: 1, viewOffset: 0 });
  const [drag, setDrag] = useState<ExtractedTakeDrag | null>(null);
  const [clipDrag, setClipDrag] = useState<ClipDragState | null>(null);
  const [guideDisplayId, setGuideDisplayId] = useState<string | null>(null);
  const [guideTakeId, setGuideTakeId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const vaultBtnRef = useRef<HTMLButtonElement | null>(null);
  const { width: stageWidth } = useSize(stageRef);
  const isCoarse = useCoarse();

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
              !isFullSongRemixTake(take),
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
      if (!pending(take) || isLayerTake(take) || isFullSongRemixTake(take)) return;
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

  const selectionMatchesTake = useMemo(() => {
    if (!selection) return null;
    return (
      allExtractedTakes.find((take) => {
        const overlayTrack = overlays.find((t) => t.id === take.id);
        const clip = overlayTrack?.clips[0];
        const range = interval(take, duration || 60);
        const start = clip ? clip.startTime : range.start;
        const end = clip ? clip.startTime + clip.duration : range.end;
        return Math.abs(selection.start - start) < 0.05 && Math.abs(selection.end - end) < 0.05;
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
        .filter((take) => !take.provenance?.mergedInto && !take.is_active && isFullSongRemixTake(take))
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
  const effectiveFocusId = guideDisplayId ?? selectedTrackId ?? 'master';
  const isMasterFocused =
    effectiveFocusId === 'master' || !laneTracks.some((t) => t.id === effectiveFocusId);

  const focusedAutoTrackId = isMasterFocused ? 'master' : effectiveFocusId;
  const focusedAutoLane = useMemo<AutomationLane | null>(() => {
    const existing = automationLanes.find(
      (l) => l.trackId === focusedAutoTrackId && l.param === 'volume',
    );
    if (existing) return existing;
    if (!automationVisible) return null;
    return {
      id: `auto-${focusedAutoTrackId}-volume`,
      trackId: focusedAutoTrackId,
      param: 'volume',
      mode: 'read',
      visible: true,
      trimOffset: 0,
      points: [
        { id: 'pt-start', time: 0, value: 0.5 },
        { id: 'pt-end', time: totalDuration, value: 0.5 },
      ],
    };
  }, [automationLanes, focusedAutoTrackId, automationVisible, totalDuration]);

  // Seed default automation lane in store once user enables Automation
  const handleToggleAutomation = () => {
    const next = !automationVisible;
    setAutomationVisible(next);
    if (next) {
      const exists = automationLanes.some(
        (l) => l.trackId === focusedAutoTrackId && l.param === 'volume',
      );
      if (!exists) {
        upsertAutomationLane({
          id: `auto-${focusedAutoTrackId}-volume`,
          trackId: focusedAutoTrackId,
          param: 'volume',
          mode: 'read',
          visible: true,
          trimOffset: 0,
          points: [
            { id: 'pt-start', time: 0, value: 0.5 },
            { id: 'pt-end', time: Number(totalDuration.toFixed(2)), value: 0.5 },
          ],
        });
      }
    }
  };

  const handleToggleSpectral = () => {
    setSpectralMode(spectralMode === 'wave' ? 'blend' : 'wave');
  };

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
  const hasMasterLocalEdits = isMasterLocallyModified({ tracks, sectionEdits, duration });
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
              (lane.layerName || lane.name).toLowerCase().replace(/\s+/g, '_'),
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
        target:
          step.id === 'T1'
            ? 'board.take-display'
            : step.id === 'R5'
              ? 'board.waveform'
              : undefined,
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

  // Shared multi-track selection & loop geometry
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
    return {
      leftPct,
      widthPct,
      tag: matchedSection ? `${matchedSection.label.toUpperCase()} · ${rangeLabel}` : rangeLabel,
    };
  }, [selection, viewStart, span, songScore]);

  const activeLoop = loop
    ? selection && selection.end > selection.start + 0.05
      ? selection
      : loopEnd > loopStart + 0.05
        ? { start: loopStart, end: loopEnd }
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
    return dspHost.subscribeTelemetry((frame) => {
      if (frame.sampleRate > 0) {
        setLiveSampleRate((prev) => (prev === frame.sampleRate ? prev : frame.sampleRate));
      }
    });
  }, []);
  const sampleRateLabel =
    liveSampleRate > 0
      ? ` · ${(liveSampleRate / 1000).toFixed(liveSampleRate % 1000 === 0 ? 0 : 1)}kHz`
      : '';
  const activeAutoNodes = focusedAutoLane?.points.length ?? 0;
  const activeTrackLabel = isMasterFocused
    ? 'MST'
    : (selectedLane?.name ?? 'TRK').slice(0, 3).toUpperCase();

  return (
    <div ref={stageRef} className="c1-board-stage" data-guide="board.stems">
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

      {/* ADAPTIVE TRACK LANES STACK */}
      <div className={`c1-lanes-stack ${isSingleTrack ? 'is-single' : 'is-multi'}`}>
        {/* Shared Selection / Loop / 120Hz Playhead layer across all multi-track lanes */}
        {!isSingleTrack && (
          <div className="c1-shared-overlay-layer" aria-hidden="true">
            {loopOverlay && loopOverlay.widthPct > 0.4 ? (
              <div
                className="c1-loop-overlay"
                style={{ left: `${loopOverlay.leftPct}%`, width: `${loopOverlay.widthPct}%` }}
              />
            ) : (
              sharedSelection && (
                <div
                  className="c1-selection-region"
                  style={{
                    left: `${sharedSelection.leftPct}%`,
                    width: `${sharedSelection.widthPct}%`,
                  }}
                >
                  <div className="c1-selection-tag">{sharedSelection.tag}</div>
                </div>
              )
            )}
            <BoardPlayheadLine
              totalDuration={totalDuration}
              viewStart={viewStart}
              viewEnd={viewEnd}
            />
          </div>
        )}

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
          isCompactPro={!isSingleTrack && automationVisible && !isMasterFocused}
          isAutoExpanded={automationVisible && isMasterFocused}
          spectralMode={spectralMode}
          automationLane={focusedAutoTrackId === 'master' ? focusedAutoLane : null}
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

        {visibleStemLanes.map((trackItem) => {
          const isFocusedLane = effectiveFocusId === trackItem.id;
          return (
            <LaneStage
              key={trackItem.id}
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
              isCompactPro={automationVisible && !isFocusedLane}
              isAutoExpanded={automationVisible && isFocusedLane}
              spectralMode={spectralMode}
              automationLane={focusedAutoTrackId === trackItem.id ? focusedAutoLane : null}
              clipDrag={clipDrag}
              masterHorizon={isFocusedLane ? masterHorizon : null}
              onSelectTrack={selectTrack}
              onEditSection={onEditSection}
              onViewportChange={setLaneViewport}
              onZoomWheel={handleZoomWheel}
              onClipDragChange={setClipDrag}
              onClearActiveExtracted={() => setActiveExtractedTakeId(null)}
            />
          );
        })}
      </div>

      {/* EMBEDDED 34PX TRACK ACTION STRIP */}
      <div className="c1-track-strip">
        <div className="c1-track-strip-left">
          {isSingleTrack ? (
            <>
              <Tooltip
                title="Split 4/6 Stems"
                description="Separate full mix into Vocals, Drums, Bass, and Other stems"
              >
                <button
                  type="button"
                  data-guide="board.separate"
                  className="c1-btn c1-btn-sm c1-btn-cyan c1-split-btn"
                  disabled={isSeparating}
                  onClick={() => onIsolateStems?.()}
                >
                  <Split size={11} />
                  <span className="c1-desktop-only">
                    {isSeparating ? 'SPLITTING…' : 'SPLIT 4/6 STEMS'}
                  </span>
                  <span className="c1-mobile-only">
                    {isSeparating ? 'SPLITTING…' : 'SPLIT STEMS'}
                  </span>
                </button>
              </Tooltip>
              <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />
              <AddLanePopover
                open={isAddMenuOpen}
                onOpenChange={setIsAddMenuOpen}
                onAddTrack={onAddTrack}
                onOpenTool={onOpenTool}
                className="c1-desktop-only"
              />
            </>
          ) : (
            <AddLanePopover
              open={isAddMenuOpen}
              onOpenChange={setIsAddMenuOpen}
              onAddTrack={onAddTrack}
              onOpenTool={onOpenTool}
              label="TRACK"
            />
          )}

          <button
            type="button"
            className={`c1-btn c1-btn-sm ${hasSynthTrack ? 'c1-btn-cyan' : ''}`}
            onClick={() => (onAddTrack ? onAddTrack('pianoroll') : onOpenTool?.('keys'))}
          >
            {hasSynthTrack && <span className="c1-dot-cyan" />}
            <span>+ SYNTH</span>
          </button>

          <button
            type="button"
            className={`c1-btn c1-btn-sm c1-hide-mob-multi ${hasDrumTrack ? 'c1-btn-cyan' : ''}`}
            onClick={() => (onAddTrack ? onAddTrack('sequencer') : onOpenTool?.('drums'))}
          >
            {hasDrumTrack && <span className="c1-dot-cyan" />}
            <span>+ DRUMS</span>
          </button>

          <button
            type="button"
            className={`c1-btn c1-btn-sm c1-desktop-only ${hasSamplerTrack ? 'c1-btn-cyan' : ''}`}
            onClick={() => (onAddTrack ? onAddTrack('sample') : onOpenTool?.('sample'))}
          >
            {hasSamplerTrack && <span className="c1-dot-cyan" />}
            <span>+ SAMPLER</span>
          </button>

          <span className="c1-hdr-div c1-desktop-only" aria-hidden="true" />

          <Tooltip
            title="Spectral Unmasking"
            description="Toggle spectral view and drag a time/frequency box to unmask"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm c1-desktop-only ${spectralMode !== 'wave' ? 'c1-btn-cyan' : ''}`}
              aria-pressed={spectralMode !== 'wave'}
              onClick={handleToggleSpectral}
            >
              <Activity size={11} />
              <span>SPECTRAL</span>
            </button>
          </Tooltip>

          <Tooltip
            title="Volume Automation"
            description="Toggle interactive automation curve nodes on the focused lane"
          >
            <button
              type="button"
              className={`c1-btn c1-btn-sm ${automationVisible ? 'c1-btn-amber' : ''}`}
              aria-pressed={automationVisible}
              onClick={handleToggleAutomation}
            >
              <TrendingUp size={11} />
              <span className="c1-desktop-only">
                {automationVisible ? 'AUTOMATION ●' : 'AUTOMATION'}
              </span>
              <span className="c1-mobile-only">AUTO</span>
            </button>
          </Tooltip>

          {allExtractedTakes.length > 0 && (
            <>
              <button
                ref={vaultBtnRef}
                type="button"
                data-guide="board.take-vault"
                className="c1-btn c1-btn-xs c1-btn-cyan c1-desktop-only"
                onClick={() => setIsVaultOpen((prev) => !prev)}
              >
                <Layers size={10} />
                <span>TAKES ({allExtractedTakes.length})</span>
              </button>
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
            className={`c1-strip-meta ${automationVisible ? 'is-amber' : ''}`}
          >
            {automationVisible ? (
              `${activeTrackLabel} VOL AUTO · ${activeAutoNodes} NODES${
                activeLoop
                  ? ` · LOOP ${formatTimecode(activeLoop.start, false)}–${formatTimecode(activeLoop.end, false)}`
                  : ''
              }`
            ) : isSingleTrack ? (
              <span className="c1-desktop-only">
                1 TRACK · FULL MIX{sampleRateLabel}
              </span>
            ) : (
              <>
                <span className="c1-desktop-only">
                  {laneTracks.length + 1} STEMS ACTIVE
                  {sharedSelection ? ` · ${sharedSelection.tag}` : ''}
                </span>
                {sharedSelection && (
                  <span className="c1-mobile-only c1-text-cyan">{sharedSelection.tag}</span>
                )}
              </>
            )}
          </span>

          {totalBanks > 1 && (
            <div className="c1-bank-pager">
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={effectiveBank <= 0}
                onClick={() => setBankIndex((b) => Math.max(0, b - 1))}
                aria-label="Previous track bank"
              >
                <ChevronLeft size={10} />
              </button>
              <span className="c1-bank-label">
                {effectiveBank + 1}/{totalBanks}
              </span>
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={effectiveBank >= totalBanks - 1}
                onClick={() => setBankIndex((b) => Math.min(totalBanks - 1, b + 1))}
                aria-label="Next track bank"
              >
                <ChevronRight size={10} />
              </button>
            </div>
          )}

          <div className="c1-zoom-group c1-desktop-only">
            <span className="c1-hdr-div" aria-hidden="true" />
            <button
              type="button"
              className="c1-btn c1-btn-xs"
              disabled={laneViewport.zoomFactor <= 1.01}
              onClick={() => setZoomFactor(laneViewport.zoomFactor / 1.5)}
              aria-label="Zoom out timeline"
            >
              <Minus size={10} />
            </button>
            <span className="c1-zoom-val">{laneViewport.zoomFactor.toFixed(1)}×</span>
            <button
              type="button"
              className="c1-btn c1-btn-xs"
              disabled={laneViewport.zoomFactor >= 8}
              onClick={() => setZoomFactor(laneViewport.zoomFactor * 1.5)}
              aria-label="Zoom in timeline"
            >
              <Plus size={10} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
