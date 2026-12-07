import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Viewport } from '@/components/wave/geometry';
import { useCoarse, useSize } from '@/hooks/use-viewport';
import { dawEngine } from '@/lib/daw/engine';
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
} from '@/lib/daw/takes';
import {
  isIdentityWaveSculpt,
  isRangeCoveredByIntervals,
  type DAWTrack,
  type Take,
  type TrackType,
} from '@/lib/daw/types';
import type { Risk, Song, Task } from '@/lib/schema';
import { prepareViews, useGuideOwner } from '../../guide/owners';
import { findVocalTrack } from '../lyrics/align';
import { Canvas } from '../lyrics/canvas';
import { BoardRuler, StageUtilities } from './chrome';
import { LaneStage } from './lane';
import { MasterStage } from './master';
import {
  AddLanePopover,
  MAX_VISIBLE_SQUARES,
  StemMatrix,
  type MatrixEntry,
} from './matrix';
import {
  MasterHorizon,
  clearNonMasterSolos,
  getExtractedTakeInterval,
  type ClipDragState,
  type ExtractedTakeDrag,
} from './overlays';
import { TakeStage } from './take';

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

type StageItem =
  | { kind: 'master'; id: 'master' }
  | { kind: 'lane'; id: string; track: DAWTrack }
  | {
      kind: 'extracted';
      id: string;
      category: string;
      catTakes: Take[];
      currentTake: Take;
    };

export const Board: React.FC<BoardProps> = ({
  song,
  selectedTrackId,
  onSelectTrack,
  onAddTrack,
  onOpenTool,
  onIsolateStems,
  isSeparating = false,
  onEditSection,
  languages,
  onExtractLyrics,
  onAlignLyrics,
  task,
  instrument,
  toolboxSlot,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onOpenCheckModal,
  checkRisk = null,
  isCheckingOriginality = false,
  onOpenCommitModal,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const duration = useDawStore((s) => s.duration);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const selection = useDawStore((s) => s.selection);
  const sectionEdits = useDawStore((s) => s.sectionEdits);
  const takes = useDawStore((s) => s.takes);
  const auditionId = useDawStore((s) => s.auditionId);
  const sculptMode = useDawStore((s) => s.sculptMode);
  const lyrics = useDawStore((s) => s.lyrics ?? '');
  const hasExistingLyrics = useDawStore((s) => s.hasExistingLyrics);
  const lyricsAlignment = useDawStore((s) => s.lyricsAlignment ?? null);
  const guideProjectId = useDawStore((s) => s.songId);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const setSelection = useDawStore((s) => s.setSelection);
  const updateTrackMixer = useDawStore((s) => s.updateTrackMixer);
  const toggleTake = useDawStore((s) => s.toggleTake);

  const [masterExpanded, setMasterExpanded] = useState(true);
  const [isCanvasOpen, setIsCanvasOpen] = useState(false);
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [isVaultOpen, setIsVaultOpen] = useState(false);
  const [mruIds, setMruIds] = useState<string[]>([]);
  const [activeExtractedTakeId, setActiveExtractedTakeId] = useState<string | null | false>(null);
  const [activeCategoryTakeId, setActiveCategoryTakeId] = useState<Record<string, string>>({});
  const [laneViewport, setLaneViewport] = useState<Viewport>({ zoomFactor: 1, viewOffset: 0 });
  const [drag, setDrag] = useState<ExtractedTakeDrag | null>(null);
  const [clipDrag, setClipDrag] = useState<ClipDragState | null>(null);
  const [guideDisplayId, setGuideDisplayId] = useState<string | null>(null);
  const [guideTakeId, setGuideTakeId] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageFocusRef = useRef<HTMLDivElement | null>(null);
  const { width: stageWidth } = useSize(stageFocusRef);
  const isCoarse = useCoarse();

  const handleViewportChange = useCallback((vp: Viewport) => {
    setLaneViewport((prev) =>
      Math.abs(prev.zoomFactor - vp.zoomFactor) < 0.001 &&
      Math.abs(prev.viewOffset - vp.viewOffset) < 0.0005
        ? prev
        : vp,
    );
  }, []);

  useEffect(() => {
    setLaneViewport({ zoomFactor: 1, viewOffset: 0 });
  }, [selectedTrackId]);

  useEffect(() => {
    if (!selectedTrackId || selectedTrackId === 'master') return;
    const matchedTake = takes.find(
      (t) =>
        t.id === selectedTrackId &&
        pending(t) &&
        !isLayerTake(t) &&
        !isFullSongRemixTake(t),
    );
    const mruKey = matchedTake
      ? `cat-${(matchedTake.task || 'extract').toLowerCase()}`
      : selectedTrackId;
    setMruIds((prev) => [mruKey, ...prev.filter((id) => id !== mruKey && id !== selectedTrackId)]);
  }, [selectedTrackId, takes]);

  const hasVocalStem = Boolean(findVocalTrack(tracks));
  const isVocalMacro =
    task === 'edit' ||
    task === 'remix' ||
    task === 'complete' ||
    task === 'extend' ||
    (task === 'lego' && (instrument === 'vocals' || instrument === 'backing_vocals'));
  const canShowCanvas = Boolean(
    hasExistingLyrics ||
      lyrics.trim().length > 0 ||
      (lyricsAlignment?.lines && lyricsAlignment.lines.length > 0) ||
      hasVocalStem ||
      isVocalMacro,
  );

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

  const getCategoryActiveTake = useCallback(
    (category: string, catTakes: Take[]) => {
      const guideInCat = catTakes.find((t) => t.id === guideTakeId);
      if (guideInCat) return guideInCat;
      const selectedInCat = catTakes.find((t) => t.id === selectedTrackId);
      if (selectedInCat) return selectedInCat;
      const savedId = activeCategoryTakeId[category];
      if (savedId) {
        const savedTake = catTakes.find((t) => t.id === savedId);
        if (savedTake) return savedTake;
      }
      const mountedInCat = catTakes.find((t) => mounted(t, tracks, takes));
      return mountedInCat ?? catTakes[catTakes.length - 1] ?? catTakes[0];
    },
    [selectedTrackId, activeCategoryTakeId, tracks, takes, guideTakeId],
  );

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

  const trackOrderKey = useMemo(() => tracks.map((t) => t.id).join('|'), [tracks]);
  const positions = useRef(new Map<string, number>());
  const movements = useRef(new Map<string, Animation>());

  useLayoutEffect(
    () => () => {
      movements.current.forEach((animation) => animation.cancel());
      movements.current.clear();
    },
    [],
  );

  useLayoutEffect(() => {
    const rows = viewportRef.current?.querySelectorAll<HTMLElement>('[data-track-id]');
    const next = new Map<string, number>();
    rows?.forEach((row) => {
      const id = row.dataset.trackId!;
      const top = row.offsetTop;
      const previous = positions.current.get(id);
      next.set(id, top);
      if (
        previous === undefined ||
        previous === top ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        return;
      }
      movements.current.get(id)?.cancel();
      movements.current.set(
        id,
        row.animate(
          [{ transform: `translateY(${previous - top}px)` }, { transform: 'translateY(0)' }],
          { duration: 420, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        ),
      );
    });
    positions.current = next;
  }, [trackOrderKey, selectedTrackId]);

  const hasExtractedStems = useMemo(
    () => laneTracks.some((track) => track.type === 'stem' && track.clips.length > 0),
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
    () => separated.find((track) => track.id === selectedTrackId),
    [separated, selectedTrackId],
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

  const playExtractedTakeAtClick = async (
    take: Take,
    e?: React.MouseEvent<HTMLElement>,
    focusTake = true,
    targetSec?: number,
  ) => {
    if (focusTake) {
      onSelectTrack?.(take.id);
    }
    setActiveExtractedTakeId(take.id);
    if (!take.url) return;
    let { start, end, overlayTrack } = getExtractedTakeInterval(
      take,
      overlays,
      totalDuration,
      drag,
    );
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
    let offsetInSeg = 0;
    const segDur = Math.max(0, end - start);
    if (typeof targetSec === 'number' && Number.isFinite(targetSec)) {
      if (segDur > 0 && targetSec >= start && targetSec <= end) {
        offsetInSeg = Math.max(0, Math.min(Math.max(0, segDur - 0.05), targetSec - start));
      }
    } else if (e) {
      const rect = e.currentTarget.getBoundingClientRect();
      const ratio =
        rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
      const clickedSec = ratio * totalDuration;
      if (segDur > 0 && clickedSec >= start && clickedSec <= end) {
        offsetInSeg = Math.max(0, Math.min(Math.max(0, segDur - 0.05), clickedSec - start));
      }
    }
    const timelineStart = start + offsetInSeg;
    setPlayhead(timelineStart, true);
    const currentOriginals = useDawStore.getState().originals;
    const originalEnabled = !isRangeCoveredByIntervals(currentOriginals, start, end);
    const isTakeColored = !overlayTrack || !overlayTrack.muted;
    const isTakeSolo = Boolean(overlayTrack?.solo);
    const layerIds = isTakeSolo
      ? [take.id]
      : [...(originalEnabled ? ['master'] : []), ...(isTakeColored ? [take.id] : [])];
    const finalLayers = layerIds.length > 0 ? layerIds : ['master', take.id];
    await dawEngine.auditionLayer(finalLayers, timelineStart, end);
  };

  const swapCategoryTake = async (
    category: string,
    targetTake: Take,
    catTakes: Take[],
    focusAndPlay = true,
  ) => {
    setActiveCategoryTakeId((prev) => ({ ...prev, [category]: targetTake.id }));
    setActiveExtractedTakeId(targetTake.id);
    const mountedSiblings = catTakes.filter(
      (t) => t.id !== targetTake.id && mounted(t, tracks, takes),
    );
    if (mountedSiblings.length > 0) {
      for (const sib of mountedSiblings) {
        const sibTrack = useDawStore.getState().tracks.find((tr) => tr.id === sib.id);
        if (sibTrack && !sibTrack.muted) {
          updateTrackMixer(sibTrack.id, { muted: true });
        }
      }
      const targetOverlay = useDawStore.getState().tracks.find((tr) => tr.id === targetTake.id);
      if (!targetOverlay) {
        await toggleTake(targetTake.id);
      } else if (targetOverlay.muted) {
        updateTrackMixer(targetOverlay.id, { muted: false });
      }
    }
    if (focusAndPlay) {
      await playExtractedTakeAtClick(targetTake);
    }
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

  const resolveStageItem = (id: string | null | undefined): StageItem | null => {
    if (!id || id === 'master') return { kind: 'master', id: 'master' };
    const lane = laneTracks.find((t) => t.id === id);
    if (lane) return { kind: 'lane', id: lane.id, track: lane };
    for (const [category, catTakes] of Object.entries(takesByCategory)) {
      const found = catTakes.find((t) => t.id === id);
      if (found) {
        return { kind: 'extracted', id: found.id, category, catTakes, currentTake: found };
      }
    }
    return null;
  };

  const focusItem: StageItem = resolveStageItem(guideDisplayId ?? selectedTrackId) ?? {
    kind: 'master',
    id: 'master',
  };

  const handleFocusDent = (take: Take, overlayTrack: DAWTrack | undefined) => {
    setIsVaultOpen(false);
    setMasterExpanded(true);
    const isAlreadySelectedOnMaster =
      activeExtractedTake?.id === take.id && focusItem.kind === 'master';
    setActiveExtractedTakeId(take.id);
    setSelection(null);
    onSelectTrack?.('master');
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
    onSelectTrack?.('master');
    clearNonMasterSolos();
    dawEngine.clearAuditionFilter();
  };

  const rawMatrixEntries: MatrixEntry[] = [
    ...laneTracks.map((track): MatrixEntry => ({ kind: 'lane', id: track.id, track })),
    ...Object.entries(takesByCategory).map(([category, catTakes]): MatrixEntry => {
      const activeTake = getCategoryActiveTake(category, catTakes);
      return {
        kind: 'category',
        id: `cat-${category}`,
        category,
        catTakes,
        take: activeTake,
      };
    }),
  ];

  const allMatrixEntries = [...rawMatrixEntries]
    .filter((entry) => {
      if (entry.kind === 'lane') return entry.id !== focusItem.id;
      if (focusItem.kind === 'extracted') return entry.category !== focusItem.category;
      return true;
    })
    .sort((a, b) => {
      const idxA = mruIds.indexOf(a.id);
      const idxB = mruIds.indexOf(b.id);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return 0;
    });

  const visibleMatrixEntries = allMatrixEntries.slice(0, MAX_VISIBLE_SQUARES);
  const vaultMatrixEntries = allMatrixEntries.slice(MAX_VISIBLE_SQUARES);

  const guideView = {
    masterExpanded,
    isCanvasOpen,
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
        isVaultOpen: step.id === 'T1' && vaultMatrixEntries.length > 0,
      };
      if (['E2', 'T1', 'T2', 'T4', 'T7', 'T8', 'I9'].includes(step.id)) {
        patch.guideDisplayId = 'master';
        patch.masterExpanded = true;
      }
      if (['T1', 'T2', 'T4'].includes(step.id) && takeId) patch.guideTakeId = takeId;
      if (['T5', 'T6'].includes(step.id) && lane) patch.guideDisplayId = lane.id;
      if (step.id === 'I10') patch.isCanvasOpen = true;
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          masterExpanded: setMasterExpanded,
          isCanvasOpen: setIsCanvasOpen,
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
      if (
        (step.id === 'R2' && selection) ||
        (step.id === 'R3' && !selection) ||
        (step.id === 'I3' && !selection)
      ) {
        return {
          ...result,
          target: selection ? 'board.selection-actions' : 'board.section',
          description: selection
            ? 'A section is selected. Use its handles and actions here.'
            : 'Use SECTION to select a range, then open its actions.',
        };
      }
      if (step.id === 'R5' && sculptMode !== 'curve') {
        return {
          ...result,
          target: 'board.sculpt-mode',
          description: 'Choose Smooth to use the fade handles.',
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
        if (!layers.some((take) => take.id === lane.activeVersionTakeId)) {
          return {
            ...result,
            target: 'board.layer-versions',
            entity: lane.id,
            description: 'Choose a Layer version to reveal its Merge control.',
            retry: () =>
              layers.some(
                (take) =>
                  take.id ===
                  guideLanesRef.current.tracks.find((track) => track.id === lane.id)
                    ?.activeVersionTakeId,
              ),
          };
        }
      }
      if (
        step.id === 'T6' &&
        lane &&
        takes.some(
          (take) =>
            take.id === lane.activeVersionTakeId &&
            isLayerTake(take) &&
            !take.is_active &&
            !take.provenance?.mergedInto,
        )
      ) {
        return {
          ...result,
          target: 'board.layer-merge',
          entity: lane.id,
          description: 'Merge this Layer into its lane before merging the lane into Master.',
          retry: () =>
            !guideLanesRef.current.tracks.find((track) => track.id === lane.id)?.activeVersionTakeId,
        };
      }
      if (step.id === 'T6' && (!lane || !canLaneMerge(lane))) {
        return {
          ...result,
          target: 'board.stems',
          description: 'Select an added lane to use its Merge into Master control.',
        };
      }
      if (['T5', 'T6'].includes(step.id) && !lane) {
        return {
          ...result,
          target: 'board.stems',
          description: 'Select a populated lane to use its Merge control.',
        };
      }
      if (
        step.id === 'T8' &&
        (!masterTrack?.activeVersionTakeId || masterTrack.activeVersionTakeId === 'MST')
      ) {
        return {
          ...result,
          target: 'board.master-focus',
          description: 'Remix controls appear when a Remix version is active on Master.',
        };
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

  const addLaneTrigger = (
    <AddLanePopover
      open={isAddMenuOpen}
      onOpenChange={setIsAddMenuOpen}
      onAddTrack={onAddTrack}
      onOpenTool={onOpenTool}
    />
  );

  const utilities = (
    <StageUtilities
      totalDuration={totalDuration}
      isManualSelection={isManualSelection}
      canShowCanvas={canShowCanvas}
      isCanvasOpen={isCanvasOpen}
      onToggleCanvas={() => setIsCanvasOpen((prev) => !prev)}
      onStartManualSelection={() => setActiveExtractedTakeId(null)}
      canUndo={canUndo}
      canRedo={canRedo}
      onUndo={onUndo}
      onRedo={onRedo}
      onOpenCheckModal={onOpenCheckModal}
      checkRisk={checkRisk}
      isCheckingOriginality={isCheckingOriginality}
      onOpenCommitModal={onOpenCommitModal}
    />
  );

  const masterHorizon = (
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
  );

  return (
    <div className="board-container">
      <div
        className={`board-main-split ${canShowCanvas && isCanvasOpen ? 'with-canvas' : ''}`}
        data-pocket={canShowCanvas && isCanvasOpen ? 'canvas' : 'tracks'}
      >
        <div ref={viewportRef} className="board-viewport">
          <div ref={stageFocusRef} className="board-stage-focus" aria-label="Selected Lane">
            <BoardRuler
              totalDuration={totalDuration}
              laneWidth={stageWidth}
              selectedTrackId={selectedTrackId}
              laneTrackIds={laneTrackIds}
            />

            {focusItem.kind === 'master' ? (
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
                laneWidth={stageWidth}
                laneViewport={laneViewport}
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
                addLaneTrigger={addLaneTrigger}
                utilities={utilities}
                onSelectTrack={onSelectTrack}
                onIsolateStems={onIsolateStems}
                onToggleMasterExpanded={() => setMasterExpanded((prev) => !prev)}
                onExpandMaster={() => setMasterExpanded(true)}
                onEditSection={onEditSection}
                onViewportChange={handleViewportChange}
                onDragChange={setDrag}
                onClipDragChange={setClipDrag}
                onFocusDent={handleFocusDent}
                onSelectActiveExtracted={setActiveExtractedTakeId}
              />
            ) : focusItem.kind === 'lane' ? (
              <LaneStage
                trackItem={focusItem.track}
                selectedTrackId={selectedTrackId}
                laneTracks={laneTracks}
                playingTakeId={playingTakeId}
                totalDuration={totalDuration}
                laneWidth={stageWidth}
                laneViewport={laneViewport}
                isCoarse={isCoarse}
                isManualSelection={isManualSelection}
                clipDrag={clipDrag}
                addLaneTrigger={addLaneTrigger}
                utilities={utilities}
                masterHorizon={masterHorizon}
                onSelectTrack={onSelectTrack}
                onEditSection={onEditSection}
                onViewportChange={handleViewportChange}
                onClipDragChange={setClipDrag}
                onClearActiveExtracted={() => setActiveExtractedTakeId(null)}
              />
            ) : (
              <TakeStage
                category={focusItem.category}
                catTakes={focusItem.catTakes}
                currentTake={focusItem.currentTake}
                allExtractedTakes={allExtractedTakes}
                overlays={overlays}
                selectedTrackId={selectedTrackId}
                playingTakeId={playingTakeId}
                totalDuration={totalDuration}
                laneWidth={stageWidth}
                laneViewport={laneViewport}
                isCoarse={isCoarse}
                drag={drag}
                addLaneTrigger={addLaneTrigger}
                utilities={utilities}
                masterHorizon={masterHorizon}
                onEditSection={onEditSection}
                onViewportChange={handleViewportChange}
                onSwapCategoryTake={(category, take, catTakes) =>
                  void swapCategoryTake(category, take, catTakes, true)
                }
                onPlayTake={playExtractedTakeAtClick}
                onSelectCategoryTakeId={(category, takeId) =>
                  setActiveCategoryTakeId((prev) => ({ ...prev, [category]: takeId }))
                }
                onClearActiveExtracted={() => setActiveExtractedTakeId(null)}
              />
            )}
          </div>

          <div className="board-middle-split">
            <StemMatrix
              visibleEntries={visibleMatrixEntries}
              vaultEntries={vaultMatrixEntries}
              focusId={focusItem.id}
              focusCategory={focusItem.kind === 'extracted' ? focusItem.category : null}
              hasExtractedStems={hasExtractedStems}
              isSeparating={isSeparating}
              totalDuration={totalDuration}
              playingTakeId={playingTakeId}
              isVaultOpen={isVaultOpen}
              onVaultOpenChange={setIsVaultOpen}
              onSelectTrack={onSelectTrack}
              onIsolateStems={onIsolateStems}
              onExpandMaster={() => setMasterExpanded(true)}
              onFocusCategoryTake={(category, take) => {
                setActiveCategoryTakeId((prev) => ({ ...prev, [category]: take.id }));
                void playExtractedTakeAtClick(take);
              }}
              onSwapCategoryTake={(category, take, catTakes) =>
                void swapCategoryTake(category, take, catTakes, true)
              }
              onAuditionCategoryTake={(take) => void playExtractedTakeAtClick(take, undefined, false)}
            />

            {toolboxSlot && <div className="board-toolbox-slot">{toolboxSlot}</div>}
          </div>
        </div>

        {canShowCanvas && isCanvasOpen && (
          <Canvas
            languages={languages}
            onExtractLyrics={onExtractLyrics}
            onAlignLyrics={onAlignLyrics}
            onClose={() => {
              setIsCanvasOpen(false);
            }}
            mode="dock"
          />
        )}
      </div>
    </div>
  );
};
